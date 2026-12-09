#!/usr/bin/env node
// Per-turn token profile of a Claude Code session transcript (~/.claude/projects/<dir>/<id>.jsonl).
// One row per user prompt: model, calls, cache writes, cache reads, output, context before/after.
// Usage: node runs/sim/extract.mjs <transcript.jsonl> [...]   (prints JSON lines)

import { readFileSync } from "node:fs";

export function turnsOf(file) {
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const isPrompt = (e) => e.type === "user" && !e.isMeta && !e.isSidechain && (
    typeof e.message?.content === "string" ||
    (Array.isArray(e.message?.content) && !e.message.content.some((c) => c.type === "tool_result") && e.message.content.some((c) => c.type === "text")));
  const turns = [];
  const seen = new Set();
  let cur = null;
  for (const e of rows) {
    if (isPrompt(e)) {
      const text = typeof e.message.content === "string" ? e.message.content : e.message.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
      cur = { prompt: text.slice(0, 160), model: null, calls: 0, cw: 0, cr: 0, inp: 0, out: 0, ctxStart: null, ctxEnd: 0 };
      turns.push(cur);
      continue;
    }
    const m = e.message;
    if (!cur || e.type !== "assistant" || !m?.usage || e.isSidechain) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const u = m.usage;
    const prompt = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    cur.model ??= m.model;
    cur.calls++;
    cur.cw += u.cache_creation_input_tokens || 0;
    cur.cr += u.cache_read_input_tokens || 0;
    cur.inp += u.input_tokens || 0;
    cur.out += u.output_tokens || 0;
    cur.ctxStart ??= prompt;
    cur.ctxEnd = prompt + (u.output_tokens || 0);
  }
  return turns.filter((t) => t.calls > 0);
}

if (process.argv[1]?.endsWith("extract.mjs")) {
  for (const f of process.argv.slice(2)) for (const [i, t] of turnsOf(f).entries()) console.log(JSON.stringify({ file: f.split("/").slice(-2).join("/"), turn: i + 1, ...t }));
}
