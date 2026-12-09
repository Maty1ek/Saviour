import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, contextOf, SESSION_DENY, TEAM_NOTE, shortPath } from "../mcp/server.mjs";
import { newRows, message, routedState } from "../hooks/stop.mjs";

class FakeWorker extends EventEmitter {
  constructor(spec, script) { super(); this.spec = spec; this.script = script; this.started = 0; this.asked = []; this.interrupted = 0; this.efforts = []; this.effort = spec.effort; }
  setEffort(level) { this.efforts.push(level); this.effort = level; return Promise.resolve(); }
  start() { this.started++; }
  interrupt() { this.interrupted++; this.release?.(); }
  close() { return Promise.resolve(); }
  ask(prompt, h) {
    this.asked.push(prompt);
    return this.script(this, prompt, h);
  }
}

const result = (model, extra = {}) => ({
  text: "done", isError: false, numCalls: 2, durationMs: 3200, costUSD: 0.0812,
  answeredBy: [model], denials: [], usageByModel: {},
  mainCalls: [{ model, usage: { input_tokens: 10, cache_read_input_tokens: 12000, cache_creation_input_tokens: 990, output_tokens: 300 } }],
  tools: [{ name: "Edit", input: { file_path: "/proj/src/a.js" } }, { name: "Bash", input: { command: "npm test" } }],
  ...extra,
});

function setup(script = (w, p, h) => { h.onTool?.("Edit", { file_path: "/proj/src/a.js" }); return Promise.resolve(result(`claude-${w.spec.model}-5-5`)); }, opts = {}) {
  const out = [], workers = [], logs = [], lives = [];
  const server = createServer({
    builder: () => "sonnet", cwd: "/proj", write: (m) => out.push(m), log: (r) => logs.push(r), live: (snap) => lives.push(snap),
    makeWorker: (spec) => { const w = new FakeWorker(spec, script); workers.push(w); return w; },
    ...opts,
  });
  const call = async (id, args, progressToken) => {
    server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: args, _meta: progressToken ? { progressToken } : undefined } });
    for (let i = 0; i < 20 && !out.some((m) => m.id === id); i++) await new Promise((r) => setImmediate(r));
    return out.find((m) => m.id === id);
  };
  return { server, out, workers, logs, lives, call };
}

test("initialize echoes the protocol version and lists the send tool", () => {
  const { server, out } = setup();
  server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  server.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(out[0].result.protocolVersion, "2025-06-18");
  assert.equal(out.length, 2);
  const schema = out[1].result.tools[0].inputSchema;
  assert.ok(schema.properties.kind.enum.includes("risky"));
  assert.deepEqual(schema.required, ["prompt", "kind", "why"]);
  assert.equal(schema.properties.extra, undefined); // the router can't add its own instructions
});

test("sessions start lazily at the prompt's floor, are reused, and the prompt passes verbatim", async () => {
  const { workers, call } = setup();
  assert.equal(workers.length, 0);
  await call(1, { kind: "build", prompt: "add a test  for x", why: "x" });
  await call(2, { kind: "tests", prompt: "again", why: "x" });
  assert.equal(workers.length, 1);
  assert.deepEqual([workers[0].spec.model, workers[0].spec.effort], ["sonnet", "medium"]);
  assert.equal(workers[0].spec.note, TEAM_NOTE);           // same system prompt for every session
  assert.equal(workers[0].started, 1);
  assert.deepEqual(workers[0].asked, ["add a test  for x", "again"]);
  // Planning needs Opus: no open session fits, so a new one starts. Old `extra` is ignored.
  await call(3, { kind: "plan", prompt: "plan it", why: "x", extra: "Earlier you said it was fixed; check again." });
  assert.equal(workers.length, 2);
  assert.deepEqual([workers[1].spec.model, workers[1].spec.effort], ["opus", "medium"]);
  // A session new to a task with history gets the task's brief (not every older sync note).
  assert.match(workers[1].asked[0], /^<saviour-task name="main">[\s\S]*build · Sonnet · "add a test for x"[\s\S]*tests · Sonnet · "again"[\s\S]*<\/saviour-task>\n\nplan it$/);
  assert.ok(!workers[1].asked[0].includes("Earlier you said"));
});

test("old session names still work (as kinds)", async () => {
  const { workers, call } = setup();
  await call(1, { session: "builder_opus", prompt: "risky" });
  assert.deepEqual([workers[0].spec.model, workers[0].spec.effort], ["opus", "high"]);
});

test("a follow-up that lands in another session carries the answer it follows", async () => {
  const { workers, call } = setup((w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, { text: w.spec.model === "opus" ? "1. bug in pay.js:12" : "fixed" })));
  await call(1, { kind: "review", prompt: "review it", why: "x" });
  await call(2, { kind: "edit", prompt: "fix typo", why: "x", follows: false });     // stays on warm Opus (cheaper than a new session)
  assert.equal(workers.length, 1);
  await call(3, { kind: "build", prompt: "build the big thing", why: "x", follows: true, force: "sonnet" });
  assert.match(workers[1].asked[0], /<saviour-previous-answer>[\s\S]*\(Opus\)[\s\S]*1\. bug in pay\.js:12[\s\S]*<\/saviour-previous-answer>\n\nbuild the big thing$/);
});

