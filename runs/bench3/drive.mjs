#!/usr/bin/env node
// tixly benchmark driver (bench3: 20 mixed prompts). One real headless Claude Code session, fed prompts.txt one by one.
//
//   node drive.mjs v45  <work-dir> [from=1] [to=20]   saviour router (Haiku) + warm sessions
//   node drive.mjs opus <work-dir> [from=1] [to=20]   plain Claude Code pinned to Opus (the alternative)
//
// <work-dir> gets a fresh copy of seed/ (if empty) and <work-dir>.jsonl gets one row per prompt.
// Both runs use auto permission mode with the same hard deny list. Uses your Pro 5h limit.

import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_DENY } from "../../mcp/server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [mode, dirArg, fromArg = "1", toArg = "99"] = process.argv.slice(2);
if (!["v45", "opus"].includes(mode) || !dirArg) { console.error("usage: node drive.mjs v45|opus <work-dir> [from] [to]"); process.exit(1); }
const dir = resolve(dirArg), out = dir + ".jsonl", wl = dir + ".wl";
mkdirSync(dir, { recursive: true }); mkdirSync(wl, { recursive: true });
if (!readdirSync(dir).length) cpSync(join(here, "..", "bench2", "seed"), dir, { recursive: true });
const prompts = readFileSync(join(here, "prompts.txt"), "utf8").split("\n").filter(Boolean);
const from = Number(fromArg), to = Math.min(Number(toArg), prompts.length);

const common = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
const args = mode === "v45"
  ? [...common, "--agent", "saviour:router"]
  : [...common, "--model", "opus", "--setting-sources", "project,local", "--strict-mcp-config",
     "--permission-mode", "auto", "--disallowedTools", ...SESSION_DENY];
const claude = spawn("claude", args, {
  cwd: dir, stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, SAVIOUR_HOME: wl, MCP_TOOL_TIMEOUT: "1800000" },
});

let buf = "", onResult = null, turn = null, rate = null;
claude.stdout.setEncoding("utf8");
claude.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "rate_limit_event") rate = ev.rate_limit_info ?? rate;
    if (ev.type === "assistant" && !ev.parent_tool_use_id && turn) {
      for (const b of ev.message?.content ?? []) {
        if (b.type === "text") turn.texts.push(b.text);
        if (b.type === "tool_use" && !turn.toolIds.has(b.id)) { turn.toolIds.add(b.id); turn.tools.push(b.name); }
      }
    }
    if (ev.type === "result") onResult?.(ev);
  }
});
claude.on("close", (code) => { if (onResult) { console.error(`claude exited (${code})`); process.exit(1); } });

const rows = () => existsSync(join(wl, "turns.jsonl"))
  ? readFileSync(join(wl, "turns.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "v45-session")
  : [];
const busy = () => {
  const live = join(wl, "v45", "live");
  if (!existsSync(live)) return false;
  return readdirSync(live).some((f) => { try { return Object.values(JSON.parse(readFileSync(join(live, f), "utf8")).sessions).some((s) => s.busy); } catch { return false; } });
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s).toLowerCase().replace(/[\s*_`#>|\-•"'‘’“”]/g, "");

for (let n = from; n <= to; n++) {
  const prompt = prompts[n - 1];
  const before = rows().length;
  turn = { texts: [], tools: [], toolIds: new Set() };
  const t0 = Date.now();
  const result = await new Promise((r) => { onResult = r; claude.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n"); });
  onResult = null;
  // v4.5: a long send can become a background task; wait until the sessions are idle (max 30 min).
  if (mode === "v45") { for (let i = 0; i < 1800 && busy(); i++) await sleep(1000); await sleep(1500); }
  const sess = mode === "v45" ? rows().slice(before) : [];
  const mainUSD = Object.values(result.model_usage_since_last_result ?? {}).reduce((s, u) => s + (u.costUSD || 0), 0);
  const sessionsUSD = sess.reduce((s, r) => s + (r.usd || 0), 0);
  const shown = turn.texts.join("\n");
  const row = {
    mode, turn: n, prompt, ms: Date.now() - t0,
    usd: { total: mainUSD + sessionsUSD, main: mainUSD, sessions: sessionsUSD },
    models: Object.keys(result.model_usage_since_last_result ?? {}),
    answer: shown,
    tools: turn.tools,
    ...(mode === "v45" ? {
      opusEst: sess.reduce((s, r) => s + (r.opusUSD || 0), 0),
      routes: sess.map((r) => ({ session: r.session, handoff: !!r.handoff, usd: r.usd, ctx: r.ctx, calls: r.calls, why: r.why ?? null, answer: r.answer ?? null })),
      relayedVerbatim: sess.filter((r) => r.answer && !r.handoff).every((r) => norm(shown).includes(norm(r.answer))),
    } : {}),
    fiveHour: rate?.unifiedWindows?.five_hour?.utilization ?? null,
    isError: !!result.is_error,
  };
  appendFileSync(out, JSON.stringify(row) + "\n");
  const who = mode === "opus" ? "Opus" : row.routes.map((r) => r.session + (r.handoff ? "↻" : "")).join("+") || "router";
  console.log(`#${n} ${who} $${row.usd.total.toFixed(3)} ${Math.round(row.ms / 1000)}s`);
}
claude.stdin.end();
