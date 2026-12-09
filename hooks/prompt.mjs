#!/usr/bin/env node
// UserPromptSubmit hook. /wl-* commands are handled here and blocked, so they cost
// nothing (no model call). When a session is forced (/wl-force), every prompt gets
// a <router> line telling the router which session to use.

import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings, saveSettings } from "../cc/lib.mjs";
import { COMMANDS, HOME, FORCE_NAMES, loadGlobal, saveGlobal, isOn, kTok, labelOf, liveFor, loadSess, money, MODEL_NAMES, saveSess, setOn } from "./lib.mjs";
import { vsOpus } from "./stop.mjs";
import { claudeBin } from "../src/worker.mjs";

const RESTART = "Start a new session for it to take effect: in a terminal, exit and run claude again; in VS Code or Cursor, open a new chat.";

const HELP = `Saviour commands
${COMMANDS}

How it works: Saviour keeps a pool of sessions (Haiku, Sonnet or Opus). For each prompt it reuses an
open session or starts a new one, whichever costs least while meeting what the prompt needs (Opus writes
code, plans and handles risky work), and sets the effort per prompt (low for small edits and questions,
high for risky work). Each task gets a clean session when the current one holds a lot of other work, and
a review goes to a session that didn't write the code. A session that gets big hands off to a fresh one.
After a coding prompt the session runs the project's tests before it answers. When you say an answer
was wrong, the failed attempt is taken out of the session's context and it retries; after two in a row,
a fresh Opus session starts with what went wrong. The line under each answer says which session ran, at
what effort, what it cost and whether the tests passed; /wl-status and /wl-dashboard show the totals and
the saving vs all-Opus. Tasks are logged in .saviour/progress.md.`;

/** Handle a /wl-* command. Returns the text to show, or null if the prompt isn't one. */
export function command(prompt, { sessionId, cwd }) {
  const m = prompt.trim().match(/^\/(?:saviour:)?wl-([a-z]+)\b\s*([\s\S]*)$/);
  if (!m) return null;
  const [, cmd, arg] = m;
  const sess = loadSess(sessionId);

  switch (cmd) {
    case "help":
      return HELP;
    case "on": {
      if (!claudeBin()) return "Saviour can't find the claude command, which its sessions run on, so it stayed off. Install Claude Code's CLI (so `claude` works in a terminal), or set SAVIOUR_CLAUDE_BIN to your claude binary, then /wl-on.";
      const r = setOn(true);
      if (r === "other-agent") return `Your settings already pick an agent ("${loadSettings().agent}"), so Saviour left them alone. Remove "agent" from ~/.claude/settings.json, then /wl-on.`;
      statusline("on");
      return r === "changed" ? `Saviour is ON. ${RESTART}`
        : `Saviour is already on. If this session isn't routed yet: ${RESTART.toLowerCase()}`;
    }
    case "off": {
      const r = setOn(false);
      statusline("off");
      return r === "changed"
        ? `Saviour is OFF; your old status line is back. ${RESTART} /wl-on turns it on again.`
        : "Saviour is already off.";
    }
    case "force": {
      const name = FORCE_NAMES[arg.trim().toLowerCase()];
      if (!name) return `Usage: /wl-force opus | sonnet | haiku\nNow: ${sess.force ? `forced to ${labelOf(sess.force)}` : "automatic"}`;
      sess.force = name; saveSess(sessionId, sess);
      return `Saviour: every prompt now goes to ${labelOf(name)}. /wl-auto to go back to automatic routing.`;
    }
    case "auto":
      sess.force = null; saveSess(sessionId, sess);
      return "Saviour: automatic routing.";
    case "status":
      return status({ sess, cwd });
    case "dashboard":
      return dashboard(arg.trim().toLowerCase(), cwd);
    default:
      return `Unknown command /wl-${cmd}.\n\n${HELP}`;
  }
}

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "server.mjs");

