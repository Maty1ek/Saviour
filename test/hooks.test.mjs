import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Throwaway homes: never touch the real ~/.claude or ~/.saviour.
const root = mkdtempSync(join(tmpdir(), "wl-hooks-"));
process.env.SAVIOUR_HOME = join(root, "wl");
process.env.SAVIOUR_CLAUDE_HOME = join(root, "claude");
mkdirSync(process.env.SAVIOUR_CLAUDE_HOME, { recursive: true });
const settingsFile = join(process.env.SAVIOUR_CLAUDE_HOME, "settings.json");
const settings = () => JSON.parse(readFileSync(settingsFile, "utf8"));

let P, L, SL;
before(async () => {
  P = await import("../hooks/prompt.mjs");
  L = await import("../hooks/lib.mjs");
  SL = await import("../hooks/statusline.mjs");
});
const ctx = { sessionId: "s1", cwd: "/proj" };

test("non-commands pass through", () => {
  assert.equal(P.command("plan the app", ctx), null);
  assert.equal(P.command("what does /wl-on do?", ctx), null);
});

test("/wl-on writes the router agent and status line, /wl-off removes them, other settings kept", () => {
  writeFileSync(settingsFile, JSON.stringify({ model: "sonnet" }));
  assert.equal(L.isOn(), false);
  assert.match(P.command("/wl-on", ctx), /ON\. Start a new session/);
  const { statusLine, ...rest } = settings();
  assert.deepEqual(rest, { model: "sonnet", agent: "saviour:router" });
  assert.match(statusLine.command, /hooks\/statusline\.mjs"$/);
  assert.equal(L.isOn(), true);
  assert.match(P.command("/wl-on", ctx), /already on/);
  assert.match(P.command("/saviour:wl-off", ctx), /OFF; your old status line is back\. Start a new session/);
  assert.deepEqual(settings(), { model: "sonnet" });
  assert.match(P.command("/wl-off", ctx), /already off/);
});

test("/wl-on leaves a user's own agent alone", () => {
  writeFileSync(settingsFile, JSON.stringify({ agent: "mine" }));
  assert.match(P.command("/wl-on", ctx), /already pick an agent \("mine"\)/);
  assert.match(P.command("/wl-off", ctx), /already off/);
  assert.deepEqual(settings(), { agent: "mine" });
  writeFileSync(settingsFile, JSON.stringify({ agent: "saviour:router" }));
});

test("/wl-force and /wl-auto are per Claude Code session", () => {
  assert.match(P.command("/wl-force", ctx), /Usage/);
  assert.match(P.command("/wl-force opus", ctx), /every prompt now goes to Opus\./);
  assert.equal(L.loadSess("s1").force, "opus");
  assert.equal(L.loadSess("s2").force, null);
  assert.match(P.command("/wl-force builder", ctx), /goes to Sonnet\./);
  assert.equal(L.loadSess("s1").force, "sonnet");
  assert.match(P.command("/wl-auto", ctx), /automatic/);
  assert.equal(L.loadSess("s1").force, null);
});

test("/wl-status shows the live session table; the status line shows the same", () => {
  const live = join(process.env.SAVIOUR_HOME, "v45", "live");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, `x-${process.pid}.json`), "{}"); // wrong key: ignored
  const { liveKey } = L;
  void liveKey;
  assert.match(P.command("/wl-status", ctx), /no sessions yet/);
  const mod = { cwd: "/proj", pid: process.pid, updated: new Date().toISOString(), sessions: {
    "opus-medium": { label: "Opus·medium", model: "opus", open: true, busy: false, turns: 2, usd: 0.31, ctx: 18000 },
    "sonnet-low": { label: "Sonnet·low", model: "sonnet", open: true, busy: true, turns: 1, usd: 0.2, ctx: 30000 },
    "opus-high": { label: "Opus·high", model: "opus", open: false, busy: false, turns: 1, usd: 0.1, ctx: 9000 },
  } };
  return import("../mcp/server.mjs").then(({ liveKey }) => {
    writeFileSync(join(live, `${liveKey("/proj")}-${process.pid}.json`), JSON.stringify(mod));
    const st = P.command("/wl-status", ctx);
    assert.match(st, /Saviour · ON · routing: automatic/);
    assert.match(st, /Opus·medium\s+2 turns · \$0\.310 · context 18k/);
    assert.match(st, /Sonnet·low\s+working · 1 turn · \$0\.200 · context 30k/);
    assert.match(st, /Opus·high\s+closed · 1 turn/);
    const line = SL.line({ on: true, sess: { force: null, usd: 0.51 }, live: mod }).replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(line, /^◆ Saviour · auto · Opus·medium 18k · Sonnet·low working/);
    assert.equal(SL.line({ on: false, sess: {}, live: null }).replace(/\x1b\[[0-9;]*m/g, ""), "Saviour off · /wl-on");
  });
});

test("/wl-on saves the user's own status line, /wl-off brings it back", () => {
  writeFileSync(settingsFile, JSON.stringify({ statusLine: { type: "command", command: "old-line" } }));
  P.command("/wl-on", ctx);
  assert.match(settings().statusLine.command, /hooks\/statusline\.mjs"$/);
  P.command("/wl-on", ctx);                                  // twice: the old line stays saved, not overwritten
  P.command("/wl-off", ctx);
  assert.equal(settings().statusLine.command, "old-line");
  assert.equal(settings().agent, undefined);
});

test("removed commands are unknown and show help", () => {
  for (const c of ["builder sonnet", "new x", "checks off", "relay slim", "why", "last", "statusline on"])
    assert.match(P.command(`/wl-${c}`, ctx), /Unknown command[\s\S]*\/wl-status/);
});

test("unknown command shows help", () => {
  assert.match(P.command("/wl-nope", ctx), /Unknown command[\s\S]*\/wl-force/);
});

test("/wl-status and the status line show the all-Opus saving", () => {
  L.saveSess("s1", { usd: 0.36, cmpUSD: 0.36, opusUSD: 0.52, force: null });
  assert.match(P.command("/wl-status", ctx), /This Claude Code session: \$0\.360 \(sessions \+ router\) · all-Opus est\. \$0\.520 \(31% less\)/);
  const line = SL.line({ on: true, sess: L.loadSess("s1"), live: null }).replace(/\x1b\[[0-9;]*m/g, "");
  assert.equal(line, "◆ Saviour · auto · $0.360 (31% less than Opus)");
});


test("session start: a welcome with the commands once, then the one-line banner (or nothing when off)", async () => {
  const { banner } = await import("../hooks/session-start.mjs");
  const first = banner({ on: true, welcomed: false });
  assert.match(first, /^◆ Welcome to Saviour\. It's on \(automatic routing\)/);
  assert.match(first, /\/wl-status/); assert.match(first, /\/wl-dashboard/);
  assert.match(banner({ on: false, welcomed: false }), /installed but off: type \/wl-on, then start a new session/);
  assert.equal(banner({ on: true, welcomed: true }), "◆ Saviour · automatic routing · /wl-help");
  assert.equal(banner({ on: true, force: "opus", welcomed: true }), "◆ Saviour · forced to Opus · /wl-help");
  assert.equal(banner({ on: false, welcomed: true }), null);
});
