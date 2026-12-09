// Saviour session manager: picks the session and the effort for each prompt.
//
// The router (Haiku) says what a prompt needs: its kind, whether it follows the last answer,
// and which task it belongs to. The manager turns that into a floor (minimum model) and an
// effort, prices every open session that meets the floor plus a new session, and takes the
// cheapest, staying with the current session unless another one saves enough.
//
// What it follows (Anthropic's Claude Code guidance, PLAN-v4.5 §19):
// - effort per turn: low for mechanical work, medium for building and plans, high for risky
//   work. Set inside the running session, which keeps its cache (probe 2026-12-06), so there
//   is one session per model, never a second one just for another effort.
// - the builder model (user setting, Opus by default) writes the code: build, fix, tests, edit.
// - new task, clean context: context from other tasks counts as a quality cost, so a new task
//   gets a fresh session once the current one holds much of something else.
// - a fresh reviewer: a review avoids the sessions that wrote the task's code.
// - the plan belongs to its task; every session working on that task gets it once.
// Pure logic, no I/O. Simulation: runs/sim/.

import { HANDOFF_AT } from "./team.mjs";
import { CACHE_TTL_MS, EFFORT_SCALE, HANDOFF_TOK, HANDOFF_WORK, SESSION_SYS, WORK, effortRank, loadFor, meets, modelRank, scaleWork, turnCost } from "../src/costmodel.mjs";

export const KINDS = ["explain", "status", "edit", "tests", "fix", "build", "plan", "review", "risky", "research", "question"];

// Kinds that write code: their floor is the builder model (a user setting).
export const CODE_KINDS = ["build", "fix", "tests", "edit"];
export const BUILDERS = ["opus", "sonnet"];
export const DEFAULT_BUILDER = "opus";

// Minimum model per kind (code kinds: the builder instead).
export const FLOOR = {
  question: { model: "haiku" },   // a general question the router chose to send
  explain: { model: "sonnet" },
  status: { model: "sonnet" },
  edit: { model: "sonnet" },
  tests: { model: "sonnet" },
  fix: { model: "sonnet" },
  build: { model: "sonnet" },
  plan: { model: "opus" },
  review: { model: "opus" },
  risky: { model: "opus" },
  research: { model: "sonnet" },  // needs the web: docs, versions, comparisons
};

// Effort per kind. Anthropic: medium is right for most coding (it's Claude Code's default),
// low for quick or mechanical work, high for subtle bugs and schema changes (our "risky").
// Thinking is billed as output. Plans stay at medium: the simulator put high-effort plans at
// +3-4% cost for no rule that asks for it (PLAN-v4.5 §19).
export const EFFORT = {
  question: "low", explain: "low", status: "low", edit: "low",
  tests: "medium", fix: "medium", build: "medium", review: "medium", plan: "medium", research: "medium",
  risky: "high",
};
export const DEFAULT_EFFORT = "medium";

export const STAY = 0.10;      // leave the current session only if another saves more than this
export const GROW = 0.15;      // open a new session only if it saves more than this over the best open one
export const MAX_OPEN = 5;
export const CARRY_MAX_CHARS = 12_000;
export const MIN_GROWTH = 30_000;   // a session hands off only after this much growth since its first turn
export const PLAN_REPLACE_TOK = 500; // a plan answer this long replaces the plan; a shorter one is an update to it
export const PLAN_MAX_TOK = 4_000;
// Quality cost of context from other tasks: a session holding this much of it counts as twice
// its price (10k: +20%, 25k: +50%). Not money: Anthropic's "unrelated context hurts quality".
export const QUALITY_TOK = 50_000;
export const BRIEF_TOK = 1_000;     // a task's brief, given to a session that hasn't worked on the task
export const MAIN_TASK = "main";
// Before the cache expires: an idle session this big writes its handoff while it's still cheap
// (cache warm), then closes. A cold rewrite of 30k on Opus costs ~$0.24; the notes ~$0.03.
export const IDLE_HANDOFF_MS = CACHE_TTL_MS - 10 * 60_000;
export const IDLE_HANDOFF_CTX = 30_000;
// Answers the next prompt usually acts on ("fix the ones that matter", "build it", "do that"):
// the session that wrote one keeps it, with the files it read, for one more turn instead of
// handing off right after it (bench4-lite #11: a handoff after a review cost more than staying).
// Past HOLD_MAX × the cap it hands off anyway.
export const HOLD_KINDS = ["review", "plan", "explain", "research"];
export const HOLD_MAX = 1.25;
/** Should this idle session write its handoff now, before its cache expires? */
export const idleHandoffDue = (s, now) =>
  !s.busy && s.turns >= 2 && s.ctx >= IDLE_HANDOFF_CTX && now - s.lastAt >= IDLE_HANDOFF_MS && now - s.lastAt < CACHE_TTL_MS;

