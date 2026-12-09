#!/usr/bin/env node
// Replay recorded runs under different routing policies and compare what they'd cost.
// Free: no model calls. Work per turn comes from a measured plain-Opus run
// (runs/sim/data/*.json); the cost model is src/costmodel.mjs.
//
//   node runs/sim/simulate.mjs            all workloads, all policies
//   node runs/sim/simulate.mjs --turns    per-turn decisions of the manager (the real mcp/manager.mjs)

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_TTL_MS, HANDOFF_TOK, HANDOFF_WORK, PLAIN_SYS, SESSION_SYS, loadFor, scaleWork, turnCost } from "../../src/costmodel.mjs";
import { FLOOR as MANAGER_FLOOR, Manager, PLAN_MAX_TOK, PLAN_REPLACE_TOK, specLabel } from "../../mcp/manager.mjs";

const DATA = join(dirname(fileURLToPath(import.meta.url)), "data");
const ROUTER_TURN = 0.0012; // the Haiku router's own cost per prompt (measured: $0.018 for bench2's 15 prompts)

// Minimum model per kind: the manager's own table. General questions: the router answers.
export const FLOOR = { ...MANAGER_FLOOR, question: null };

const workOf = (t) => ({ calls: t.calls, add: t.add, out: t.out });
const keyOf = (s) => `${s.model}·${s.effort}`;

/**
 * Run one workload through a policy. This is the "truth": the cost model applied to the
 * work each turn really did (from a measured run), whatever the policy predicted.
 *
 * policy.pick(turn, ctx) → {session} (an open one, or a new spec), optionally {replaces}
 * (an open session that hands off to the new one), or {router:true}.
 * policy.after(session, turn, work, load, clock) → a reason to hand off now, or null.
 * policy.plan: sessions get the latest plan once (the manager does this).
 * Time: 2 min per turn.
 */
export function run(workload, policy, { effort = false } = {}) {
  const sessions = [];   // every session opened; .closed after a handoff
  const pending = {};    // model·effort -> the session whose handoff the next new one like it gets
  let added = 0;         // tokens added by all sessions so far (drives sync notes / re-reads)
  let usd = 0;
  const log = [];
  let clock = 0;
  let cur = null;
  let lastOut = 0;
  let plan = { seq: 0, tok: 0 };
  let lastWasPlan = false;
  const handoff = (s, why) => {
    const c = turnCost(s.model, { ctx: s.ctx, cold: clock - s.lastAt > CACHE_TTL_MS }, HANDOFF_WORK);
    usd += c.usd;
    s.closed = true;
    pending[keyOf(s)] = s;
    log.push({ kind: "handoff", to: `#${s.id} → fresh (${why})`, usd: c.usd });
  };
  for (const t of workload.turns) {
    clock += 2 * 60_000;
    const open = sessions.filter((s) => !s.closed);
    const choice = policy.pick(t, { sessions: open, added, cur, clock, effort, lastOut });
    if (choice.router) { usd += ROUTER_TURN; log.push({ kind: t.kind, to: "router", usd: ROUTER_TURN }); continue; }
    if (choice.replaces) handoff(choice.replaces, "replaced");
    const s = choice.session;
    const fresh = !sessions.includes(s);
    let from = null;
    if (fresh) {
      s.id = sessions.length + 1; s.ctx = s.sys; s.lastAt = clock; s.seen = 0; sessions.push(s);
      from = pending[keyOf(s)] ?? null;
      delete pending[keyOf(s)];
    }
    const sysWarm = fresh && (policy.warmSys || sessions.some((o) => o !== s && o.model === s.model && clock - o.lastAt <= CACHE_TTL_MS));
    const cold = (fresh && !sysWarm) || (!fresh && clock - s.lastAt > CACHE_TTL_MS);
    const carry = t.follows && s !== cur ? lastOut : 0;
    const planTok = policy.plan && plan.seq && s.planSeq !== plan.seq && !(carry && lastWasPlan) ? plan.tok : 0;
    const othersAdded = added - (from ? from.seen : s.seen);
    const load = policy.shared ? 0 : loadFor(s, { othersAdded, fresh: fresh && added > 0, handoff: carry + (from ? HANDOFF_TOK : 0), plan: planTok });
    // Effort per turn (the manager picks it); the recorded work is at medium.
    const work = effort && choice.effort ? scaleWork(workOf(t), choice.effort) : workOf(t);
    const c = turnCost(s.model, { ctx: s.ctx, cold, load }, work);
    const total = c.usd + (policy.routerCost ?? ROUTER_TURN);
    usd += total;
    s.ctx = c.ctxAfter; s.lastAt = clock;
    added += load + work.add; s.seen = added;
    if (policy.plan) {
      if (t.kind === "plan") {
        const append = plan.seq && work.out < PLAN_REPLACE_TOK;
        plan = { seq: plan.seq + 1, tok: Math.min(PLAN_MAX_TOK, (append ? plan.tok : 0) + work.out) };
      }
      s.planSeq = plan.seq;
      lastWasPlan = t.kind === "plan";
    }
    cur = s; lastOut = work.out;
    log.push({ kind: t.kind, to: `#${s.id} ${specLabel({ model: s.model, effort: choice.effort ?? s.effort })}${fresh ? (from ? " (new, from handoff)" : " (new)") : ""}`, usd: total, ctx: s.ctx, reason: choice.reason });
    const why = policy.after?.(s, t, { ...work, add: load + work.add }, load, clock, choice);
    if (why) handoff(s, why);
  }
  return { usd, log, sessions };
}

