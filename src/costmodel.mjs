// Saviour cost model: what one turn costs in a given session.
// Used by the session manager (to pick a session) and by runs/sim (to test policies on
// recorded runs). Pure functions, no I/O.
//
// A turn has a "work" profile that doesn't depend much on which session runs it:
//   calls  API calls in the turn
//   add    tokens the turn writes into the conversation (prompt, tool results, outputs)
//   out    output tokens
// What does depend on the session: the context every call re-reads, whether that context
// is still cached, what the session must load first (a fresh session's system prompt,
// sync notes, files it hasn't read yet), and the model's price.

import { rates } from "./prices.mjs";

export const MODELS = ["haiku", "sonnet", "opus"];
export const EFFORTS = ["low", "medium", "high"];
export const SESSION_SYS = 8_000;    // a Saviour session's system prompt + tools (measured ~8k)
export const PLAIN_SYS = 30_000;     // plain Claude Code's (measured ~30k)
export const CACHE_TTL_MS = 60 * 60 * 1000; // 1h cache
// A handoff: the old session writes ~800 words (one call, no tools), the new one loads them.
export const HANDOFF_TOK = 1_200;
export const HANDOFF_WORK = { calls: 1, add: 400, out: HANDOFF_TOK };

// Default work per kind of prompt, at medium effort. From the Opus benchmark runs
// (runs/bench, runs/bench2). The manager replaces these with what it measures.
export const WORK = {
  question: { calls: 1, add: 1_000, out: 400 },     // general question (no project)
  explain:  { calls: 3, add: 3_500, out: 1_300 },   // about the project's code
  status:   { calls: 1, add: 1_000, out: 600 },
  plan:     { calls: 3, add: 6_500, out: 4_500 },
  build:    { calls: 4, add: 10_000, out: 8_000 },
  fix:      { calls: 3, add: 5_000, out: 3_500 },
  tests:    { calls: 3, add: 4_000, out: 4_000 },
  edit:     { calls: 2, add: 1_700, out: 500 },
  review:   { calls: 3, add: 11_000, out: 5_500 },
  risky:    { calls: 4, add: 8_000, out: 6_000 },
  research: { calls: 4, add: 9_000, out: 1_500 },   // web searches and pages (a guess until measured)
};

// How effort scales the work. An assumption until measured on real runs. Probe 2026-12-06:
// Opus answering the same short question used 44 output tokens at low effort vs 113 at high.
export const EFFORT_SCALE = {
  low:    { calls: 0.75, add: 0.85, out: 0.6 },
  medium: { calls: 1, add: 1, out: 1 },
  high:   { calls: 1.25, add: 1.15, out: 1.4 },
};

// Quality order. Effort is set per turn inside a session (probe 2026-12-06: changing it keeps
// the cache), so a session qualifies by its model alone: the floor's model or a stronger one.
export const modelRank = (m) => MODELS.indexOf(m);
export const effortRank = (e) => EFFORTS.indexOf(e);
export function meets(session, floor) {
  return modelRank(session.model) >= modelRank(floor.model);
}

export function scaleWork(work, effort = "medium") {
  const s = EFFORT_SCALE[effort] ?? EFFORT_SCALE.medium;
  return { calls: Math.max(1, Math.round(work.calls * s.calls)), add: work.add * s.add, out: work.out * s.out };
}

/**
 * Cost of one turn in one session.
 * @param {string} model
 * @param {object} st  the session before the turn:
 *   ctx    context tokens it holds (a new session: its system prompt)
 *   cold   true if that context isn't cached (new session, or idle past the cache TTL)
 *   load   tokens it must take in before the real work: sync notes, a handoff, files
 *          it hasn't read yet. Written once, then re-read by each call.
 * @param {object} work  {calls, add, out} (already scaled for effort)
 * @returns {{usd:number, write:number, read:number, out:number, ctxAfter:number}}
 */
export function turnCost(model, { ctx, cold = false, load = 0 }, work) {
  const r = rates(model, ctx + load + work.add);
  const calls = Math.max(1, work.calls);
  const write = (cold ? ctx : 0) + load + work.add;
  const base = ctx + load;
  // Call i re-reads what's cached so far: the base (except on a cold first call) plus
  // the turn's own growth up to that call.
  const step = work.add / calls;
  const read = (cold ? calls - 1 : calls) * base + step * (calls * (calls - 1)) / 2;
  const usd = write * r.write1h + read * r.read + work.out * r.out;
  return { usd, write, read, out: work.out, ctxAfter: base + work.add };
}

/**
 * What a session has to load before it can work, given what others did since it last spoke.
 * handoff: a carried answer and/or handoff notes; plan: the latest plan, if it hasn't seen it.
 */
export function loadFor(session, { othersAdded = 0, fresh = false, handoff = 0, plan = 0 } = {}) {
  const NOTE = othersAdded > 0 ? 800 : 0;                    // sync notes
  const REREAD = Math.min(15_000, othersAdded * 0.3);        // files they changed or it never read
  const WARMUP = fresh ? 5_000 : 0;                          // a new session reads the code it needs
  return NOTE + REREAD + WARMUP + handoff + plan;
}