const NAME = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" };
export const specLabel = ({ model, effort }) => (effort ? `${NAME[model] ?? model}·${effort}` : NAME[model] ?? model);
const pct = (a, b) => Math.round((1 - a / b) * 100);
const kTok = (n) => `${Math.round(n / 1000)}k`;

/** Tokens a session holds from tasks other than `task`. */
export const unrelated = (s, task) =>
  Object.entries(s.tasks ?? {}).reduce((sum, [t, n]) => (t === task ? sum : sum + n), 0);

export class Manager {
  /**
   * @param {{learned?:object, efforts?:boolean, cap?:number, builder?:string}} [o]
   *   learned: work per kind measured earlier (normalized to medium effort)
   *   efforts: effort per kind (off: every turn at medium)
   *   cap: a session's context past this hands off to a fresh one
   *   builder: the model that writes code (opus | sonnet)
   *   effortTable: effort per kind from the user's settings (default: EFFORT)
   *   models: lowest model per kind the user set by hand (beats the builder and FLOOR)
   *   allowed: {haiku, sonnet} false = turned off; a floor on it moves up to the next model
   */
  constructor({ learned = {}, efforts = true, cap = HANDOFF_AT, builder = DEFAULT_BUILDER, effortTable = null, models = null, allowed = null } = {}) {
    this.learned = { ...learned };
    this.efforts = efforts;
    this.cap = cap;
    this.capNote = "";     // " (your setting)" when the user's settings changed the cap
    this.builder = builder;
    this.effortTable = effortTable;
    this.models = models;
    this.allowed = allowed;
    this.added = 0;        // tokens all sessions have added so far
    this.addedBy = {};     // task -> tokens added on it (drives sync-note / re-read cost: only the same task's work matters)
    this.cur = null;       // id of the session that did the last turn
    this.lastOut = 0;      // output tokens of the last turn (what a follow-up must carry)
    this.lastWasPlan = false;
    this.planSeq = 0;      // plan versions, numbered across all tasks
    this.plans = {};       // task -> {seq, tok}: its latest plan, which every session on the task gets once
    this.task = MAIN_TASK; // the task of the last turn
    this.warm = {};        // model -> when a session on it last ran (its system prompt stays cached for the TTL)
  }

  /** The current task's plan ({seq: 0} before there is one). */
  get plan() { return this.plans[this.task] ?? { seq: 0, tok: 0 }; }

  /** Is this model allowed by the user's settings? (Opus always is.) */
  allows(model) {
    return model === "opus" || this.allowed?.[model] !== false;
  }

  /** A model the user turned off moves up: Haiku → Sonnet → Opus. */
  up(model) {
    if (model === "haiku" && !this.allows("haiku")) model = "sonnet";
    if (model === "sonnet" && !this.allows("sonnet")) model = "opus";
    return model;
  }

