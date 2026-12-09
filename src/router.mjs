// The router (v4, no-switch): classifier -> route -> main session / Opus
// helper / Haiku side call, plus the bookkeeping behind the report: which model
// ran, what it cost, and what the same work would have cost on one model.

import { appendFileSync } from "node:fs";
import { classify as defaultClassify } from "./classifier.mjs";
import { AGENTS, delegatePrompt, MAIN, route, withSideNotes } from "./policy.mjs";
import { aliasOf, callCost, MODELS, promptTokensOf, rates, TIERS } from "./prices.mjs";
import { sideAnswer as defaultSide } from "./side.mjs";
import { Worker } from "./worker.mjs";

/**
 * What these API calls would have cost on one model that stayed warm the
 * whole session. Per call: the part of the prompt already seen is a cache
 * read, the rest a write.
 */
export function counterfactual(calls, prevCtx, alias = "opus") {
  let usd = 0;
  for (const c of calls) {
    const u = c.usage;
    const ctx = promptTokensOf(u);
    const r = rates(alias, ctx);
    if (prevCtx == null) {
      usd += callCost(alias, u);
    } else {
      const write = Math.max(0, ctx - prevCtx);
      usd += (ctx - write) * r.read + write * r.write1h;
      usd += (u.output_tokens || 0) * r.out;
    }
    prevCtx = ctx;
  }
  return { usd, prevCtx };
}

/**
 * The same turn on one model, without our routing.
 * - main turn: the main calls repriced.
 * - delegated turn: that model does the helper's work itself, on top of the
 *   whole conversation (each helper call reads the main context too), then
 *   writes the final reply. Sonnet's brief-writing call has no counterpart.
 * - side turn: a small turn in the main session (reads the context, writes
 *   the question, writes the answer).
 */
export function turnOnOneModel({ routeName, mainCalls, subCalls, side, prevCtx }, alias) {
  if (routeName === "side") {
    const r = rates(alias, prevCtx ?? 0);
    const q = Math.ceil((side.promptChars || 0) / 4) + 50;
    const usd = (prevCtx ?? 0) * r.read + q * r.write1h + (side.outTokens || 0) * r.out;
    // Before the first main turn the one-model session doesn't exist yet; its
    // system prompt write is charged on that first turn.
    return { usd, prevCtx: prevCtx == null ? null : prevCtx + q + (side.outTokens || 0) };
  }
  if (routeName === "delegate" && subCalls.length) {
    let usd0 = 0;
    if (prevCtx == null && mainCalls[0]) {
      // First turn: that model writes the system prompt + request into its cache.
      usd0 = callCost(alias, { ...mainCalls[0].usage, output_tokens: 0 });
    }
    const before = prevCtx ?? promptTokensOf(mainCalls[0]?.usage ?? {});
    const extra = Math.max(0, before - promptTokensOf(subCalls[0].usage));
    const shifted = subCalls.map(c => {
      const u = c.usage;
      return { usage: { ...u, cache_read_input_tokens: (u.cache_read_input_tokens || 0) + extra } };
    });
    const a = counterfactual(shifted, before, alias);
    const b = counterfactual(mainCalls.slice(1), a.prevCtx, alias);
    return { usd: usd0 + a.usd + b.usd, prevCtx: promptTokensOf(mainCalls.at(-1)?.usage ?? {}) || b.prevCtx };
  }
  return counterfactual(mainCalls, prevCtx, alias);
}

const sumCost = (calls, fallback) => calls.reduce((s, c) => s + callCost(aliasOf(c.model) ?? fallback, c.usage), 0);

export class Router {
  /**
   * @param {object} o
   * @param {string} [o.cwd]
   * @param {string} [o.floor]   minimum tier for the session
   * @param {string} [o.pin]     run the whole session on one model, no routing (baseline runs)
   * @param {Function} [o.classify]
   * @param {Function} [o.side]
   * @param {object} [o.worker]  inject a worker (tests)
   */
  constructor({ cwd = process.cwd(), floor = null, pin = null, classify = defaultClassify, side = defaultSide, worker, log = null } = {}) {
    this.log = log;
    this.floor = floor;
    this.pin = pin;
    this.classify = classify;
    this.side = side;
    this.mainModel = pin ?? MAIN;
    this.worker = worker ?? new Worker({ cwd, model: this.mainModel, agents: pin ? null : AGENTS });
    this.history = [];            // [{prompt, kind, tier, model, reply}]
    this.sideNotes = [];          // side Q&A not yet passed to the main session
    this.lastPrompt = null;
    this.lastTier = null;
    this.ctx = 0;                 // main session context after the last turn
    this.cf = { opus: null, sonnet: null }; // main context in the one-model worlds
    this.stats = {
      turns: 0, byRoute: { main: 0, delegate: 0, side: 0 },
      mainUSD: 0, helperUSD: 0, sideUSD: 0, backgroundUSD: 0, classifierUSD: 0, classifierCalls: 0,
      opusUSD: 0, sonnetUSD: 0, tokensIn: 0, tokensOut: 0,
      mismatches: 0, missedDelegations: 0, limitsStart: null, limitsNow: null,
    };
  }