test("result carries the answer and a footer with session, model, cost, context and files", async () => {
  const { call, logs } = setup();
  const res = await call(1, { kind: "build", prompt: "go", why: "ordinary build step" });
  const [answer, foot] = res.result.content.map((c) => c.text);
  assert.equal(answer, "done");
  assert.match(foot, /^\[Saviour footer.*Do not repeat it\..*\]\n─ Sonnet·medium \(Sonnet 5\.5\) · task main · build · new Sonnet: no open session fits · 2 calls · 3s · \$0\.081 · all-Opus est\. \$0\.\d{3} · context 13k/);
  assert.match(foot, /files: src\/a\.js/);
  assert.equal(res.result.isError, false);
  assert.equal(logs[0].session, "sonnet-1");
  assert.equal(logs[0].label, "Sonnet");
  assert.equal(logs[0].need, "build");
  assert.equal(logs[0].kind, "v45-session");
  assert.equal(typeof logs[0].predictedUSD, "number");
  assert.match(logs[0].footer, /^─ Sonnet·medium \(/);
  assert.match(foot, /\[current task: main\]$/);
  assert.equal(logs[0].task, "main");
  assert.equal(logs[0].effort, "medium");
  assert.equal(logs[0].why, "ordinary build step");
  assert.equal(logs[0].answer, "done");
  assert.equal(typeof logs[0].opusUSD, "number");
});

test("progress notifications are sent only when the client asks for them", async () => {
  const a = setup();
  await a.call(1, { kind: "build", prompt: "go", why: "x" }, "tok");
  const prog = a.out.filter((m) => m.method === "notifications/progress");
  assert.deepEqual(prog.map((m) => m.params.message), ["→ Sonnet·medium · task main · build · new Sonnet: no open session fits", "Sonnet·medium · Edit src/a.js"]);
  assert.deepEqual(prog.map((m) => m.params.progress), [1, 2]);
  const b = setup();
  await b.call(1, { kind: "build", prompt: "go", why: "x" });
  assert.equal(b.out.filter((m) => m.method).length, 0);
});

test("wrong model, denials, unknown session reported; a busy session gets a parallel one", async () => {
  const { call, out, server, workers } = setup((w) => new Promise((r) => { w.release = () => r(result("claude-sonnet-5-5", { denials: [{ tool_name: "Bash", tool_input: { command: "rm -rf x" } }] })); }));
  const first = call(1, { kind: "risky", prompt: "risky", why: "x" });
  await new Promise((r) => setImmediate(r));
  const second = call(2, { kind: "risky", prompt: "again", why: "x" });
  await new Promise((r) => setImmediate(r));
  assert.equal(workers.length, 2);
  assert.equal(workers[1].spec.label, "Opus #2");
  workers[1].release();
  assert.match((await second).result.content[1].text, /busy/);
  server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  const text = (await first).result.content.map((c) => c.text).join("\n");
  assert.match(text, /blocked: Bash\(rm -rf x\)/);
  assert.match(text, /⚠ expected Opus 5\.5, got Sonnet 5\.5/);
  const bad = await call(3, { session: "nope", prompt: "x" });
  assert.equal(bad.result.isError, true);
  assert.ok(out.every((m) => m.jsonrpc === "2.0"));
});

test("a worker that dies is dropped from the pool and restarted on the next prompt", async () => {
  const { workers, call, server } = setup();
  await call(1, { kind: "build", prompt: "a", why: "x" });
  workers[0].emit("exit", new Error("gone"));
  assert.equal(server.pool.size, 0);
  await call(2, { kind: "build", prompt: "b", why: "x" });
  assert.equal(workers.length, 2);
});

test("contextOf = last main call's prompt + output", () => {
  assert.equal(contextOf([{ usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } }]), 112);
  assert.equal(contextOf([]), 0);
});

test("shortPath: project-relative, memory/, ~", () => {
  assert.equal(shortPath("/proj/src/a.js", "/proj"), "src/a.js");
  assert.equal(shortPath("/Users/x/.claude/projects/-a-b/memory/MEMORY.md", "/proj"), "memory/MEMORY.md");
  assert.equal(shortPath("rel/a.js", "/proj"), "rel/a.js");
});

test("deny list covers the risky commands the user agreed to block", () => {
  for (const r of ["Bash(sudo *)", "Bash(git push*)", "Bash(git reset --hard*)", "Bash(rm -rf *)"]) assert.ok(SESSION_DENY.includes(r), r);
  assert.match(TEAM_NOTE, /only that command is blocked/);
});