  /** Minimum model for a kind: the user's pick, else the builder (code kinds) or FLOOR. A forced model replaces it. */
  floorFor(kind, force = null) {
    if (force) return { model: force };
    const model = this.models?.[kind]
      ?? (CODE_KINDS.includes(kind) ? (BUILDERS.includes(this.builder) ? this.builder : DEFAULT_BUILDER) : (FLOOR[kind] ?? FLOOR.build).model);
    return { model: this.up(model) };
  }

  /** The effort a kind's turn runs at: the user's table, else EFFORT. */
  effortFor(kind) {
    return this.efforts ? this.effortTable?.[kind] ?? EFFORT[kind] ?? DEFAULT_EFFORT : DEFAULT_EFFORT;
  }

  /** Apply resolved user settings (mcp/settings.mjs resolve()). `builder` overrides the settings' builder (tests, benchmarks). */
  configure(conf, { builder = null, capNote = "" } = {}) {
    this.builder = builder ?? conf.builder;
    this.effortTable = conf.effort;
    this.models = conf.overrides;
    this.allowed = conf.allowed;
    this.cap = conf.handoffAt;
    this.capNote = capNote;
  }

  /** Expected work for a kind at an effort: what we measured, else the defaults. */
  workFor(kind, effort = this.effortFor(kind)) {
    return scaleWork(this.learned[kind] ?? WORK[kind] ?? WORK.build, effort);
  }

  /** Tokens of plan a session must load: its task's latest plan if it hasn't seen it (unless it's the answer being carried). */
  planLoad(s, carry = false, task = this.task) {
    const p = this.plans[task];
    if (!p?.seq || s.planSeq === p.seq) return 0;
    return carry && this.lastWasPlan ? 0 : p.tok;
  }

  /**
   * Predicted cost of the turn in session `s` (an open session, or a spec for a new one).
   * `replaces`: the open session a new one takes over from; it writes a handoff first (priced in).
   * `briefed`: the task has history, so a session new to it loads the task's brief.
   */
  price(s, { kind, follows, sessions, now, fresh, replaces = null, task = this.task, briefed = false }) {
    const sysWarm = fresh && (sessions.some((o) => o.model === s.model && now - o.lastAt <= CACHE_TTL_MS)
      || now - (this.warm[s.model] ?? -Infinity) <= CACHE_TTL_MS);
    const cold = fresh ? !sysWarm : now - s.lastAt > CACHE_TTL_MS;
    const carry = follows && (fresh || s.id !== this.cur) ? this.lastOut : 0;
    const done = this.addedBy[task] ?? 0;
    const othersAdded = Math.max(0, !fresh ? done - (s.seenBy?.[task] ?? 0) : replaces ? done - (replaces.seenBy?.[task] ?? 0) : done);
    const brief = briefed && !replaces && !(s.tasks && task in s.tasks) ? BRIEF_TOK : 0;
    const load = loadFor(s, {
      othersAdded, fresh: fresh && this.added > 0, handoff: carry + (replaces ? HANDOFF_TOK : 0) + brief, plan: this.planLoad(s, carry > 0, task),
    });
    let usd = turnCost(s.model, { ctx: fresh ? SESSION_SYS : s.ctx, cold, load }, this.workFor(kind)).usd;
    if (replaces) usd += turnCost(replaces.model, { ctx: replaces.ctx, cold: now - replaces.lastAt > CACHE_TTL_MS }, HANDOFF_WORK).usd;
    return usd;
  }

  /** Price plus the quality cost of other tasks' context in the session. */
  score(usd, s, task) {
    return usd * (1 + unrelated(s, task) / QUALITY_TOK);
  }

