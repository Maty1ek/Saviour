// Routing policy v4: "no-switch". Plain code, no model calls, fully unit-tested.
//
// Why: each model keeps its own cache of the conversation. Switching the main
// session's model makes the new model rewrite the whole conversation into its
// cache at 2x input price, and the API's 20-block lookback means a model that
// comes back after ~3 calls by others rewrites it again. Measured in v1-v3
// (see HANDOFF.md §4): switching ate all the savings.
//
// So the main conversation never changes model. It stays on MAIN (Sonnet), and
// its cache is always warm. The other tiers run beside it:
//
//   route "main"      Sonnet answers in the main session (normal work).
//   route "delegate"  Sonnet hands the task to the opus-helper subagent. The
//                     helper starts with a small fresh context (its own system
//                     prompt + a brief) instead of rewriting the conversation.
//   route "side"      A one-off Haiku call outside the session, for general
//                     questions that don't need the project or the
//                     conversation. Its Q&A is passed to the main session
//                     with the next prompt, so nothing is lost.
//
// Rules, in order:
//   1. A forced tier wins. A floor lifts the tier ("never below Sonnet").
//   2. opus  -> delegate.
//   3. haiku -> side, but only for a question that isn't about the current
//      work (Haiku outside the session can't see the project or full history).
//      Otherwise main: warm Sonnet answering a small question costs ~a cent.
//   4. Everything else -> main.

import { rank } from "./prices.mjs";

export const MAIN = "sonnet";
export const HELPER = "opus-helper";

/**
 * @param {object} o
 * @param {string} o.need              tier the classifier asked for (haiku|sonnet|opus)
 * @param {string} o.kind              question|task
 * @param {boolean} [o.aboutCurrentWork]
 * @param {string|null} [o.force]      forced tier for this prompt
 * @param {string|null} [o.floor]      minimum tier for the session
 * @returns {{route:"main"|"delegate"|"side", tier:string, model:string, why:string}}
 */
export function route({ need, kind, aboutCurrentWork = false, force = null, floor = null }) {
  let tier = force ?? need;
  let why = force ? "forced by you" : null;
  if (!force && floor && rank(floor) > rank(tier)) { tier = floor; why = `floor is ${floor}`; }

  if (tier === "opus") {
    return { route: "delegate", tier, model: "opus", why: why ?? "hard task: Opus helper, main session stays on Sonnet" };
  }
  if (tier === "haiku") {
    if (force || (kind === "question" && !aboutCurrentWork)) {
      return { route: "side", tier, model: "haiku", why: why ?? "general question: one-off Haiku call outside the session" };
    }
    return { route: "main", tier, model: MAIN, why: "about the current work: needs the full conversation, warm Sonnet is cheap" };
  }
  return { route: "main", tier, model: MAIN, why: why ?? "normal work on the warm main session" };
}

/**
 * Text added to the user's prompt so the main model hands the task to the helper.
 * The helper sees only the brief, so the brief has to carry the context.
 */
export function delegatePrompt(prompt, reason, { planning = false } = {}) {
  const brief = `Write a complete brief, because the helper can't see this conversation:
- the user's request, quoted exactly
- what we already know from this conversation: relevant files, findings, earlier changes, decisions
- constraints, and how to verify the result`;
  if (planning) {
    return `${prompt}

<router>
The router rated this as foundation work (${reason}) and assigned it to Opus: later work is built on these decisions. Hand it to the "${HELPER}" agent with the Task tool (subagent_type "${HELPER}", in the foreground, not in the background). Don't plan or decide it yourself first.
${brief}
- that this is planning: if the user wants a plan for the project, the helper writes it to a plan file (PLAN.md, or the plan file the project already has) so later turns can build from it
When the helper returns, give the user its plan and recommendations faithfully: keep its firm recommendations firm, keep its reasons, its open questions and the plan file's path. Don't water it down or add your own hedging.
</router>`;
  }
  return `${prompt}

<router>
The router rated this as hard work (${reason}) and assigned it to Opus. Hand it to the "${HELPER}" agent with the Task tool (subagent_type "${HELPER}", in the foreground, not in the background). Don't investigate or edit first: the helper does the work.
${brief}
When the helper returns, check its result briefly (for example run the tests if it didn't) and report to the user.
</router>`;
}

/** Side Q&A that happened outside the session, prepended to the next main prompt. */
export function withSideNotes(prompt, notes) {
  if (!notes.length) return prompt;
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);
  const body = notes.map(n => `Q: ${clip(n.q, 500)}\nA (Haiku): ${clip(n.a, 1500)}`).join("\n\n");
  return `<router-note>
Earlier the user asked side question(s) that were answered outside this session. For context only:

${body}
</router-note>

${prompt}`;
}

/** The subagent definition passed to `claude --agents`. */
export const AGENTS = {
  [HELPER]: {
    description: "Senior engineer on Opus for hard tasks: subtle bugs, concurrency, security, money or data safety, risky refactors. Use when the router assigns a task to Opus.",
    model: "opus",
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    prompt: `You are a senior engineer handling a hard task that the main agent delegated to you. You get a brief, not the full conversation; the brief is your context.

Work carefully: read the code you need, find the real cause, make the change, and verify it (run the tests when there are any). Keep changes focused on the task.

For planning or design work: read what exists first, then decide. Make firm recommendations with the reason for each, say what you rejected and why, and list only the open questions that really need the user. If asked for a plan, write it to the plan file.

Finish with a short report for the main agent:
- what you found (the cause)
- what you changed (files and the gist)
- how you verified it
- anything risky, uncertain or left undone`,
  },
};