  start() { this.worker.start(); }
  interrupt() { this.worker.interrupt(); }
  close() { return this.worker.close(); }

  /**
   * Run one prompt end to end.
   * @param {string} prompt
   * @param {object} [o]
   * @param {string} [o.force]  force a tier for this prompt (haiku=side, sonnet=main, opus=helper)
   * @param {(d:object)=>void} [o.onDecision]
   * @param {(s:string)=>void} [o.onText]
   * @param {(name:string,input:object)=>void} [o.onTool]
   * @param {(name:string,input:object,model:string)=>void} [o.onSubTool]
   */
  async turn(prompt, o = {}) {
    this.lastPrompt = prompt;
    const force = o.force ?? null;

    let cls, decision;
    if (this.pin) {
      cls = { kind: "task", tier: this.pin, need: this.pin, aboutCurrentWork: false, why: "session pinned", costUSD: 0, ms: 0, source: "pinned" };
      decision = { route: "main", tier: this.pin, model: this.mainModel, why: `session pinned to ${MODELS[this.mainModel].name}` };
    } else {
      cls = force
        ? { kind: "task", tier: force, need: force, aboutCurrentWork: false, why: "forced by you", costUSD: 0, ms: 0, source: "forced" }
        : await this.classify({ prompt, history: this.history, current: MAIN });
      if (!force) { this.stats.classifierUSD += cls.costUSD; this.stats.classifierCalls++; }
      decision = route({ need: cls.need, kind: cls.kind, aboutCurrentWork: cls.aboutCurrentWork, force, floor: this.floor });
    }
    this.lastTier = decision.tier;
    o.onDecision?.({ cls, decision });

    const t = decision.route === "side"
      ? await this.runSide(prompt, o)
      : await this.runMain(prompt, decision, cls, o);
    t.cls = cls; t.decision = decision;

    // --- one-model counterfactuals ---
    const cfIn = { routeName: decision.route, mainCalls: t.mainCalls, subCalls: t.helperCalls, side: t.side };
    const cfO = turnOnOneModel({ ...cfIn, prevCtx: this.cf.opus }, "opus");
    const cfS = turnOnOneModel({ ...cfIn, prevCtx: this.cf.sonnet }, "sonnet");
    this.cf.opus = cfO.prevCtx; this.cf.sonnet = cfS.prevCtx;
    t.allOpusUSD = cfO.usd + t.otherSubUSD + t.backgroundUSD;
    t.allSonnetUSD = cfS.usd + t.otherSubUSD + t.backgroundUSD;
    t.totalUSD = t.costUSD + (cls.costUSD || 0);
    t.saved = t.allOpusUSD > 0 ? 1 - t.totalUSD / t.allOpusUSD : 0;

    // --- stats ---
    const s = this.stats;
    s.turns++;
    s.byRoute[decision.route]++;
    s.mainUSD += t.mainUSD; s.helperUSD += t.helperUSD; s.sideUSD += t.sideUSD;
    s.backgroundUSD += t.backgroundUSD + t.otherSubUSD;
    s.opusUSD += t.allOpusUSD; s.sonnetUSD += t.allSonnetUSD;
    s.tokensIn += t.tokensIn; s.tokensOut += t.tokensOut;
    if (t.mismatch) s.mismatches++;
    if (t.missedDelegation) s.missedDelegations++;
    if (t.limits) { s.limitsStart ??= t.limits; s.limitsNow = t.limits; }

    this.history.push({ prompt, kind: cls.kind, tier: decision.tier, model: t.ranLabel, reply: t.text });
    if (this.history.length > 10) this.history.shift();

    if (this.log) {
      appendFileSync(this.log, JSON.stringify({
        at: new Date().toISOString(), prompt: prompt.slice(0, 200),
        cls: { kind: cls.kind, tier: cls.tier, need: cls.need, about: cls.aboutCurrentWork, why: cls.why, usd: cls.costUSD, ms: cls.ms, source: cls.source },
        decision, ran: t.ran, missedDelegation: t.missedDelegation, mismatch: t.mismatch,
        main: t.mainCalls.map(callRow), helper: t.helperCalls.map(callRow), brief: t.brief ?? null,
        usd: { total: t.totalUSD, main: t.mainUSD, helper: t.helperUSD, side: t.sideUSD, background: t.backgroundUSD + t.otherSubUSD },
        allOpusUSD: t.allOpusUSD, allSonnetUSD: t.allSonnetUSD, ctx: this.ctx, limits: t.limits,
      }) + "\n");
    }
    return t;
  }