  /**
   * Pick a session and the turn's effort.
   * @param {object[]} sessions open sessions: {id, model, ctx, lastAt, seen, planSeq, busy, task, tasks}
   * @param {{kind:string, follows?:boolean, force?:string, now?:number, task?:string, briefed?:boolean, avoid?:string[]}} req
   *   force: a model the user pinned (/wl-force); only that model qualifies, up or down.
   *   task: the prompt's task; briefed: that task has history (a session new to it gets a brief).
   *   avoid: session ids that mustn't take it (a review avoids the sessions that wrote the code).
   * @returns {{session:object|null, spec:{model}|null, effort:string, replaces?:object|null, usd:number, reason:string}}
   *   session = an open session to use, or spec = start a new session like this; replaces = the
   *   open session it takes over from (it writes a handoff, then closes).
   */
  choose(sessions, { kind, follows = false, force = null, now = Date.now(), task = MAIN_TASK, briefed = false, avoid = [] }) {
    kind = FLOOR[kind] ? kind : "build";
    const floor = this.floorFor(kind, force);
    const effort = this.effortFor(kind);
    const fits = (s) => (force ? s.model === force : meets(s, floor) && this.allows(s.model));
    const ctx = { kind, follows, sessions, now, task, briefed };
    const avoided = sessions.filter((s) => avoid.includes(s.id) && fits(s));
    const open = sessions.filter((s) => !s.busy && fits(s) && !avoid.includes(s.id))
      .map((s) => { const usd = this.price(s, { ...ctx, fresh: false }); return { s, usd, score: this.score(usd, s, task) }; })
      .sort((a, b) => a.score - b.score);
    const spec = { model: floor.model };
    const label = specLabel(spec);
    if (!open.length) {
      const busy = sessions.some((s) => s.busy && fits(s));
      const reason = avoided.length && kind === "review" ? `new ${label}: a fresh reviewer, not the session that wrote the code`
        : busy ? `new ${label}: the fitting session is busy` : `new ${label}: no open session fits`;
      return { session: null, spec, effort, replaces: null, usd: this.price(spec, { ...ctx, fresh: true }), reason };
    }
    let best = open[0];
    const here = open.find((o) => o.s.id === this.cur);
    let reason;
    if (here && best !== here) {
      if (best.score > here.score * (1 - STAY)) { best = here; reason = `stayed: switching saves under ${Math.round(STAY * 100)}%`; }
      else reason = unrelated(here.s, task) > unrelated(best.s, task) ? `switched to the session that knows this task` : `switched: ${pct(best.usd, here.usd)}% cheaper than staying`;
    } else reason = here ? "stayed: cheapest" : "cheapest open session";
    if (avoided.length && kind === "review") reason += "; not the session that wrote the code";
    // A new session takes over, with a handoff, from an open one on the same model and task.
    // Not one that started big and hasn't grown since: a fresh one would read all that again.
    const replaces = open.find((o) => o.s.model === spec.model && (o.s.task ?? MAIN_TASK) === task)?.s ?? null;
    if (replaces && replaces.ctx - (replaces.startCtx ?? 0) < MIN_GROWTH && unrelated(best.s, task) === 0) return { session: best.s, spec: null, effort, replaces: null, usd: best.usd, reason };
    const handoff = replaces && replaces.ctx - (replaces.startCtx ?? 0) >= MIN_GROWTH ? replaces : null;
    const fresh = this.price(spec, { ...ctx, fresh: true, replaces: handoff });
    if (fresh < best.score * (1 - GROW)) {
      const who = best.s.label ?? specLabel(best.s);
      const other = unrelated(best.s, task);
      const why = other > 0 && fresh >= best.usd * (1 - GROW)   // it wins on quality, not on price
        ? `clean context for task "${task}" (${who} holds ${kTok(other)} of other tasks)`
        : `${pct(fresh, best.usd)}% cheaper than ${who}`;
      return { session: null, spec, effort, replaces: handoff, usd: fresh,
        reason: `new ${label}: ${why}${handoff ? `; ${handoff.label ?? specLabel(handoff)} hands off to it` : ""}` };
    }
    return { session: best.s, spec: null, effort, replaces: null, usd: best.usd, reason };
  }