test("stop hook: only this folder's new session rows, and a turn line with Haiku's cost", () => {
  const log = [
    { kind: "v45-session", cwd: "/p", at: "2026-12-05T10:00:00Z", usd: 0.1, footer: "─ old" },
    { kind: "v45-session", cwd: "/p", at: "2026-12-05T11:00:00Z", usd: 0.2, footer: "─ Builder·Sonnet · new" },
    { kind: "v45-session", cwd: "/other", at: "2026-12-05T11:00:00Z", usd: 9, footer: "─ elsewhere" },
    { kind: "turn", cwd: "/p", at: "2026-12-05T11:00:00Z" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n";
  const rows = newRows(log, "/p", "2026-12-05T10:30:00Z");
  assert.deepEqual(rows.map((r) => r.footer), ["─ Builder·Sonnet · new"]);
});

test("footer: one line per session turn, the router's cost on the last one, a note only when something was unusual", () => {
  const row = { session: "opus-1", effort: "medium", need: "build", usd: 0.108, check: { ok: true, cmd: "npm test" }, decision: "new Opus: no open session fits" };
  assert.equal(message({ rows: [row], haikuUSD: 0.0006 }), "◆ Opus·medium · build · $0.109 · tests ✓");
  assert.equal(message({ rows: [], haikuUSD: 0.001 }), "◆ Haiku · answered directly · $0.0010");
  assert.equal(message({ rows: [{ ...row, session: "opus-2", effort: "low", need: "edit", usd: 0.02, check: null }], haikuUSD: 0 }), "◆ Opus·low #2 · edit · $0.020");
  assert.equal(footerLine({ ...row, need: "fix", correction: "rewind" }), "◆ Opus·medium · fix · $0.108 · tests ✓ · retried without the failed attempt");
  assert.equal(footerLine({ ...row, need: "review", check: null, decision: "new Opus: a fresh reviewer, not the session that wrote the code" }), "◆ Opus·medium · review · $0.108 · fresh reviewer");
  assert.equal(footerLine({ ...row, check: { ok: false, cmd: "npm test", before: true } }), "◆ Opus·medium · build · $0.108 · tests ✗ (was failing before)");
  assert.equal(footerLine({ ...row, check: { ok: false, cmd: "npm run build", gaveUp: true } }), "◆ Opus·medium · build · $0.108 · check ✗ npm run build");
  assert.equal(footerLine({ ...row, force: "opus", denials: 1 }), "◆ Opus·medium · build · $0.108 · tests ✓ · forced · 1 command blocked");
  assert.equal(footerLine({ ...row, model: ["claude-sonnet-5-5"] }), "◆ Opus·medium · build · $0.108 · tests ✓ · ⚠ answered by Sonnet");
  assert.equal(footerLine({ handoff: true, session: "opus-1", label: "Opus", ctx: 88_000, usd: 0.076 }), "↻ Opus handed off to a fresh session (88k) · $0.076");
  // A background handoff alone (the router answered the prompt itself): both lines.
  assert.equal(message({ rows: [{ handoff: true, session: "opus-1", label: "Opus", ctx: 88_000, usd: 0.076 }], haikuUSD: 0.001, warn: "⚠ x" }),
    "◆ Haiku · answered directly · $0.0010\n↻ Opus handed off to a fresh session (88k) · $0.076\n⚠ x");
});

test("live status: busy while working, then turns, cost and context per session", async () => {
  const { call, lives } = setup();
  await call(1, { kind: "plan", prompt: "plan", why: "x" });
  assert.equal(lives[0].sessions["opus-1"].busy, true);
  const last = lives.at(-1).sessions;
  assert.equal(last["opus-1"].busy, false);
  assert.equal(last["opus-1"].turns, 1);
  assert.equal(last["opus-1"].ctx, 13300);
  assert.equal(last["opus-1"].label, "Opus");
  assert.deepEqual(Object.keys(last), ["opus-1"]);
});

test("stop hook: a session not on Haiku isn't the router (no fake 'Haiku' cost)", () => {
  assert.equal(routedState([{ model: "claude-haiku-5-5" }, { model: "claude-haiku-5-5" }]), "routed");
  assert.equal(routedState([{ model: "claude-opus-5-5" }]), "not-routed");
  assert.equal(routedState([{ model: "claude-haiku-5-5" }, { model: "claude-sonnet-5-5" }]), "not-routed");
  assert.equal(routedState([]), "unknown");
});

// --- v4.5 step 2-4: sync notes, handoffs, all-Opus estimate, relay check ------------------

import { gist, noteFor, opusTurn, takeNotes, CF_COMPACT_AT, CF_AFTER_COMPACT } from "../mcp/team.mjs";
import { callCost } from "../src/prices.mjs";
import { footerLine, relayCheck, routerText, turnOpusUSD, vsOpus } from "../hooks/stop.mjs";

const call = (read, write, out = 100, input = 5) => ({ usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out } });

test("opusTurn: first turn = same calls on Opus; later turns read the one session's bigger context", () => {
  const calls = [call(0, 6000), call(6000, 500)];
  const a = opusTurn(calls, { cfCtx: null, sessionPrev: 0 });
  assert.ok(Math.abs(a.usd - calls.reduce((s, c) => s + callCost("opus", c.usage), 0)) < 1e-12);
  assert.equal(a.cfCtx, 6505 + 100);
  // A fresh second session (its first prompt ~6k = system prompt the one session already has):
  // nothing new is written for the first call, the one session's 6.6k context is read instead.
  const b = opusTurn([call(0, 6000, 50)], { cfCtx: 6605, sessionPrev: 0 });
  const readOnly = 6605 * 0.2e-6 + 50 * 20e-6;
  assert.ok(Math.abs(b.usd - readOnly) < 1e-9, `${b.usd} vs ${readOnly}`);
  assert.equal(b.cfCtx, 6605 + 50);
  // A warm session: only its new tokens are written, on top of the one session's context.
  const c = opusTurn([call(10000, 2000, 0, 0)], { cfCtx: 30000, sessionPrev: 10000 });
  assert.ok(Math.abs(c.usd - (30000 * 0.2e-6 + 2000 * 8e-6)) < 1e-9);
  assert.equal(c.cfCtx, 32000);
  // Past the compaction point the one session restarts small.
  assert.equal(opusTurn([call(10000, 2000, 0, 0)], { cfCtx: CF_COMPACT_AT, sessionPrev: 10000 }).cfCtx, CF_AFTER_COMPACT);
  assert.deepEqual(opusTurn([], { cfCtx: 5, sessionPrev: 0 }), { usd: 0, cfCtx: 5 });
});

test("noteFor / takeNotes: facts from tools + start of the answer; newest kept when too long", () => {
  const n = noteFor({
    label: "Builder·Sonnet", prompt: "fix   the build",
    r: { text: "Fixed it.\n\nThe build passes now.\n\n" + "x".repeat(900), tools: [
      { name: "Edit", input: { file_path: "/p/a.swift" } }, { name: "Edit", input: { file_path: "/p/a.swift" } },
      { name: "Bash", input: { command: "xcodebuild -scheme App\nmore" } }, { name: "Read", input: { file_path: "/p/b" } }] },
    shortPath: (f) => f.replace("/p/", ""),
  });
  assert.equal(n, '- Builder·Sonnet · the user asked: "fix the build"\n  edited: a.swift\n  ran: xcodebuild -scheme App\n  answer: Fixed it. The build passes now.');
  assert.equal(gist("one\n\ntwo", 400), "one two");
  assert.equal(takeNotes([]), "");
  const block = takeNotes(["a".repeat(30), "b".repeat(30), "c".repeat(30)], 70);
  assert.match(block, /1 earlier turn left out/);
  assert.ok(!block.includes("aaa") && block.includes("bbb") && block.includes("ccc"));
});

test("sync notes: each session gets the others' turns once, never its own", async () => {
  const { workers, call: send } = setup();
  await send(1, { kind: "plan", prompt: "plan it", why: "x" });
  await send(2, { kind: "build", prompt: "build it", why: "x", force: "sonnet" });
  await send(3, { kind: "build", prompt: "more", why: "x", force: "sonnet" });
  await send(4, { kind: "plan", prompt: "review", why: "x" });
  const [planner, builder] = workers;
  assert.equal(planner.asked[0], "plan it");
  assert.match(builder.asked[0], /^<saviour-task name="main">[\s\S]*plan · Opus · "plan it"[\s\S]*\n\nbuild it$/);
  assert.equal(builder.asked[1], "more");                  // nothing new since its last turn
  assert.match(planner.asked[1], /"build it"[\s\S]*"more"/);
  assert.ok(!planner.asked[1].includes('"plan it"'));       // not its own turn
  await send(5, { kind: "risky", prompt: "risky", why: "x" });   // one session per model: the same Opus session
  assert.equal(workers.length, 2);
  assert.equal(planner.asked[2], "risky");
});

test("handoff: a big session writes notes after its answer, closes, and a fresh one starts with them", async () => {
  let releaseHandoff;
  const handoffDone = new Promise((r) => { releaseHandoff = r; });
  const big = (w, p) => p.startsWith("saviour: your context")
    ? handoffDone.then(() => ({ ...result(`claude-${w.spec.model}-5-5`), text: "## Goal\n" + "handoff notes ".repeat(30), costUSD: 0.02 }))
    : Promise.resolve(result(`claude-${w.spec.model}-5-5`, { mainCalls: [{ usage: { cache_read_input_tokens: w === workers[0] && w.asked.length > 1 ? 90000 : 1000, output_tokens: 10 } }] }));
  const out = [], workers = [], logs = [], saved = [];
  const server = createServer({ builder: () => "sonnet", cwd: "/proj", write: (m) => out.push(m), log: (r) => logs.push(r), live: () => {},
    makeWorker: (spec) => { const w = new FakeWorker(spec, big); workers.push(w); return w; },
    handoffAt: 80000, saveHandoff: (name, text) => { saved.push([name, text]); return "/home/.saviour/v45/handoffs/x/builder_sonnet-1.md"; } });
  const send = async (id, args) => {
    server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: args } });
    for (let i = 0; i < 50 && !out.some((m) => m.id === id); i++) await new Promise((r) => setImmediate(r));
    return out.find((m) => m.id === id);
  };
  await send(9, { kind: "build", prompt: "warm up", why: "x" });   // 1k: no handoff
  assert.equal(server.handing.size, 0);
  const first = await send(1, { kind: "build", prompt: "build", why: "x" });
  assert.equal(first.result.content[0].text, "done");      // the answer isn't held up by the handoff
  assert.ok(server.handing.has("sonnet-1"));
  const second = send(2, { kind: "build", prompt: "next", why: "x" }); // waits for the handoff
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(workers.length, 1);                          // still waiting
  assert.match(out.find((m) => m.id === 2)?.result?.content?.[0]?.text ?? "waiting", /waiting/);
  releaseHandoff();
  assert.equal((await second).result.content[0].text, "done");
  assert.equal(workers.length, 2);
  assert.match(workers[0].asked[2], /^saviour: your context is now about 90k tokens/);
  assert.equal(saved[0][0], "sonnet-1");
  assert.match(workers[1].asked[0], /^<saviour-handoff>[\s\S]*handoff notes[\s\S]*<\/saviour-handoff>\n\nnext$/);
  const row = logs.find((r) => r.handoff);
  assert.match(row.footer, /^↻ Sonnet handed off \(90k → fresh session: context 90k over 80k\) · \$0\.020 · notes: ~?\/?.*builder_sonnet-1\.md$/);
  assert.equal(row.opusUSD, 0);
  // The handoff text is used once; the fresh session is small, so no second handoff.
  assert.equal(server.handoffs.size, 0);
  assert.equal(server.handing.size, 0);
  await send(3, { kind: "build", prompt: "again", why: "x" });
  assert.equal(workers[1].asked[1], "again");
});