  async runSide(prompt, o) {
    const r = await this.side({ prompt, history: this.history });
    o.onText?.(r.text.endsWith("\n") ? r.text : r.text + "\n");
    this.sideNotes.push({ q: prompt, a: r.text });
    if (this.sideNotes.length > 3) this.sideNotes.shift();
    const alias = aliasOf(r.model);
    return {
      text: r.text, isError: r.isError, ran: [r.model].filter(Boolean), ranLabel: alias ?? "haiku",
      mismatch: alias !== "haiku", missedDelegation: false,
      mainCalls: [], helperCalls: [], tools: [], denials: [], numCalls: 1, durationMs: r.ms,
      side: { promptChars: prompt.length, outTokens: r.outTokens },
      costUSD: r.costUSD, mainUSD: 0, helperUSD: 0, sideUSD: r.costUSD, backgroundUSD: 0, otherSubUSD: 0,
      tokensIn: r.tokens, tokensOut: r.outTokens, limits: windows(this.worker.rateLimit), ctx: this.ctx,
    };
  }

  async runMain(prompt, decision, cls, o) {
    let text = withSideNotes(prompt, this.sideNotes);
    this.sideNotes = [];
    if (decision.route === "delegate") text = delegatePrompt(text, cls.why, { planning: cls.planning });

    let brief = null;
    const res = await this.worker.ask(text, {
      onText: o.onText, onSubTool: o.onSubTool,
      onTool: (name, input) => {
        if (name === "Task" || name === "Agent") brief ??= { agent: input?.subagent_type, description: input?.description, prompt: input?.prompt };
        o.onTool?.(name, input);
      },
    });

    const mainAlias = aliasOf(res.answeredBy.at(-1)) ?? this.mainModel;
    const helperOn = decision.route === "delegate" && this.mainModel !== "opus";
    const helperCalls = helperOn ? res.subCalls.filter(c => aliasOf(c.model) === "opus") : [];
    // Costs come from the CLI's per-model totals (exact). Subagent events don't
    // carry final output counts, so the per-call numbers undercount them.
    const costOf = alias => Object.entries(res.usageByModel)
      .filter(([id]) => aliasOf(id) === alias).reduce((s, [, u]) => s + (u.costUSD || 0), 0);
    const mainUSD = costOf(this.mainModel) || sumCost(res.mainCalls, this.mainModel);
    const helperUSD = helperCalls.length ? costOf("opus") : 0;
    const otherSubUSD = 0;
    const backgroundUSD = Math.max(0, res.costUSD - mainUSD - helperUSD);
    if (helperCalls.length) {
      // Give the helper's missing output tokens to its last call, for the estimates.
      const outTotal = Object.entries(res.usageByModel).filter(([id]) => aliasOf(id) === "opus").reduce((s, [, u]) => s + (u.outputTokens || 0), 0);
      const seen = helperCalls.reduce((s, c) => s + (c.usage.output_tokens || 0), 0);
      const last = helperCalls.at(-1);
      if (outTotal > seen) helperCalls[helperCalls.length - 1] = { ...last, usage: { ...last.usage, output_tokens: (last.usage.output_tokens || 0) + outTotal - seen } };
    }

    const last = res.mainCalls.at(-1);
    if (last) this.ctx = promptTokensOf(last.usage) + (last.usage.output_tokens || 0);

    let tokensIn = 0, tokensOut = 0;
    for (const u of Object.values(res.usageByModel)) {
      tokensIn += (u.inputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
      tokensOut += u.outputTokens || 0;
    }

    const expected = MODELS[this.mainModel].id;
    const ran = [...new Set([...res.answeredBy, ...helperCalls.map(c => c.model)])];
    return {
      text: res.text, isError: res.isError, subtype: res.subtype, ran,
      ranLabel: helperCalls.length ? "opus" : mainAlias,
      mismatch: res.answeredBy.some(m => !m.startsWith(expected)),
      missedDelegation: decision.route === "delegate" && helperCalls.length === 0,
      brief, mainCalls: res.mainCalls, helperCalls, tools: res.tools, denials: res.denials,
      numCalls: res.numCalls, durationMs: res.durationMs,
      costUSD: res.costUSD, mainUSD, helperUSD, sideUSD: 0, backgroundUSD, otherSubUSD,
      tokensIn, tokensOut, limits: windows(res.rateLimit), ctx: this.ctx,
    };
  }

  /** One tier up from the last prompt, for /retry. */
  strongerThanLast() {
    const i = TIERS.indexOf(this.lastTier ?? "haiku");
    return TIERS[Math.min(i + 1, TIERS.length - 1)];
  }

  summary() {
    const s = this.stats;
    const total = s.mainUSD + s.helperUSD + s.sideUSD + s.backgroundUSD + s.classifierUSD;
    return { ...s, totalUSD: total, pin: this.pin,
      saved: s.opusUSD > 0 ? 1 - total / s.opusUSD : 0,
      vsSonnet: s.sonnetUSD > 0 ? 1 - total / s.sonnetUSD : 0,
      servedByAnthropic: this.worker.init?.served_by_anthropic };
  }
}

const callRow = c => ({ model: c.model, in: c.usage.input_tokens, cr: c.usage.cache_read_input_tokens, cw: c.usage.cache_creation_input_tokens, out: c.usage.output_tokens });

export function windows(info) {
  const w = info?.unifiedWindows;
  if (!w) return null;
  return { fiveHour: w.five_hour?.utilization ?? null, week: w.seven_day?.utilization ?? null, fiveHourResetsAt: w.five_hour?.resetsAt ?? null };
}
