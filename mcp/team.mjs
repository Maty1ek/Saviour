// Saviour v4.5: what the three sessions share, and what one Opus session would have cost.
// Pure functions, used by mcp/server.mjs.
//
// - opusTurn:  the all-Opus estimate (one Opus session doing all the same work)
// - noteFor / takeNotes: sync notes, so a session knows what the others did since it last spoke
// - HANDOFF_*: the texts for handing a big session over to a fresh one

import { callCost, promptTokensOf } from "../src/prices.mjs";
import { counterfactual } from "../src/router.mjs";
import { PLAIN_SYS, turnCost } from "../src/costmodel.mjs";

// --- all-Opus estimate ------------------------------------------------------------

// One Opus session would auto-compact long before our sessions hand off. We model that
// as a reset to a summary-sized context, without charging for the compaction itself
// (which keeps the estimate on the low side, i.e. against us).
export const CF_COMPACT_AT = 160_000;
export const CF_AFTER_COMPACT = 30_000;

/**
 * One session turn, priced as if a single Opus session did it on top of everything
 * done so far in this Claude Code session.
 *
 * That one session's context (`cfCtx`) holds all three sessions' work, so each of
 * this turn's calls reads `extra` more tokens than it did here. The part already
 * seen is a cache read, the new part a write. A fresh session's first prompt is
 * mostly its system prompt, which the one session already has.
 *
 * It uses our sessions' small system prompt (~6k), while real Claude Code on Opus
 * starts at ~25k, so it understates the Opus cost.
 *
 * @param {object[]} mainCalls  this turn's main-thread calls ({usage})
 * @param {{cfCtx:number|null, sessionPrev:number}} o
 *   cfCtx: the one session's context so far (null before the first turn)
 *   sessionPrev: this session's context before the turn (0 = fresh session)
 * @returns {{usd:number, cfCtx:number|null}}
 */
export function opusTurn(mainCalls, { cfCtx, sessionPrev }) {
  if (!mainCalls?.length) return { usd: 0, cfCtx };
  const lastCtx = promptTokensOf(mainCalls.at(-1).usage ?? {}) + (mainCalls.at(-1).usage?.output_tokens || 0);
  if (cfCtx == null) {
    // The very first turn: the same calls, priced on Opus.
    const usd = mainCalls.reduce((s, c) => s + callCost("opus", c.usage ?? {}), 0);
    return { usd, cfCtx: lastCtx };
  }
  const first = promptTokensOf(mainCalls[0].usage ?? {});
  const own = sessionPrev > 0 ? Math.min(sessionPrev, first) : first;
  const extra = Math.max(0, cfCtx - own);
  const shifted = mainCalls.map((c) => ({ usage: { ...c.usage, cache_read_input_tokens: (c.usage?.cache_read_input_tokens || 0) + extra } }));
  const { usd } = counterfactual(shifted, cfCtx, "opus");
  let next = lastCtx + extra;
  if (next > CF_COMPACT_AT) next = CF_AFTER_COMPACT;
  return { usd, cfCtx: next };
}

/** A turn's measured work, from its main-thread calls: {calls, add, out}. */
export function workOf(mainCalls = []) {
  let add = 0, out = 0;
  for (const c of mainCalls) { add += c.usage?.cache_creation_input_tokens || 0; out += c.usage?.output_tokens || 0; }
  return { calls: mainCalls.length, add, out };
}

/**
 * The all-Opus estimate with the cost model (src/costmodel.mjs): the same work, done in
 * one plain Claude Code Opus session that holds everything done so far. The simulator
 * using the same model came within 2.5% of a measured plain-Opus run (PLAN-v4.5 §16).
 * @param {{calls:number, add:number, out:number}} work this turn's measured work
 * @param {number|null} cfCtx that one session's context so far (null: not started)
 * @returns {{usd:number, cfCtx:number}}
 */
export function opusEstimate(work, cfCtx) {
  if (!work?.calls) return { usd: 0, cfCtx };
  const c = turnCost("opus", { ctx: cfCtx ?? PLAIN_SYS, cold: false }, work);
  let next = c.ctxAfter;
  if (next > CF_COMPACT_AT) next = CF_AFTER_COMPACT;
  return { usd: c.usd, cfCtx: next };
}

// --- sync notes ---------------------------------------------------------------------

export const NOTE_MAX_CHARS = 4000; // ~1k tokens per prompt at most
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
export const clip = (s, n) => { const t = oneLine(s); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };

/** The start of an answer: its first paragraphs, cut at about `n` characters. */
export function gist(text, n = 400) {
  const paras = String(text ?? "").split(/\n\s*\n/).map(oneLine).filter(Boolean);
  let out = "";
  for (const p of paras) {
    if (out && out.length + p.length + 1 > n) break;
    out += (out ? " " : "") + p;
  }
  return clip(out || paras[0] || "", n);
}

/**
 * What one finished session turn tells the other sessions.
 * Facts from the turn (files changed, commands run), plus the start of the answer.
 * `files`: the files it changed (from the disk and its edit calls); without it, its edit calls.
 */