test("handoff: a too-short handoff keeps the old session", async () => {
  const script = (w, p) => Promise.resolve(p.startsWith("saviour: your context")
    ? { ...result("claude-sonnet-5-5"), text: "ok" }
    : result("claude-sonnet-5-5", { mainCalls: [{ usage: { cache_read_input_tokens: w.asked.length > 1 ? 90000 : 1000 } }] }));
  const logs = [], workers = [];
  const server = createServer({ builder: () => "sonnet", cwd: "/proj", write: () => {}, log: (r) => logs.push(r), live: () => {}, handoffAt: 80000,
    saveHandoff: () => null, makeWorker: (spec) => { const w = new FakeWorker(spec, script); workers.push(w); return w; } });
  server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { session: "builder_sonnet", prompt: "warm" } } });
  for (let i = 0; i < 20 && logs.length < 1; i++) await new Promise((r) => setImmediate(r));
  server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send", arguments: { session: "builder_sonnet", prompt: "go" } } });
  for (let i = 0; i < 50 && !logs.some((r) => r.handoff); i++) await new Promise((r) => setImmediate(r));
  assert.match(logs.find((r) => r.handoff).footer, /handoff failed \(the handoff was too short\)/);
  assert.equal(server.pool.size, 1);
  assert.equal(server.handoffs.size, 0);
});

test("a cancelled request is logged as cancelled (its answer is never shown)", async () => {
  let release;
  const { call: send, server, logs } = setup((w) => new Promise((r) => { release = () => r(result("claude-sonnet-5-5")); w.release = release; }));
  const p = send(1, { session: "builder_sonnet", prompt: "long" });
  await new Promise((r) => setImmediate(r));
  server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await p;
  assert.equal(logs[0].cancelled, true);
});

test("relay check: word for word passes (markdown/whitespace aside), a reworded answer warns", () => {
  const rows = [{ session: "builder_opus", answer: "I fixed the build.\n\n- **One** change.\n\nWhat should I write next?" }];
  assert.equal(relayCheck("I fixed the build.\n* One change.\n\nWhat should I write next?", rows), null);
  assert.match(relayCheck("The session fixed the build. One change. It is asking what to write next.", rows), /reworded Builder·Opus's answer\. The original is in \/wl-dashboard/);
  assert.equal(relayCheck("anything", [{ ...rows[0], cancelled: true }]), null);
  assert.equal(relayCheck("anything", [{ ...rows[0], handoff: true }]), null);
  assert.equal(relayCheck("anything", [{ session: "planner" }]), null);   // older server: no answer logged
  const entries = [
    { type: "user", message: { content: "old prompt" } },
    { type: "assistant", message: { content: [{ type: "text", text: "old" }] } },
    { type: "user", message: { content: "new prompt" } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "send" }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: "x" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "relayed" }] } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "side" }] } },
  ];
  assert.equal(routerText(entries), "relayed");
});

test("all-Opus per turn: rows' estimates, or Haiku's output at Opus prices; null for old rows", () => {
  assert.equal(turnOpusUSD([{ opusUSD: 0.1 }, { opusUSD: 0.05 }], []), 0.15000000000000002);
  assert.equal(turnOpusUSD([{ usd: 1 }], []), null);
  assert.ok(Math.abs(turnOpusUSD([], [{ usage: { output_tokens: 1000 } }]) - 0.02) < 1e-12);
  assert.equal(vsOpus(0.69, 1), "31% less");
  assert.equal(vsOpus(1.12, 1), "12% more");
  assert.equal(vsOpus(1, 0), "");
});

test("handoff: a session that starts big (from its handoff notes) doesn't hand off again right away", async () => {
  const logs = [];
  const server = createServer({ builder: () => "sonnet", cwd: "/proj", write: () => {}, log: (r) => logs.push(r), live: () => {}, handoffAt: 80000, saveHandoff: () => null,
    makeWorker: (spec) => new FakeWorker(spec, (w) => Promise.resolve(result("claude-sonnet-5-5", { mainCalls: [{ usage: { cache_read_input_tokens: 85000 + w.asked.length * 1000 } }] }))) });
  for (const id of [1, 2, 3]) {
    server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: { session: "builder_sonnet", prompt: "x" } } });
    for (let i = 0; i < 20 && logs.length < id; i++) await new Promise((r) => setImmediate(r));
  }
  assert.equal(logs.length, 3);
  assert.ok(!logs.some((r) => r.handoff));
});

// --- PLAN-v4.5 §17: plan block, replacement handoff, learned work ------------------------

test("the plan reaches building sessions once, and not twice on a follow-up", async () => {
  const { workers, call: send } = setup((w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, {
    text: w.spec.model === "opus" ? "PLAN: 1. tables 2. api 3. ui" : "built",
    mainCalls: [{ usage: { input_tokens: 10, cache_read_input_tokens: 12000, cache_creation_input_tokens: 990, output_tokens: w.spec.model === "opus" ? 3000 : 300 } }],
  })));
  await send(1, { kind: "plan", prompt: "plan it", why: "x" });
  await send(2, { kind: "build", prompt: "do step 1", why: "x" });
  assert.match(workers[1].asked[0], /^<saviour-task name="main">[\s\S]*<\/saviour-task>\n\n<saviour-plan>\nThe latest plan from your team's planning session \(Opus\)[\s\S]*PLAN: 1\. tables[\s\S]*<\/saviour-plan>\n\ndo step 1$/);
  assert.ok(!workers[1].asked[0].includes("The last answer in this task"));   // the plan block has it
  await send(3, { kind: "build", prompt: "do step 2", why: "x" });
  assert.equal(workers[1].asked[1], "do step 2");                          // seen it already
  await send(4, { kind: "plan", prompt: "replan", why: "x" });
  await send(5, { kind: "build", prompt: "go", why: "x", follows: true });  // carried, so no plan block
  assert.ok(!workers[1].asked[2].includes("<saviour-plan>"));
  assert.match(workers[1].asked[2], /<saviour-previous-answer>[\s\S]*PLAN:/);
});