/** Start the local dashboard (detached; if it's already running it just opens the page). */
export function dashboard(arg, cwd, { run = spawn, runSync = spawnSync } = {}) {
  if (arg === "export") {
    const file = join(HOME, "dashboard-export.html");
    const r = runSync(process.execPath, [DASHBOARD, "--export", file], { encoding: "utf8", timeout: 30_000 });
    return r.status === 0 ? `Saviour dashboard saved: ${file}\nOne file, opens without a server. It contains your prompts and answers, so check before sharing.`
      : `Couldn't export the dashboard: ${(r.stderr || "").trim().split("\n").at(-1)}`;
  }
  run(process.execPath, [DASHBOARD, "--open", "--cwd", cwd], { detached: true, stdio: "ignore" }).unref();
  return "Saviour dashboard: http://127.0.0.1:4747 (opening in your browser). Local only; /wl-dashboard export saves it as one HTML file.";
}

const STATUSLINE = join(dirname(fileURLToPath(import.meta.url)), "statusline.mjs");
export const isOurLine = (sl) => !!sl?.command?.includes("hooks/statusline.mjs");

/** Put the Saviour status line in (saving the user's own) or take it out (bringing theirs back). */
export function statusline(on) {
  const s = loadSettings();
  const g = loadGlobal();
  if (on === "on") {
    if (isOurLine(s.statusLine)) return;
    g.prevStatusLine = s.statusLine ?? null;
    s.statusLine = { type: "command", command: `node "${STATUSLINE}"`, padding: 0 };
  } else {
    if (!isOurLine(s.statusLine)) return;
    if (g.prevStatusLine) s.statusLine = g.prevStatusLine; else delete s.statusLine;
    delete g.prevStatusLine;
  }
  saveSettings(s); saveGlobal(g);
}

export function status({ sess, cwd }) {
  const live = liveFor(cwd);
  const lines = [`Saviour · ${isOn() ? "ON" : "OFF (new sessions)"} · routing: ${sess.force ? `forced to ${labelOf(sess.force)}` : "automatic"}`];
  const all = Object.entries(live?.sessions ?? {});
  if (!all.length) lines.push("  no sessions yet: the first prompt starts one");
  for (const [id, s] of all) {
    const sent = (s.read ?? 0) + (s.write ?? 0) + (s.input ?? 0);
    const what = `${s.busy ? "working · " : s.open ? "" : "closed · "}${s.task ? `task ${s.task} · ` : ""}${s.turns} turn${s.turns === 1 ? "" : "s"} · ${money(s.usd)} · context ${kTok(s.ctx)}` +
      `${sent ? ` · cache hits ${Math.round((100 * (s.read ?? 0)) / sent)}%` : ""}${s.handoffs ? ` · ${s.handoffs} handoff${s.handoffs === 1 ? "" : "s"}` : ""}${s.rewinds ? ` · ${s.rewinds} rewind${s.rewinds === 1 ? "" : "s"}` : ""}`;
    lines.push(`  ${(s.label ?? labelOf(id)).padEnd(15)} ${what}`);
  }
  const opus = sess.opusUSD > 0 ? ` · all-Opus est. ${money(sess.opusUSD)} (${vsOpus(sess.cmpUSD, sess.opusUSD)})` : "";
  lines.push(`This Claude Code session: ${money(sess.usd)} (sessions + router)${opus}`);
  return lines.join("\n");
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  const prompt = String(input.prompt ?? "");
  const ctx = { sessionId: input.session_id, cwd: input.cwd ?? process.cwd() };
  const out = command(prompt, ctx);
  if (out !== null) {
    process.stdout.write(JSON.stringify({ decision: "block", reason: out }));
    return;
  }
  if (!isOn()) return;
  const extra = routerLines(ctx.sessionId);
  if (extra) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: extra } }));
}

/** <router> line for this prompt: a forced model. */
export function routerLines(sessionId) {
  const sess = loadSess(sessionId);
  const lines = [];
  if (sess.force && MODEL_NAMES[sess.force]) lines.push(`<router>The user forced every prompt to ${labelOf(sess.force)} (/wl-force). Call send with force "${sess.force}" (and the kind as usual), why "forced by you".</router>`);
  return lines.join("\n");
}

if (process.argv[1]?.endsWith("prompt.mjs")) main();
