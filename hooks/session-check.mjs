#!/usr/bin/env node
// Stop hook for Saviour's sessions (passed with --settings, never the user's own Claude Code).
// When a session is about to answer after a coding turn, run the project's check (tests, type check
// or build). If it fails, the session keeps working with the error in front of it, at most
// `maxBlocks` times, before it answers. Anthropic: give Claude a check it can run.
//
// The server writes a small control file per session before each turn (argv[2]):
//   {active, check, blocks, maxBlocks, timeoutMs, baseline, result}
// and reads `result` back for the footer: {ok, cmd, code, ms, sig?, gaveUp?, timedOut?, before?}.
// baseline = the signature of the last failure this session saw (it was there before this turn).

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export const TAIL_LINES = 60;

/** What a failure looks like, without numbers (timings, counts, line numbers change between runs). */
export const signature = (output) => String(output ?? "").trimEnd().split("\n").slice(-20).join("\n").replace(/\d+/g, "#");

/**
 * Decide what to do with a finished check run. A failure identical to the one the session saw
 * last time (ctl.baseline) was there before this turn: reported, not blocked.
 */
export function verdict(ctl, run) {
  const result = { ok: run.status === 0 && !run.timedOut, cmd: ctl.check, code: run.status, ms: run.ms, ...(run.timedOut ? { timedOut: true } : {}) };
  if (result.ok || run.timedOut) return { result, block: null };
  result.sig = signature(run.output);
  if (ctl.baseline && ctl.baseline === result.sig && !(ctl.blocks > 0)) return { result: { ...result, before: true }, block: null };
  if ((ctl.blocks ?? 0) >= (ctl.maxBlocks ?? 2)) return { result: { ...result, gaveUp: true }, block: null };
  const tail = String(run.output ?? "").trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  return {
    result,
    block: `Saviour ran the project's check \`${ctl.check}\` and it failed (exit ${run.status}). Last lines:\n${tail}\n\n` +
      "Fix what your change broke, then finish. If this failure was there before your change or isn't about it, say so in your answer instead of fixing it.",
  };
}

// Bash commands that don't change files: reading, git inspection, running tests or type checks.
const READ_ONLY = /^(?:ls|cat|head|tail|grep|rg|find|wc|pwd|echo|which|file|stat|tree|git\s+(?:status|diff|log|show|blame)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck)|node\s+--test|npx\s+(?:tsc|jest|vitest|eslint)|pytest|python3?\s+-m\s+pytest|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|swift\s+test)\b/;
const UNSAFE = /[;&|`<>\n]|\$\(/;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Is this transcript entry a prompt (not a tool result, not a hook's feedback)? */
const isPrompt = (e) => e.type === "user" && !e.isMeta && !e.isSidechain &&
  (typeof e.message?.content === "string" || (Array.isArray(e.message?.content) && !e.message.content.some((b) => b.type === "tool_result")));

/**
 * Could the turn since the last prompt have changed files? Edits do; Bash does unless the command
 * only reads or runs tests. When unsure (no transcript), yes: the check runs.
 */
export function turnChanged(entries) {
  if (!entries?.length) return true;
  let i = entries.length - 1;
  while (i >= 0 && !isPrompt(entries[i])) i--;
  if (i < 0) return true;
  for (const e of entries.slice(i + 1)) {
    if (e.type !== "assistant" || e.isSidechain) continue;
    for (const b of e.message?.content ?? []) {
      if (b.type !== "tool_use") continue;
      if (EDIT_TOOLS.has(b.name)) return true;
      if (b.name === "Bash") {
        const c = String(b.input?.command ?? "").trim().replace(/\s2>&1(?=\s|$)/g, "");
        if (UNSAFE.test(c) || !READ_ONLY.test(c)) return true;
      }
    }
  }
  return false;
}

function readTranscript(f) {
  try { return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return null; }
}

function main() {
  const file = process.argv[2];
  let ctl;
  try { ctl = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!ctl.active || !ctl.check) return;
  let input = {};
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* no input */ }
  // Nothing changed this turn (first stop only; after a block the session was told to fix something): skip.
  if (!(ctl.blocks > 0) && input.transcript_path && !turnChanged(readTranscript(input.transcript_path))) return;
  const t0 = Date.now();
  const r = spawnSync("sh", ["-c", ctl.check], { cwd: input.cwd || process.cwd(), encoding: "utf8", timeout: ctl.timeoutMs ?? 180_000, maxBuffer: 20 * 1024 * 1024 });
  const run = { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}`, ms: Date.now() - t0, timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" };
  const { result, block } = verdict(ctl, run);
  ctl.result = { ...result, tries: ctl.blocks ?? 0 };
  if (block) ctl.blocks = (ctl.blocks ?? 0) + 1;
  try { writeFileSync(file, JSON.stringify(ctl)); } catch { /* best effort */ }
  if (block) process.stdout.write(JSON.stringify({ decision: "block", reason: block }));
}

if (process.argv[1]?.endsWith("session-check.mjs")) main();