test("a fresh session that replaces a big one starts from its handoff (written first)", async () => {
  const logs = [], workers = [], out = [];
  const script = (w, p) => Promise.resolve(p.startsWith("saviour: your context")
    ? { ...result(`claude-${w.spec.model}-5-5`), text: "## Goal\n" + "handoff notes ".repeat(30), costUSD: 0.02 }
    : result(`claude-${w.spec.model}-5-5`, { mainCalls: [{ usage: { input_tokens: 10, cache_read_input_tokens: w === workers[0] && w.asked.length > 1 ? 400_000 : 1000, output_tokens: 10 } }] }));
  const server = createServer({ builder: () => "sonnet", cwd: "/proj", write: (m) => out.push(m), log: (r) => logs.push(r), live: () => {}, handoffAt: 1e9, saveHandoff: () => null,
    makeWorker: (spec) => { const w = new FakeWorker(spec, script); workers.push(w); return w; } });
  const send = async (id, args) => {
    server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: args, _meta: { progressToken: id } } });
    for (let i = 0; i < 50 && !out.some((m) => m.id === id); i++) await new Promise((r) => setImmediate(r));
    return out.find((m) => m.id === id);
  };
  await send(1, { kind: "status", prompt: "a", why: "x" });
  await send(2, { kind: "status", prompt: "b", why: "x" });     // grows to 400k; a status turn doesn't pay for a fresh session
  assert.equal(server.handing.size, 0);
  const r = await send(3, { kind: "build", prompt: "c", why: "x" });
  assert.match(workers[0].asked[2], /^saviour: your context is now about 400k tokens/);
  assert.match(workers[0].asked[2], /The first prompt it will get is: "c"\. Make sure the notes cover what that needs\./);   // steered
  assert.equal(workers.length, 2);
  assert.match(workers[1].asked[0], /^<saviour-handoff>[\s\S]*handoff notes[\s\S]*<\/saviour-handoff>\n\n[\s\S]*c$/);
  assert.match(r.result.content[1].text, /new Sonnet: \d+% cheaper than Sonnet; Sonnet hands off to it/);
  assert.ok(out.some((m) => m.method === "notifications/progress" && /Sonnet · writing a handoff/.test(m.params.message)));
  assert.match(logs.find((x) => x.handoff).footer, /^↻ Sonnet handed off \(400k → fresh session: \d+% cheaper than Sonnet; Sonnet hands off to it\)/);
});

test("learned work = context growth, not cache writes (a cold rewrite isn't the task's work)", async () => {
  let n = 0;
  const { call: send, logs } = setup((w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, {
    mainCalls: [{ usage: ++n === 1
      ? { input_tokens: 10, cache_read_input_tokens: 12000, cache_creation_input_tokens: 990, output_tokens: 300 }   // ctx 13.3k
      : { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 14000, output_tokens: 300 } }],  // cache expired: all rewritten
  })));
  await send(1, { kind: "build", prompt: "a", why: "x" });
  await send(2, { kind: "build", prompt: "b", why: "x" });
  assert.equal(logs[0].work.add, 13300 - 8000);   // a new session: minus its system prompt
  assert.equal(logs[1].work.add, 14310 - 13300);  // grew 1k, though it wrote 14k
});

// --- effort per turn, the builder, tasks (PLAN-v4.5 §19) ---------------------------------

