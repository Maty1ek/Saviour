#!/usr/bin/env node
// Saviour Stop hook (router session). After each turn it shows a one-line footer for every
// session turn that finished since the last time it ran (written by the MCP server to
// turns.jsonl), with Haiku's own cost added in. It still keeps the totals and the all-Opus
// estimate for /wl-status and the status line. Haiku never has to copy the footer itself. With slim relay (internal option) it shows the
// session's answer too, word for word, so the router keeps only a gist. In full relay it warns
// when Haiku reworded a session's answer instead of passing it on word for word. Never blocks.

import { existsSync, readFileSync } from "node:fs";
import { aliasOf, callCost, MODELS } from "../src/prices.mjs";
import { isRealPrompt, LOG, lastTurn, money, readLines } from "../cc/lib.mjs";
import { isOn, kTok, labelOf, loadSess, saveSess } from "./lib.mjs";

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

// --- the footer: one short line per session turn ---------------------------------------
// Claude Code puts "Stop says:" in front of every line of a hook message, so the footer stays on
// one line: which session, the kind of prompt, what it cost, the check. A few words more only when
// something unusual happened. Totals and the all-Opus comparison live in /wl-status, the status
// line and the dashboard: on a single prompt that comparison is mostly noise.

const MODEL = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" };

/** "Opus·medium", "Opus·low #2": the session (from its id, e.g. "opus-2") and the turn's effort. */
export function sessionName(r) {
  const m = String(r.session ?? "").match(/^(haiku|sonnet|opus)-(\d+)$/);
  if (!m) return r.label ?? labelOf(r.session);
  return `${MODEL[m[1]]}${r.effort ? `·${r.effort}` : ""}${Number(m[2]) > 1 ? ` #${m[2]}` : ""}`;
}

/** The check, short: "tests ✓", "tests ✗ (was failing before)"; "" when none ran. */
export function checkShort(c) {
  if (!c?.cmd) return "";
  const what = /test/.test(c.cmd) ? "tests" : "check";
  if (c.ok) return `${what} ✓`;
  if (c.timedOut) return `${what} skipped (timed out)`;
  if (c.before) return `${what} ✗ (was failing before)`;
  return `${what} ✗ ${c.cmd}`;
}

/** What was unusual about a turn, in a few words each; [] for an ordinary one. */
export function turnNotes(r) {
  const out = [];
  const why = String(r.decision ?? "");
  if (r.correction === "rewind") out.push("retried without the failed attempt");
  else if (r.correction === "fresh") out.push("fresh session after two misses");
  else if (/not the session that wrote the code/.test(why)) out.push("fresh reviewer");
  else if (/hands off to it/.test(why)) out.push("took over from a full session");
  else if (/^new [^:]+: clean context/.test(why)) out.push("clean session for this task");
  if (r.force) out.push("forced");
  if (r.yours?.length) out.push("your setting");
  if (r.denials > 0) out.push(`${r.denials} command${r.denials === 1 ? "" : "s"} blocked`);
  const own = String(r.session ?? "").split("-")[0];
  const other = (Array.isArray(r.model) ? r.model : []).filter((m) => MODEL[own] && m && !String(m).includes(own));
  if (other.length) out.push(`⚠ answered by ${[...new Set(other.map((m) => MODEL[aliasOf(m)] ?? m))].join("+")}`);
  return out;
}

/** One session-turn row as a footer line. `extraUSD`: the router's cost, added to the turn it belongs to. */
export function footerLine(r, extraUSD = 0) {
  const usd = money((r.usd || 0) + extraUSD);
  if (r.handoff) return r.failed ? `⚠ ${r.label ?? labelOf(r.session)} couldn't hand off; it keeps going`
    : `↻ ${r.label ?? labelOf(r.session)} handed off to a fresh session (${kTok(r.ctx)}) · ${usd}`;
  if (r.cancelled) return `◆ ${sessionName(r)} · stopped · ${usd}`;
  return ["◆ " + sessionName(r), r.need, usd, checkShort(r.check), ...turnNotes(r)].filter(Boolean).join(" · ");
}

/** The message shown to the user: one line per session turn (the router's cost goes on the last one). */
export function message({ rows, haikuUSD, warn = null }) {
  const work = rows.filter((r) => !r.handoff);
  const lines = [];
  if (!work.length) lines.push(`◆ Haiku · answered directly · ${money(haikuUSD)}`);
  for (const r of rows) {
    const line = footerLine(r, r === work.at(-1) ? haikuUSD : 0);
    lines.push(r.relay === "slim" && !r.handoff && !r.cancelled && r.answer ? `${r.answer.trimEnd()}\n\n${line}` : line);
  }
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

  process.stdout.write(JSON.stringify({ systemMessage: message({ rows, haikuUSD, warn }) }));
}

if (process.argv[1]?.endsWith("stop.mjs")) main();