  /**
   * After a turn: learn its work and update the shared state. Update `s.ctx` first.
   * @param {object} s the session that ran it (gets .seen, .planSeq, .startCtx, .task, .tasks)
   * @param {string} kind
   * @param {{calls:number, add:number, out:number}} work measured; add = how much its context grew
   * @param {number} load tokens it loaded first (handoff, brief, plan, notes, carry); not part of the kind's work
   * @param {number} [now]
   * @param {{task?:string, effort?:string}} [o] the turn's task and effort
   * @returns {{plan:"replace"|"append"|null}} what this turn did to the task's plan
   */
  record(s, kind, work, load = 0, now = Date.now(), { task = MAIN_TASK, effort = this.effortFor(kind) } = {}) {
    if (FLOOR[kind] && work.calls > 0) {
      const sc = EFFORT_SCALE[effort] ?? EFFORT_SCALE.medium;
      const norm = { calls: work.calls / sc.calls, add: Math.max(0, work.add - load) / sc.add, out: work.out / sc.out };
      const old = this.learned[kind];
      const a = 0.3; // moving average: recent turns count more
      this.learned[kind] = old
        ? { calls: old.calls + a * (norm.calls - old.calls), add: old.add + a * (norm.add - old.add), out: old.out + a * (norm.out - old.out), n: (old.n ?? 1) + 1 }
        : { ...norm, n: 1 };
    }
    this.task = task;
    let plan = null;
    if (kind === "plan" && work.calls > 0) {
      const p = this.plans[task];
      plan = !p?.seq || work.out >= PLAN_REPLACE_TOK ? "replace" : "append";
      this.plans[task] = { seq: ++this.planSeq, tok: Math.min(PLAN_MAX_TOK, (plan === "append" ? p.tok : 0) + work.out) };
    }
    this.lastWasPlan = kind === "plan";
    this.added += work.add;
    this.addedBy[task] = (this.addedBy[task] ?? 0) + work.add;
    s.seen = this.added;
    s.seenBy = { ...s.seenBy, [task]: this.addedBy[task] };
    s.planSeq = this.plans[task]?.seq ?? 0;   // it saw the plan: it got it, or carried it, or wrote it
    s.startCtx ??= s.ctx;
    s.task = task;
    s.tasks = { ...s.tasks, [task]: (s.tasks?.[task] ?? 0) + work.add };
    this.warm[s.model] = now;
    this.cur = s.id;
    this.lastOut = work.out;
    return { plan };
  }

  /**
   * Should this session hand off to a fresh one now (in the background, before the next prompt)?
   * Yes when its context passed the quality cap, or when a fresh session would already be
   * clearly cheaper for this kind of work. Only after real growth, so a session that starts
   * big (from reading a lot) doesn't hand off over and over. Not right after an answer the next
   * prompt likely acts on (HOLD_KINDS), unless the context is far past the cap.
   * @returns {string|null} why, or null
   */
  refreshDue(s, kind, now = Date.now()) {
    if (s.ctx - (s.startCtx ?? 0) < MIN_GROWTH) return null;
    if (HOLD_KINDS.includes(kind)) return s.ctx > this.cap * HOLD_MAX ? `context ${kTok(s.ctx)} far over ${kTok(this.cap)}${this.capNote}` : null;
    if (s.ctx > this.cap) return `context ${kTok(s.ctx)} over ${kTok(this.cap)}${this.capNote}`;
    const ctx = { kind: FLOOR[kind] ? kind : "build", follows: false, sessions: [s], now, task: s.task ?? MAIN_TASK };
    const stay = this.price(s, { ...ctx, fresh: false });
    const fresh = this.price({ model: s.model }, { ...ctx, fresh: true, replaces: s });
    return fresh < stay * (1 - GROW) ? `a fresh session is ${pct(fresh, stay)}% cheaper` : null;
  }
}

/** The least useful session to close when the pool is full: idle, longest unused. */
export function evictable(sessions) {
  return sessions.filter((s) => !s.busy).sort((a, b) => a.lastAt - b.lastAt)[0] ?? null;
}

export { effortRank, modelRank };