import { mkdtempSync, readFileSync as readFile, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

const opusBuilder = { builder: () => "opus" };

test("effort per turn: the same Opus session runs a build at medium, then an edit at low", async () => {
  const { workers, call, logs } = setup(undefined, opusBuilder);
  await call(1, { kind: "build", prompt: "build it", why: "x" });
  const res = await call(2, { kind: "edit", prompt: "rename foo", why: "x" });
  assert.equal(workers.length, 1);
  assert.equal(workers[0].spec.model, "opus");
  assert.equal(workers[0].spec.effort, "medium");            // starts at the first turn's effort
  assert.deepEqual(workers[0].efforts, ["low"]);             // then changed inside the session
  assert.deepEqual(logs.map((l) => l.effort), ["medium", "low"]);
  assert.match(res.result.content[1].text, /─ Opus·low \(Opus 5\.5\) · task main · edit · stayed/);
  await call(3, { kind: "edit", prompt: "rename bar", why: "x" });
  assert.deepEqual(workers[0].efforts, ["low"]);             // no call when it's already right
});

test("new task: a big session on another task stays for it, the new task gets a clean session", async () => {
  const big = (w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, {
    mainCalls: [{ usage: { input_tokens: 10, cache_read_input_tokens: w === workersRef[0] ? 12_000 + 20_000 * w.asked.length : 12_000, cache_creation_input_tokens: 990, output_tokens: 300 } }] }));
  const workersRef = [];
  const { workers, call } = setup(big, opusBuilder);
  workersRef.push = (...a) => Array.prototype.push.apply(workersRef, a);
  await call(1, { kind: "build", prompt: "login form", why: "x", task: "new", task_name: "Login page" });
  workersRef.push(workers[0]);
  await call(2, { kind: "build", prompt: "login errors", why: "x" });
  const res = await call(3, { kind: "build", prompt: "stripe fee calc", why: "x", task: "new", task_name: "stripe fees" });
  assert.equal(workers.length, 2);
  assert.match(res.result.content[1].text, /task stripe-fees · build · new Opus: clean context for task "stripe-fees" \(Opus holds \d+k of other tasks\)/);
  assert.match(res.result.content[1].text, /\[current task: stripe-fees; tasks: login-page, stripe-fees\]$/);
  assert.equal(workers[1].asked[0], "stripe fee calc");      // a new task: no brief, no other task's notes
  // Back to the login task: its own session, which knows it (no brief).
  const back = await call(4, { kind: "fix", prompt: "login bug", why: "x", task: "back", task_name: "login page" });
  assert.match(back.result.content[1].text, /task login-page · fix/);
  // It knows the task (no brief); it hears about the other task only because that one edited a file it uses.
  assert.match(workers[0].asked.at(-1), /^<saviour-note>[\s\S]*Opus #2 · the user asked: "stripe fee calc"\n  edited: src\/a\.js[\s\S]*<\/saviour-note>\n\nlogin bug$/);
});

test("fresh reviewer: a review skips the session that wrote the code; the fix stays with the reviewer", async () => {
  const { workers, call } = setup(undefined, opusBuilder);
  await call(1, { kind: "build", prompt: "build it", why: "x" });            // edits src/a.js
  const r = await call(2, { kind: "review", prompt: "review it", why: "x" });
  assert.equal(workers.length, 2);
  assert.match(r.result.content[1].text, /review · new Opus: a fresh reviewer, not the session that wrote the code/);
  assert.match(workers[1].asked[0], /^<saviour-task name="main">[\s\S]*build · Opus · "build it"[\s\S]*<\/saviour-task>\n\nreview it$/);
  await call(3, { kind: "fix", prompt: "fix those", why: "x", follows: true });
  assert.equal(workers.length, 2);
  assert.equal(workers[1].asked[1], "fix those");             // the reviewer has the findings
});

test("tasks are saved to .saviour (progress.md, tasks.json, kept out of git) and come back after a restart", async () => {
  const dir = joinPath(mkdtempSync(joinPath(tmpdir(), "wl-tasks-")), ".saviour");
  const a = setup(undefined, { ...opusBuilder, taskDir: dir });
  await a.call(1, { kind: "build", prompt: "login form", why: "x", task: "new", task_name: "login page" });
  const md = readFile(joinPath(dir, "progress.md"), "utf8");
  assert.match(md, /^# Saviour progress/);
  assert.match(md, /## login-page \(current\)\nStarted .* · 1 prompt · last .* · sessions: Opus\nFiles: src\/a\.js/);
  assert.match(md, /build · Opus · "login form"\n  edited: src\/a\.js\n  answer: done/);
  assert.equal(readFile(joinPath(dir, ".gitignore"), "utf8"), "*\n");
  assert.ok(existsSync(joinPath(dir, "tasks.json")));
  // A restart: the task is still current, and the first session gets its brief.
  const b = setup(undefined, { ...opusBuilder, taskDir: dir });
  assert.equal(b.server.tasks.current, "login-page");
  await b.call(1, { kind: "build", prompt: "more", why: "x" });
  assert.match(b.workers[0].asked[0], /^<saviour-task name="login-page">[\s\S]*"login form"[\s\S]*\n\nmore$/);
});

test("the builder setting is read on every prompt", async () => {
  let b = "sonnet";
  const { workers, call } = setup(undefined, { builder: () => b });
  await call(1, { kind: "build", prompt: "a", why: "x" });
  assert.equal(workers[0].spec.model, "sonnet");
  b = "opus";
  await call(2, { kind: "build", prompt: "b", why: "x" });
  assert.equal(workers[1].spec.model, "opus");
});

// --- corrections, checks, idle handoff, slim relay (PLAN-v4.5 §20) ------------------------

import { writeFileSync as writeFile, mkdirSync as mkdir } from "node:fs";
import { sessionSettings, SLIM_REPLY } from "../mcp/server.mjs";

// Results that carry a session id and a message id per turn, like the real worker.
const withIds = (w, extra = {}) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, {
  sessionId: w.spec.resume ? `fork-of-${w.spec.resume.id}` : `sid-${w.spec.label}`, lastUuid: `${w.spec.label}-${w.spec.resume ? "r" : ""}u${w.asked.length}`, ...extra }));

test("correction: the failed turn is rewound out of the session's context, then retried with what the user said", async () => {
  const { workers, call, logs, server } = setup((w) => withIds(w), opusBuilder);
  await call(1, { kind: "build", prompt: "add the fee calc", why: "x" });
  await call(2, { kind: "fix", prompt: "round fees to cents", why: "x" });
  const res = await call(3, { kind: "fix", prompt: "still wrong for 0.005", why: "x", follows: true, correction: true });
  assert.equal(workers.length, 2);
  assert.deepEqual(workers[1].spec.resume, { id: "sid-Opus", at: "Opus-u1", fork: true });   // back to the end of turn 1
  assert.equal(server.pool.get("opus-1").worker, workers[1]);                               // same session, new process
  assert.match(workers[1].asked[0], /^<saviour-retry>\nYour last attempt at the request below didn't work[\s\S]*src\/a\.js[\s\S]*The request: "round fees to cents"\n<\/saviour-retry>\n\nstill wrong for 0\.005$/);
  assert.match(res.result.content[1].text, /fix · correction: the failed attempt was taken out of the session's context/);
  assert.equal(logs.at(-1).correction, "rewind");
  assert.equal(server.totals["opus-1"].rewinds, 1);
  assert.equal(server.tasks.all.get("main").strikes, 1);
  // The old process exiting doesn't drop the session.
  workers[0].emit("exit", new Error("closed"));
  assert.ok(server.pool.has("opus-1"));
});

test("two strikes: a second correction in a row starts a fresh Opus session at high effort with the brief", async () => {
  const { workers, call, logs } = setup((w) => withIds(w), { builder: () => "sonnet" });
  await call(1, { kind: "build", prompt: "add the fee calc", why: "x" });
  await call(2, { kind: "fix", prompt: "round fees", why: "x" });
  await call(3, { kind: "fix", prompt: "still wrong", why: "x", correction: true });   // rewind
  const res = await call(4, { kind: "fix", prompt: "nope, still wrong", why: "x", correction: true });
  const fresh = workers.at(-1);
  assert.deepEqual([fresh.spec.model, fresh.spec.effort, fresh.spec.resume ?? null], ["opus", "high", null]);
  assert.match(fresh.asked[0], /^<saviour-task name="main">[\s\S]*"still wrong" \(the user said the previous answer was wrong\)[\s\S]*<\/saviour-task>\n\n<saviour-strikes>[\s\S]*<\/saviour-strikes>\n\nnope, still wrong$/);
  assert.match(res.result.content[1].text, /second correction in a row: a fresh Opus session/);
  assert.equal(logs.at(-1).correction, "fresh");
  await call(5, { kind: "fix", prompt: "thanks, now add docs", why: "x" });
  assert.equal(logs.at(-1).correction, undefined);
});

test("correction of a session's first turn: a fresh session on the same model retries", async () => {
  const { workers, call } = setup((w) => withIds(w), opusBuilder);
  await call(1, { kind: "build", prompt: "add login", why: "x" });
  const res = await call(2, { kind: "fix", prompt: "that broke the build", why: "x", correction: true });
  assert.equal(workers.length, 2);
  assert.equal(workers[1].spec.resume ?? null, null);
  assert.match(workers[1].asked.at(-1), /<saviour-retry>[\s\S]*The request: "add login"[\s\S]*\n\nthat broke the build$/);
  assert.match(res.result.content[1].text, /correction: a fresh Opus session retries without the failed attempt/);
});

test("checks: coding turns turn the session's check on; the result shows in the footer and sets the baseline", async () => {
  const root = mkdtempSync(joinPath(tmpdir(), "wl-checks-"));
  const proj = joinPath(root, "proj"); mkdir(proj);
  writeFile(joinPath(proj, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  const seen = [];
  const script = (w, p) => {
    const ctl = JSON.parse(readFile(w.spec.ctl, "utf8"));
    seen.push(ctl);
    if (ctl.active) writeFile(w.spec.ctl, JSON.stringify({ ...ctl, result: p.includes("bad") ? { ok: false, cmd: ctl.check, code: 1, sig: "boom", gaveUp: true, tries: 2 } : { ok: true, cmd: ctl.check, code: 0, tries: 1 } }));
    return Promise.resolve(result(`claude-${w.spec.model}-5-5`));
  };
  const out = [], logs = [], workers = [];
  const server = createServer({ builder: () => "opus", cwd: proj, write: (m) => out.push(m), log: (r) => logs.push(r), live: () => {}, ctlDir: joinPath(root, "ctl"),
    makeWorker: (spec) => { const w = new FakeWorker(spec, script); workers.push(w); return w; } });
  const send = async (id, args) => { server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: args } }); for (let i = 0; i < 30 && !out.some((m) => m.id === id); i++) await new Promise((r) => setImmediate(r)); return out.find((m) => m.id === id); };
  const a = await send(1, { kind: "build", prompt: "good change", why: "x" });
  assert.deepEqual([seen[0].active, seen[0].check, seen[0].maxBlocks], [true, "npm test", 2]);
  assert.match(a.result.content[1].text, /\n  check ✓ npm test \(fixed after 1 failed run\)/);
  assert.match(workers[0].asked[0], /^<saviour-check>This project's check is `npm test`\.[\s\S]*<\/saviour-check>\n\ngood change$/);
  await send(2, { kind: "build", prompt: "bad change", why: "x" });
  assert.match(logs.at(-1).footer, /check ✗ npm test \(still failing after 2 tries\)/);
  await send(3, { kind: "build", prompt: "another", why: "x" });
  assert.equal(seen[2].baseline, "boom");                   // last failure: there before this turn
  assert.equal(workers[0].asked[2], "another");             // told once per session
  await send(4, { kind: "explain", prompt: "what is this?", why: "x" });
  assert.equal(seen[3].active, false);                      // not a coding turn
  assert.ok(!logs.at(-1).footer.includes("check"));
  const st = sessionSettings(workers[0].spec.ctl);
  assert.match(st.hooks.PreToolUse[0].hooks[0].command, /session-trim\.mjs"$/);
  assert.match(st.hooks.Stop[0].hooks[0].command, /session-check\.mjs" ".*\.json"$/);
  assert.equal(sessionSettings().hooks.Stop, undefined);
});

test("idle handoff: a big session idle for 50 minutes writes its notes while its cache is warm, and the task keeps them", async () => {
  let clock = 1_000_000;
  const script = (w, p) => Promise.resolve(p.startsWith("saviour: your context")
    ? { ...result(`claude-${w.spec.model}-5-5`), text: "## Goal\n" + "idle notes ".repeat(30) }
    : result(`claude-${w.spec.model}-5-5`, { mainCalls: [{ usage: { input_tokens: 10, cache_read_input_tokens: 20_000 * w.asked.length, output_tokens: 10 } }] }));
  const { server, workers, call, logs } = setup(script, { ...opusBuilder, now: () => clock, saveHandoff: () => null, handoffAt: 1e9 });
  await call(1, { kind: "build", prompt: "a", why: "x", task: "new", task_name: "fees" });
  await call(2, { kind: "build", prompt: "b", why: "x" });
  clock += 30 * 60_000; server.tick();
  assert.equal(server.handing.size, 0);                     // 30 min: not yet
  clock += 21 * 60_000; server.tick();
  assert.ok(server.handing.has("opus-1"));
  await server.handing.get("opus-1");
  assert.match(workers[0].asked.at(-1), /^saviour: your context is now about 40k tokens[\s\S]*may come back to this task later/);
  assert.equal(server.pool.size, 0);
  assert.match(server.tasks.all.get("fees").handoff.text, /idle notes/);
  assert.match(logs.at(-1).footer, /handed off \(40k → fresh session: idle 50 min/);
  // Back much later (cache gone): a new session starts from those notes.
  clock += 3 * 60 * 60_000;
  await call(3, { kind: "build", prompt: "c", why: "x" });
  assert.match(workers[1].asked[0], /^<saviour-handoff>[\s\S]*idle notes/);
});

test("slim relay: the router gets a gist and a one-line reply; the Stop hook shows the answer word for word", async () => {
  const { call, logs } = setup((w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, { text: "I fixed it.\n\n```js\nx = 1\n```" })), { ...opusBuilder, state: () => ({ relay: "slim" }) });
  const res = await call(1, { kind: "fix", prompt: "fix", why: "x" });
  assert.equal(res.result.content[0].text, `[saviour: the user already sees this answer in full; Saviour shows it under your reply. Reply with only: ${SLIM_REPLY}]\nGist, for labeling the next prompt: I fixed it. \`\`\`js x = 1 \`\`\``);
  assert.equal(logs[0].relay, "slim");
  const msg = message({ rows: [logs[0]], haikuUSD: 0.001, total: 0.1 });
  assert.ok(msg.startsWith("I fixed it.\n\n```js\nx = 1\n```\n\n◆ Opus·medium · fix"));
  assert.equal(relayCheck(SLIM_REPLY, [logs[0]]), null);    // nothing to compare in slim mode
});

test("checks: a handoff turn never runs the check, and a failure one session saw counts as 'there before' for the others", async () => {
  const root = mkdtempSync(joinPath(tmpdir(), "wl-checks2-"));
  const proj = joinPath(root, "proj"); mkdir(proj);
  writeFile(joinPath(proj, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  let clock = 1_000_000;
  const seen = [];
  const script = (w, p) => {
    const ctl = JSON.parse(readFile(w.spec.ctl, "utf8"));
    seen.push({ model: w.spec.model, handoff: p.startsWith("saviour: your context"), ctl });
    if (p.startsWith("saviour: your context")) return Promise.resolve({ ...result(`claude-${w.spec.model}-5-5`), text: "## Goal\n" + "notes ".repeat(60) });
    if (ctl.active) writeFile(w.spec.ctl, JSON.stringify({ ...ctl, result: p.includes("bad") ? { ok: false, cmd: ctl.check, code: 1, sig: "boom", gaveUp: true, tries: 2 } : { ok: true, cmd: ctl.check, code: 0, tries: 0 } }));
    return Promise.resolve(result(`claude-${w.spec.model}-5-5`, { mainCalls: [{ usage: { input_tokens: 10, cache_read_input_tokens: 20_000 * w.asked.length, output_tokens: 10 } }] }));
  };
  const out = [], workers = [];
  const server = createServer({ builder: () => "sonnet", cwd: proj, write: (m) => out.push(m), log: () => {}, live: () => {}, ctlDir: joinPath(root, "ctl"), now: () => clock, saveHandoff: () => null, handoffAt: 1e9,
    makeWorker: (spec) => { const w = new FakeWorker(spec, script); workers.push(w); return w; } });
  const send = async (id, args) => { server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send", arguments: args } }); for (let i = 0; i < 30 && !out.some((m) => m.id === id); i++) await new Promise((r) => setImmediate(r)); return out.find((m) => m.id === id); };
  await send(1, { kind: "build", prompt: "good change", why: "x" });
  await send(2, { kind: "build", prompt: "bad change", why: "x" });        // Sonnet leaves the tests failing
  await send(3, { kind: "risky", prompt: "lock the seats", why: "x" });    // a new Opus session
  const opusTurn = seen.find((x) => x.model === "opus");
  assert.equal(opusTurn.ctl.baseline, "boom");                             // Sonnet's failure was there before Opus's turn
  clock += 51 * 60_000;
  server.tick();
  for (let i = 0; i < 50 && !seen.some((x) => x.handoff); i++) await new Promise((r) => setImmediate(r));
  const h = seen.find((x) => x.handoff);
  assert.ok(h, "the idle session wrote a handoff");
  assert.equal(h.ctl.active, false);                                       // no tests on a handoff turn
});

// --- fixes after bench4-lite (PLAN-v4.5 §23) ---------------------------------------------

test("files a session changed through Bash count: footer, sync note, task files, and the review avoids the writer", async () => {
  // The disk: each snapshot call returns the next state. Turn 1 changes src/b.js (Bash only).
  const states = [new Map([["src/b.js", "1:1"]]), new Map([["src/b.js", "2:2"], ["src/c.js", "1:1"]])];
  let n = 0;
  const snap = () => states[Math.min(n++, states.length - 1)];
  const bashOnly = (w) => Promise.resolve(result(`claude-${w.spec.model}-5-5`, { tools: [{ name: "Bash", input: { command: "python3 - <<EOF" } }] }));
  const { call, server, workers } = setup(bashOnly, { ...opusBuilder, snap });
  const res = await call(1, { kind: "build", prompt: "add the CSV export", why: "x" });
  assert.match(res.result.content[1].text, /\n  files: src\/b\.js, src\/c\.js\n/);
  assert.match(server.noteLog[0].text, /edited: src\/b\.js, src\/c\.js/);
  assert.deepEqual(server.tasks.all.get("main").files, ["src/b.js", "src/c.js"]);
  assert.deepEqual(server.tasks.all.get("main").writers, ["opus-1"]);
  const rev = await call(2, { kind: "review", prompt: "review it", why: "x" });
  assert.equal(workers.length, 2);
  assert.match(rev.result.content[1].text, /a fresh reviewer, not the session that wrote the code/);
});

test("rewind: the plan and sync notes the failed turn got come again with the retry", async () => {
  const { workers, call, server } = setup((w) => withIds(w), { builder: () => "sonnet" });
  await call(1, { kind: "build", prompt: "add fees", why: "x" });
  await call(2, { kind: "build", prompt: "add refunds", why: "x" });
  await call(3, { kind: "plan", prompt: "plan the invoices", why: "x" });            // another session: plan + note
  await call(4, { kind: "build", prompt: "build the invoices", why: "x" });          // the builder gets both
  const b = server.pool.get("sonnet-1");
  assert.match(b.worker.asked.at(-1), /<saviour-plan>[\s\S]*<saviour-note>[\s\S]*build the invoices$/);
  await call(5, { kind: "fix", prompt: "that's wrong", why: "x", correction: true });
  const retry = server.pool.get("sonnet-1").worker;
  assert.ok(retry.spec.resume, "rewound, not a fresh session");
  assert.match(retry.asked[0], /<saviour-plan>[\s\S]*<saviour-note>[\s\S]*plan the invoices[\s\S]*<saviour-retry>[\s\S]*"build the invoices"[\s\S]*that's wrong$/);
});

test("rewind: a carried answer the failed turn followed up on comes again", async () => {
  const { call, server } = setup((w) => withIds(w), { builder: () => "sonnet" });
  await call(1, { kind: "build", prompt: "add fees", why: "x" });
  await call(2, { kind: "build", prompt: "add refunds", why: "x" });
  await call(3, { kind: "plan", prompt: "plan the invoices", why: "x" });
  await call(4, { kind: "build", prompt: "build it", why: "x", follows: true });
  await call(5, { kind: "fix", prompt: "no, wrong", why: "x", correction: true });
  assert.match(server.pool.get("sonnet-1").worker.asked[0], /<saviour-previous-answer>[\s\S]*<saviour-retry>[\s\S]*no, wrong$/);
});

test("rewind: a plan the user rejected isn't given back to the session that wrote it", async () => {
  const { call, server } = setup((w) => withIds(w), opusBuilder);
  await call(1, { kind: "plan", prompt: "plan it", why: "x" });
  await call(2, { kind: "plan", prompt: "plan the invoices", why: "x" });
  await call(3, { kind: "plan", prompt: "no, that's wrong", why: "x", correction: true });
  const retry = server.pool.get("opus-1").worker;
  assert.ok(retry.spec.resume);
  assert.doesNotMatch(retry.asked[0], /<saviour-plan>/);
});

// --- the user's settings, read on every prompt ----------------------------------------------

test("settings: read on every prompt; the slider's builder and effort apply and the footer names them", async () => {
  let conf = { quality: 0 };
  const { workers, call, logs } = setup(undefined, { builder: null, settings: () => conf });
  const r1 = await call(1, { kind: "build", prompt: "a", why: "x" });
  assert.equal(workers[0].spec.model, "sonnet");
  assert.equal(workers[0].spec.effort, "low");
  assert.match(r1.result.content[1].text, /· build · new Sonnet: no open session fits · Sonnet \(your setting\) · effort low \(your setting\)/);
  assert.deepEqual(logs[0].yours, ["Sonnet (your setting)", "effort low (your setting)"]);
  assert.equal(logs[0].preset, "Max saving");
  conf = { quality: 50 };                                         // back to Balanced: Opus, no notes
  const r2 = await call(2, { kind: "build", prompt: "b", why: "x" });
  assert.equal(workers[1].spec.model, "opus");
  assert.doesNotMatch(r2.result.content[1].text, /your setting/);
  assert.equal(logs[1].yours, undefined);
});

test("settings: a kind set by hand wins; /wl-force still wins over it; broken settings fall back to defaults", async () => {
  let conf = { kinds: { review: { model: "sonnet", effort: "high" } } };
  const { workers, call } = setup(undefined, { builder: null, settings: () => conf });
  const r = await call(1, { kind: "review", prompt: "review it", why: "x" });
  assert.equal(workers[0].spec.model, "sonnet");
  assert.equal(workers[0].spec.effort, "high");
  assert.match(r.result.content[1].text, /Sonnet \(your setting\) · effort high \(your setting\)/);
  const f = await call(2, { kind: "review", prompt: "again", why: "x", force: "haiku" });
  assert.equal(workers.at(-1).spec.model, "haiku");
  assert.doesNotMatch(f.result.content[1].text, /your setting/);
  conf = null;
  const settingsThrow = setup(undefined, { builder: null, settings: () => { throw new Error("disk"); } });
  await settingsThrow.call(1, { kind: "build", prompt: "x", why: "x" });
  assert.equal(settingsThrow.workers[0].spec.model, "opus");      // the defaults
});

test("settings: checks off skips the project's check and says so; slim relay comes from the settings", async () => {
  const root = mkdtempSync(joinPath(tmpdir(), "wl-setcheck-")), proj = joinPath(root, "p");
  mkdir(proj, { recursive: true });
  writeFile(joinPath(proj, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  const out = [], workers = [];
  const server = createServer({ builder: () => "opus", cwd: proj, write: (m) => out.push(m), log: () => {}, live: () => {}, ctlDir: joinPath(root, "ctl"),
    settings: () => ({ checks: false, relay: "slim" }), snap: () => null,
    makeWorker: (spec) => { const w = new FakeWorker(spec, (wk) => Promise.resolve(result(`claude-${wk.spec.model}-5-5`))); workers.push(w); return w; } });
  server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { kind: "build", prompt: "go", why: "x" } } });
  for (let i = 0; i < 20 && !out.some((m) => m.id === 1); i++) await new Promise((r) => setImmediate(r));
  const res = out.find((m) => m.id === 1);
  assert.doesNotMatch(workers[0].asked[0], /saviour-check/);
  assert.match(res.result.content[1].text, /no check \(your setting\)/);
  assert.match(res.result.content[0].text, /the user already sees this answer/);   // slim relay
});