export function noteFor({ label, prompt, r, shortPath = (f) => f, files = null }) {
  const tools = r.tools ?? [];
  files ??= [...new Set(tools.filter((t) => EDIT_TOOLS.has(t.name))
    .map((t) => shortPath(t.input?.file_path ?? t.input?.notebook_path)).filter(Boolean))];
  const cmds = [...new Set(tools.filter((t) => t.name === "Bash" && t.input?.command)
    .map((t) => clip(String(t.input.command).split("\n")[0], 80)))];
  const lines = [`- ${label} · the user asked: "${clip(prompt, 200)}"`];
  if (files.length) lines.push(`  edited: ${files.slice(0, 12).join(", ")}${files.length > 12 ? ` (+${files.length - 12} more)` : ""}`);
  if (cmds.length) lines.push(`  ran: ${cmds.slice(-4).join(" ; ")}${cmds.length > 4 ? ` (${cmds.length} commands)` : ""}`);
  if (r.denials?.length) lines.push(`  blocked: ${r.denials.length} command${r.denials.length === 1 ? "" : "s"}`);
  if (r.isError) lines.push("  (the turn ended with an error)");
  lines.push(`  answer: ${gist(r.text) || "(no text answer)"}`);
  return lines.join("\n");
}

/**
 * Turn a session's queued notes into the block put before its next prompt, or "" when
 * there's nothing new. Keeps the newest notes when they don't all fit.
 */
export function takeNotes(queue, max = NOTE_MAX_CHARS) {
  if (!queue?.length) return "";
  const kept = [];
  let size = 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (kept.length && size + queue[i].length + 1 > max) break;
    kept.unshift(queue[i]);
    size += queue[i].length + 1;
  }
  const dropped = queue.length - kept.length;
  return [
    "<saviour-note>",
    "Since you last spoke, other sessions of your team worked in this folder (oldest first). The files on disk are current, so re-read a file before you edit it if they touched it.",
    ...(dropped ? [`(${dropped} earlier turn${dropped === 1 ? "" : "s"} left out; git status/diff and the plan file show the rest)`] : []),
    ...kept,
    "</saviour-note>",
  ].join("\n");
}

// --- handoffs -----------------------------------------------------------------------

// Quality cap: past this context a session hands off. The manager may hand off earlier when a
// fresh session is clearly cheaper (rare below ~130k with today's prices).
export const HANDOFF_AT = Number(process.env.SAVIOUR_HANDOFF_AT) || 80_000;

/**
 * @param {string} label
 * @param {number} ctx the session's context
 * @param {string} [next] what comes next, to steer the notes: the prompt the fresh session gets
 *   first, or why the session closes (e.g. it's been idle and the user may come back later)
 */
export const handoffPrompt = (label, ctx, next = "") =>
  `saviour: your context is now about ${Math.round(ctx / 1000)}k tokens, so a fresh ${label} session will take over your work after this message. ` +
  (next ? `${next} ` : "") +
  "Don't use any tools. Reply only with a handoff for it, in markdown, no intro. Sections:\n" +
  "1. Goal: what the user is trying to get done.\n" +
  "2. Decisions made and why.\n" +
  "3. Current state: what's done and works, what's half done, what's not started.\n" +
  "4. Files that matter, one line each.\n" +
  "5. Open problems and anything you were unsure of.\n" +
  "6. Next steps.\n" +
  "7. What the user told you to do or not do (their exact constraints, e.g. \"don't run the simulator\").\n" +
  "Be complete but concise: at most about 800 words. The new session can read the files itself.";

export const handoffBlock = (label, text) =>
  `<saviour-handoff>\nYou're taking over from an earlier ${label} session whose context got too big. Its handoff notes are below. Continue from them; the user sees one conversation, so don't mention the handoff unless asked.\n\n${String(text).trim()}\n</saviour-handoff>`;

// --- the plan ---------------------------------------------------------------------

export const PLAN_MAX_CHARS = 16_000;

/**
 * The latest plan, put before a session's prompt the first time it works after the plan
 * changed, so building sessions work from the plan and not from a one-line note.
 * @param {string} label the planning session
 * @param {string[]} parts the plan, then shorter updates to it (newest last)
 */
export function planBlock(label, parts) {
  const [base, ...updates] = parts;
  const head = base.length > PLAN_MAX_CHARS * 0.75 ? base.slice(0, PLAN_MAX_CHARS * 0.75) + "\n[…cut]" : base;
  const kept = [];
  let room = PLAN_MAX_CHARS - head.length;
  for (let i = updates.length - 1; i >= 0 && updates[i].length + 20 <= room; i--) { kept.unshift(updates[i]); room -= updates[i].length + 20; }
  return [
    "<saviour-plan>",
    `The latest plan from your team's planning session (${label}), for context. The user's prompt below says what to do now.`,
    "",
    head.trim(),
    ...kept.map((u, i) => `\n### Update ${i + 1}\n${u.trim()}`),
    "</saviour-plan>",
  ].join("\n");
}