const newSession = (model, effort, sys = SESSION_SYS) => ({ model, effort, sys });

// --- policies ------------------------------------------------------------------------

/** Plain Claude Code on Opus: one session, its big system prompt, every prompt (the baseline). */
export const plainOpus = () => {
  let s = null;
  return { name: "plain Claude Code, Opus", routerCost: 0, shared: true, warmSys: true,
    pick: () => ({ session: (s ??= newSession("opus", "medium", PLAIN_SYS)) }) };
};

/** One slim Opus session inside saviour; the router answers general questions. */
export const slimOpus = () => {
  let s = null;
  return { name: "saviour, one Opus session", shared: true,
    pick: (t) => (FLOOR[t.kind] ? { session: (s ??= newSession("opus", "medium")) } : { router: true }) };
};

/** v4.5 as built before the manager: three fixed sessions, picked by kind. */
export const fixed3 = () => {
  const S = { planner: newSession("opus", "medium"), builder_sonnet: newSession("sonnet", "medium"), builder_opus: newSession("opus", "medium") };
  const byKind = { plan: "planner", review: "planner", risky: "builder_opus" };
  return { name: "v4.5: 3 fixed sessions",
    pick: (t) => (FLOOR[t.kind] ? { session: S[byKind[t.kind] ?? "builder_sonnet"] } : { router: true }) };
};

/**
 * The manager: the real class from mcp/manager.mjs, so the sim tests what ships. It starts
 * with no learned work (the defaults) and learns as the run goes, like a new install.
 */
export const manager = ({ efforts = true, builder = "opus", name } = {}) => {
  const m = new Manager({ efforts, builder });
  return {
    name: name ?? `manager, builder ${builder}${efforts ? ", effort per turn (effect assumed)" : ", all medium"}`,
    plan: true,
    pick: (t, { sessions, clock }) => {
      if (!FLOOR[t.kind]) return { router: true };
      const d = m.choose(sessions, { kind: t.kind, follows: !!t.follows, now: clock });
      const r = d.session ? { session: d.session, reason: d.reason }
        : { session: newSession(d.spec.model, d.effort), replaces: d.replaces, reason: d.reason };
      return { ...r, effort: d.effort };
    },
    after: (s, t, work, load, clock, choice) => { m.record(s, t.kind, work, load, clock, { effort: choice?.effort }); return m.refreshDue(s, t.kind, clock); },
  };
};

// --- main ----------------------------------------------------------------------------

const money = (n) => `$${n.toFixed(2)}`;

if (process.argv[1]?.endsWith("simulate.mjs")) {
  const showTurns = process.argv.includes("--turns");
  const workloads = readdirSync(DATA).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(DATA, f), "utf8")));
  const policies = [
    [plainOpus, {}], [slimOpus, {}], [fixed3, {}],
    [() => manager({ efforts: false }), {}],
    [() => manager({ efforts: false, builder: "sonnet" }), {}],
    [() => manager(), { effort: true }],
    [() => manager({ builder: "sonnet" }), { effort: true }],
  ];
  for (const w of workloads) {
    const base = run(w, plainOpus()).usd;
    console.log(`\n${w.name}${w.measuredUSD ? ` (measured plain Opus: ${money(w.measuredUSD)})` : ""}`);
    for (const [make, opts] of policies) {
      const p = make();
      const r = run(w, p, opts);
      const pct = Math.round((r.usd / base - 1) * 100);
      console.log(`  ${p.name.padEnd(52)} ${money(r.usd).padStart(6)}  ${pct === 0 ? "" : (pct > 0 ? "+" : "") + pct + "%"}  ${r.sessions.length} session${r.sessions.length === 1 ? "" : "s"}`);
      if (showTurns && p.name === "manager, builder opus, effort per turn (effect assumed)") for (const l of r.log) console.log(`      ${l.kind.padEnd(8)} → ${l.to.padEnd(30)} ${money(l.usd)}${l.reason ? `  ${l.reason}` : ""}`);
    }
  }
}
