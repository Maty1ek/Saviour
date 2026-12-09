#!/usr/bin/env node
// Saviour Stop hook (router session). After each turn it shows the footer
// of every session turn that finished since the last time it ran (written by the
// MCP server to turns.jsonl), plus Haiku's own cost and the all-Opus estimate.
// Haiku never has to copy the footer itself. With slim relay (internal option) it shows the
// session's answer too, word for word, so the router keeps only a gist. In full relay it warns
// when Haiku reworded a session's answer instead of passing it on word for word. Never blocks.

import { existsSync, readFileSync } from "node:fs";
import { aliasOf, callCost, MODELS } from "../src/prices.mjs";
import { isRealPrompt, LOG, lastTurn, money, readLines } from "../cc/lib.mjs";
import { isOn, labelOf, loadSess, saveSess } from "./lib.mjs";

/** Session-turn rows for this project folder newer than `since` (ISO string). */
export function newRows(logText, cwd, since) {
  const rows = [];
  for (const l of logText.split("\n")) {
    if (!l.includes('"v45-session"')) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (r.kind === "v45-session" && r.cwd === cwd && r.at > since) rows.push(r);
  }
  return rows;
}

/**
 * Is this session actually routed? The router runs on Haiku. A session started before
 * /wl-on (or with another model) answers on its own model: "not-routed".
 */
export function routedState(mainCalls) {
  const models = new Set(mainCalls.map((c) => aliasOf(c.model)).filter(Boolean));
  if (!models.size) return "unknown";
  return [...models].every((m) => m === "haiku") ? "routed" : "not-routed";
}

export const NOT_ROUTED = "◆ Saviour is on, but this session isn't routed (it started before /wl-on). Start a new session to use the router.";

/** "31% less" / "12% more" than the all-Opus estimate. */
export function vsOpus(usd, opusUSD) {
  if (!(opusUSD > 0)) return "";
  const pct = Math.round((1 - usd / opusUSD) * 100);
  return pct >= 0 ? `${pct}% less` : `${-pct}% more`;
}

/**
 * The all-Opus estimate for this turn, or null if a row has none (written by an older
 * server). A turn the router answered alone would have been a short Opus turn: we count
 * only its output at Opus prices (low, i.e. against us).
 */
export function turnOpusUSD(rows, haikuCalls) {
  if (rows.some((r) => typeof r.opusUSD !== "number")) return null;
  if (rows.length) return rows.reduce((s, r) => s + r.opusUSD, 0);
  return haikuCalls.reduce((s, c) => s + (c.usage?.output_tokens || 0) * MODELS.opus.out / 1e6, 0);
}

/** The message shown to the user. `cmp` = { usd, opus }: totals over turns that have an estimate. */
export function message({ rows, haikuUSD, total, cmp = null, warn = null }) {
  const lines = rows.map((r) => {
    const foot = r.footer ?? `─ ${r.session} · ${money(r.usd)}`;
    return r.relay === "slim" && !r.handoff && !r.cancelled && r.answer ? `${r.answer.trimEnd()}\n\n${foot}` : foot;
  });
  const turnUSD = rows.reduce((s, r) => s + (r.usd || 0), 0) + haikuUSD;
  const parts = rows.length
    ? [`turn ${money(turnUSD)} (sessions ${money(turnUSD - haikuUSD)} + Haiku ${money(haikuUSD)})`]
    : [`Haiku ${money(haikuUSD)}`];
  parts.push(`total ${money(total)}`);
  if (cmp?.opus > 0) {
    // Same turns on both sides; when older turns had no estimate, show only the percentage.
    const same = Math.abs(cmp.usd - total) < 0.0005;
    parts.push(same ? `all-Opus est. ${money(cmp.opus)} (${vsOpus(cmp.usd, cmp.opus)})` : `vs all-Opus est.: ${vsOpus(cmp.usd, cmp.opus)}`);
  }
  lines.push(`◆ Saviour · ${parts.join(" · ")}`);
  if (warn) lines.push(warn);
  return lines.join("\n");
}

// --- did Haiku pass the answer on word for word? -------------------------------------

/** Everything the router itself wrote since the last typed prompt. */
export function routerText(entries) {
  let i = entries.length - 1;
  while (i >= 0 && !isRealPrompt(entries[i])) i--;
  const out = [];
  for (const e of entries.slice(i + 1)) {
    if (e.type !== "assistant" || e.isSidechain) continue;
    for (const b of e.message?.content ?? []) if (b.type === "text" && b.text) out.push(b.text);
  }
  return out.join("\n");
}

// Compare text only: whitespace, markdown marks and quote styles don't count.
const norm = (s) => String(s).toLowerCase().replace(/[\s*_`#>|\-•"'‘’“”]/g, "");

/** A warning if the router's text doesn't contain a session answer as written, else null. */
export function relayCheck(text, rows) {
  const shown = rows.filter((r) => !r.handoff && !r.cancelled && r.relay !== "slim" && typeof r.answer === "string" && r.answer.trim());
  if (!shown.length || !text?.trim()) return null;
  const t = norm(text);
  const changed = shown.filter((r) => !t.includes(norm(r.answer)));
  if (!changed.length) return null;
  const who = [...new Set(changed.map((r) => r.label ?? labelOf(r.session)))].join(" and ");
  return `⚠ saviour: the router reworded ${who}'s answer. The original is in /wl-dashboard, word for word.`;
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  if (!input.transcript_path || !isOn()) return;
  const cwd = input.cwd ?? process.cwd();
  const state = loadSess(input.session_id);

  const turn = lastTurn(input.transcript_path);
  const routed = routedState(turn.main);
  if (routed === "not-routed") {
    // Say it once per session, never show its cost as the router's.
    if (!state.warnedNotRouted) {
      state.warnedNotRouted = true;
      saveSess(input.session_id, state);
      process.stdout.write(JSON.stringify({ systemMessage: NOT_ROUTED }));
    }
    return;
  }
  const since = [state.last, turn.start ?? ""].sort().at(-1);
  // Only Haiku calls not counted yet (a background task can end a turn twice).
  const haikuCalls = turn.main.filter((c) => (c.ts ?? "") > since);
  const haikuUSD = haikuCalls.reduce((s, c) => s + callCost(aliasOf(c.model) ?? "haiku", c.usage), 0);
  const rows = existsSync(LOG) ? newRows(readFileSync(LOG, "utf8"), cwd, since) : [];
  if (!rows.length && !haikuCalls.length) return;

  const turnUSD = haikuUSD + rows.reduce((s, r) => s + (r.usd || 0), 0);
  state.usd += turnUSD;
  const opus = turnOpusUSD(rows, haikuCalls);
  if (opus != null) {
    state.cmpUSD = (state.cmpUSD || 0) + turnUSD;
    state.opusUSD = (state.opusUSD || 0) + opus;
  }
  let warn = null;
  try { warn = relayCheck(routerText(readLines(input.transcript_path)), rows); } catch { /* never break the footer */ }
  state.last = [new Date().toISOString(), ...rows.map((r) => r.at), ...haikuCalls.map((c) => c.ts ?? "")].sort().at(-1);
  saveSess(input.session_id, state);

  const cmp = state.opusUSD ? { usd: state.cmpUSD, opus: state.opusUSD } : null;
  process.stdout.write(JSON.stringify({ systemMessage: message({ rows, haikuUSD, total: state.usd, cmp, warn }) }));
}

if (process.argv[1]?.endsWith("stop.mjs")) main();
