#!/usr/bin/env node
// v4.5 benchmark driver: one real Claude Code session with the saviour router
// (Haiku + warm sessions), fed the splitcash prompts one by one. Compared later with
// the measured pinned-Opus run (opus.jsonl) by v45-compare.mjs.
//
// Usage: node v45-drive.mjs <empty-project-dir> <out.jsonl> [from=1] [to=10]
// Uses your Pro 5h limit. Logs go to <out>.wl/ (not ~/.saviour).
//
// Per turn it records: the router process's own cost (Haiku, from the stream's
// model_usage_since_last_result) and every session turn the MCP server logged.
// It waits until no session is busy before the next prompt, because a long `send`
// can become a background task in Claude Code.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [dirArg, outArg, fromArg = "1", toArg = "10"] = process.argv.slice(2);
if (!dirArg || !outArg) { console.error("usage: node v45-drive.mjs <empty-project-dir> <out.jsonl> [from] [to]"); process.exit(1); }
const dir = resolve(dirArg), out = resolve(outArg), wl = out + ".wl";
mkdirSync(dir, { recursive: true }); mkdirSync(wl, { recursive: true });
const prompts = readFileSync(join(here, "prompts-splitcash.txt"), "utf8").split("\n").filter(Boolean);
const from = Number(fromArg), to = Math.min(Number(toArg), prompts.length);

const claude = spawn("claude", [
  "-p", "--agent", "saviour:router",
  "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
], { cwd: dir, env: { ...process.env, SAVIOUR_HOME: wl, MCP_TOOL_TIMEOUT: "1800000" }, stdio: ["pipe", "pipe", "inherit"] });

let buf = "", onResult = null, texts = [];
claude.stdout.setEncoding("utf8");
claude.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "assistant" && !ev.parent_tool_use_id) for (const b of ev.message?.content ?? []) if (b.type === "text") texts.push(b.text);
    if (ev.type === "result") onResult?.(ev);
  }
});

const rows = () => existsSync(join(wl, "turns.jsonl"))
  ? readFileSync(join(wl, "turns.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "v45-session")
  : [];
const busy = () => {
  const live = join(wl, "v45", "live");
  if (!existsSync(live)) return false;
  return readdirSync(live).some((f) => { try { return Object.values(JSON.parse(readFileSync(join(live, f), "utf8")).sessions).some((s) => s.busy); } catch { return false; } });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let n = from; n <= to; n++) {
  const prompt = prompts[n - 1];
  const before = rows().length;
  texts = [];
  const t0 = Date.now();
  const result = await new Promise((r) => { onResult = r; claude.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n"); });
  // Background tasks: wait for the sessions to go idle (max 30 min).
  for (let i = 0; i < 1800 && busy(); i++) await sleep(1000);
  await sleep(1500);
  const sess = rows().slice(before);
  const routerUSD = Object.values(result.model_usage_since_last_result ?? {}).reduce((s, u) => s + (u.costUSD || 0), 0);
  const sessionsUSD = sess.reduce((s, r) => s + (r.usd || 0), 0);
  const row = {
    turn: n, prompt: prompt.slice(0, 120), ms: Date.now() - t0,
    usd: { total: routerUSD + sessionsUSD, router: routerUSD, sessions: sessionsUSD },
    opusEst: sess.reduce((s, r) => s + (r.opusUSD || 0), 0),
    routes: sess.map((r) => ({ session: r.session, handoff: !!r.handoff, usd: r.usd, ctx: r.ctx, why: r.why ?? null })),
    routerAnsweredItself: sess.length === 0,
    relayedVerbatim: sess.filter((r) => r.answer).every((r) => texts.join("\n").replace(/\s+/g, "").includes(r.answer.replace(/\s+/g, ""))),
  };
  appendFileSync(out, JSON.stringify(row) + "\n");
  console.log(`#${n} ${row.routes.map((r) => r.session + (r.handoff ? "↻" : "")).join("+") || "router"} $${row.usd.total.toFixed(3)} (${Math.round(row.ms / 1000)}s)`);
}
claude.stdin.end();
