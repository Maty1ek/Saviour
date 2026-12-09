import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Manager, FLOOR, evictable } from "../mcp/manager.mjs";
import { meets, turnCost, scaleWork, WORK } from "../src/costmodel.mjs";
import { run, plainOpus, manager as simManager } from "../runs/sim/simulate.mjs";

const NOW = 1_000_000_000;
const sess = (id, model, effort, ctx, extra = {}) => ({ id, label: id, model, effort, ctx, lastAt: NOW - 60_000, seen: 0, busy: false, ...extra });

test("cost model: a cold first call writes the context; warm calls read it; output at the model's price", () => {
  const w = { calls: 2, add: 1000, out: 100 };
  const warm = turnCost("opus", { ctx: 10_000 }, w);
  assert.equal(warm.write, 1000);
  assert.equal(warm.read, 2 * 10_000 + 500);
  assert.ok(Math.abs(warm.usd - (1000 * 8e-6 + 20_500 * 0.2e-6 + 100 * 20e-6)) < 1e-12);
  const cold = turnCost("opus", { ctx: 10_000, cold: true }, w);
  assert.equal(cold.write, 11_000);
  assert.equal(cold.read, 10_000 + 500);
  assert.ok(turnCost("sonnet", { ctx: 10_000 }, w).usd < warm.usd / 1.9);
  assert.deepEqual(scaleWork({ calls: 4, add: 1000, out: 1000 }, "low"), { calls: 3, add: 850, out: 600 });
});

test("floors: a session qualifies by its model (effort is set per turn)", () => {
  assert.ok(meets({ model: "opus" }, FLOOR.build));
  assert.ok(!meets({ model: "sonnet" }, FLOOR.plan));
  assert.ok(meets({ model: "opus", effort: "low" }, FLOOR.risky));
  assert.ok(meets({ model: "sonnet" }, FLOOR.build));
  assert.ok(!meets({ model: "haiku" }, FLOOR.build));
});

test("pure Opus when it's cheapest: a small job stays on the warm Opus session", () => {
  const m = new Manager();
  const opus = sess("opus-medium", "opus", "medium", 40_000);
  m.cur = opus.id; m.added = 30_000; m.addedBy = { main: 30_000 }; opus.seenBy = { main: 30_000 };
  const d = m.choose([opus], { kind: "edit", now: NOW });
  assert.equal(d.session, opus);
  assert.match(d.reason, /stayed|cheapest/);
});

test("builder Sonnet: a big ordinary build goes to a new Sonnet session when that's clearly cheaper", () => {
  const m = new Manager({ builder: "sonnet" });
  const opus = sess("opus-medium", "opus", "medium", 40_000);
  m.cur = opus.id; m.added = 30_000; m.addedBy = { main: 30_000 }; opus.seenBy = { main: 30_000 };
  const d = m.choose([opus], { kind: "build", now: NOW });
  assert.equal(d.session, null);
  assert.deepEqual(d.spec, { model: "sonnet" });
  assert.match(d.reason, /^new Sonnet: \d+% cheaper than opus-medium$/);
});

test("risky work never goes to Sonnet; a forced model wins over the floor", () => {
  const m = new Manager();
  const son = sess("sonnet-medium", "sonnet", "medium", 20_000);
  m.cur = son.id;
  assert.deepEqual(m.choose([son], { kind: "risky", now: NOW }).spec, { model: "opus" });
  assert.equal(m.choose([son], { kind: "risky", force: "sonnet", now: NOW }).session, son);
});

test("stay by default: switching needs a real saving", () => {
  const m = new Manager({ builder: "sonnet" });
  const a = sess("sonnet-medium", "sonnet", "medium", 30_000);
  const b = sess("sonnet-medium-2", "sonnet", "medium", 28_000);
  m.cur = a.id;
  const d = m.choose([a, b], { kind: "build", now: NOW });
  assert.equal(d.session, a);                       // b is a bit cheaper, not 10%
  assert.match(d.reason, /stayed: switching saves under 10%/);
});

test("a follow-up makes other sessions pay to load the last answer", () => {
  const m = new Manager();
  const opus = sess("opus-medium", "opus", "medium", 20_000);
  m.cur = opus.id; m.lastOut = 6_000;
  const plain = m.price({ model: "sonnet", effort: "medium" }, { kind: "fix", follows: false, sessions: [opus], now: NOW, fresh: true });
  const follow = m.price({ model: "sonnet", effort: "medium" }, { kind: "fix", follows: true, sessions: [opus], now: NOW, fresh: true });
  assert.ok(follow > plain);
});

test("busy sessions are skipped; an idle long-unused one is closed first when the pool is full", () => {
  const m = new Manager();
  const busy = sess("opus-high", "opus", "high", 10_000, { busy: true });
  const d = m.choose([busy], { kind: "risky", now: NOW });
  assert.match(d.reason, /busy/);
  assert.equal(evictable([busy, sess("a", "sonnet", "low", 1, { lastAt: 5 }), sess("b", "sonnet", "low", 1, { lastAt: 9 })]).id, "a");
});

test("the manager learns each kind's work (normalized to medium effort)", () => {
  const m = new Manager();
  const s = sess("sonnet-low", "sonnet", "low", 10_000);
  m.record(s, "explain", { calls: 3, add: 8_500, out: 1_200 }, 0);
  assert.ok(Math.abs(m.learned.explain.out - 2_000) < 1e-9);  // 1200 at low = 2000 at medium
  assert.equal(m.cur, "sonnet-low");
  assert.equal(s.seen, 8_500);
  m.record(s, "explain", { calls: 3, add: 8_500, out: 1_200 }, 0);
  assert.equal(m.learned.explain.n, 2);
  assert.ok(m.workFor("explain", "medium").out !== WORK.explain.out);
});

test("simulator stays calibrated: plain Opus on tixly within 5% of the measured $2.87", () => {
  const w = JSON.parse(readFileSync(new URL("../runs/sim/data/tixly-opus.json", import.meta.url), "utf8"));
  const sim = run(w, plainOpus()).usd;
  assert.ok(Math.abs(sim / w.measuredUSD - 1) < 0.05, `sim ${sim}`);
  assert.ok(run(w, simManager({})).usd < sim);       // and the manager beats it
});

// --- one session per model, handoffs, the plan, learning (PLAN-v4.5 §17) ---------------

const def = (id, model, ctx, extra = {}) => sess(id, model, "default", ctx, extra);

test("one session per model: plan and risky work share the Opus session (no second Opus)", () => {
  const m = new Manager();
  const opus = def("opus-1", "opus", 30_000, { startCtx: 10_000 });
  m.cur = opus.id;
  // Effort is per turn inside the session: risky (high) and an edit (low) both stay on it.
  const d = m.choose([opus], { kind: "risky", now: NOW });
  assert.equal(d.session, opus);
  assert.equal(d.effort, "high");
  const e = m.choose([opus], { kind: "edit", now: NOW });
  assert.equal(e.session, opus);
  assert.equal(e.effort, "low");
});

test("a new session like an open one replaces it, with the handoff priced in", () => {
  const m = new Manager({ cap: 1e9, builder: "sonnet" });
  const big = def("sonnet-1", "sonnet", 400_000, { startCtx: 10_000 });
  m.cur = big.id; m.added = 400_000; m.addedBy = { main: 400_000 }; big.seenBy = { main: 400_000 };
  const d = m.choose([big], { kind: "build", now: NOW });
  assert.equal(d.session, null);
  assert.equal(d.replaces, big);
  assert.match(d.reason, /^new Sonnet: \d+% cheaper than sonnet-1; sonnet-1 hands off to it$/);
  const withHandoff = m.price({ model: "sonnet" }, { kind: "build", sessions: [big], now: NOW, fresh: true, replaces: big });
  const without = m.price({ model: "sonnet" }, { kind: "build", sessions: [big], now: NOW, fresh: true });
  assert.ok(withHandoff > 0 && withHandoff !== without);
  // A session that started big and hasn't grown isn't replaced: a fresh one would read it all again.
  const startedBig = def("sonnet-2", "sonnet", 400_000, { startCtx: 390_000 });
  m.cur = startedBig.id;
  assert.equal(m.choose([startedBig], { kind: "build", now: NOW }).session, startedBig);
});

test("refreshDue: hands off past the cap, only after real growth", () => {
  const m = new Manager({ cap: 80_000 });
  assert.equal(m.refreshDue(def("a", "sonnet", 90_000, { startCtx: 70_000 }), "build", NOW), null);
  assert.equal(m.refreshDue(def("b", "sonnet", 90_000, { startCtx: 10_000 }), "build", NOW), "context 90k over 80k");
  assert.equal(m.refreshDue(def("c", "sonnet", 50_000, { startCtx: 10_000 }), "build", NOW), null);
});

test("the plan: every session loads the latest plan once; a short plan answer is an update", () => {
  const m = new Manager();
  const opus = def("opus-1", "opus", 20_000), son = def("sonnet-1", "sonnet", 20_000);
  assert.equal(m.planLoad(son), 0);
  assert.deepEqual(m.record(opus, "plan", { calls: 2, add: 5_000, out: 3_000 }, 0, NOW), { plan: "replace" });
  assert.equal(m.planLoad(opus), 0);                 // it wrote it
  assert.equal(m.planLoad(son), 3_000);
  assert.equal(m.planLoad(son, true), 0);            // a follow-up carries the plan itself
  m.record(son, "build", { calls: 3, add: 8_000, out: 2_000 }, 3_000, NOW);
  assert.equal(m.planLoad(son), 0);
  assert.deepEqual(m.record(opus, "plan", { calls: 1, add: 500, out: 200 }, 0, NOW), { plan: "append" });
  assert.equal(m.planLoad(son), 3_200);
  const req = { kind: "build", sessions: [son], now: NOW, fresh: false };
  const unseen = m.price(son, req);
  son.planSeq = m.plan.seq;
  assert.ok(unseen > m.price(son, req));             // loading the plan is priced in
});

test("simulator runs the real manager: one Opus session on tixly, cheaper than plain Opus", () => {
  const w = JSON.parse(readFileSync(new URL("../runs/sim/data/tixly-opus.json", import.meta.url), "utf8"));
  const r = run(w, simManager());
  assert.equal(r.sessions.filter((s) => s.model === "opus").length, 1);
  assert.ok(r.usd < run(w, plainOpus()).usd);
});

// --- effort per turn, the builder, tasks (PLAN-v4.5 §19) ---------------------------------

test("effort per kind: low for mechanical work, medium for building and plans, high for risky work", () => {
  const m = new Manager();
  assert.deepEqual(["edit", "status", "explain", "build", "fix", "tests", "review", "plan", "risky"].map((k) => m.effortFor(k)),
    ["low", "low", "low", "medium", "medium", "medium", "medium", "medium", "high"]);
  assert.equal(new Manager({ efforts: false }).effortFor("risky"), "medium");
  assert.ok(m.workFor("risky").out > m.workFor("edit").out);
});

test("builder: Opus writes the code by default (build, fix, tests, edit); Sonnet when the user picks it", () => {
  const m = new Manager();
  for (const k of ["build", "fix", "tests", "edit"]) assert.equal(m.floorFor(k).model, "opus", k);
  assert.equal(m.floorFor("explain").model, "sonnet");
  assert.equal(m.floorFor("plan").model, "opus");
  const s = new Manager({ builder: "sonnet" });
  for (const k of ["build", "fix", "tests", "edit"]) assert.equal(s.floorFor(k).model, "sonnet", k);
  assert.equal(new Manager({ builder: "haiku" }).floorFor("build").model, "opus");   // not a builder: default
  assert.equal(m.floorFor("build", "sonnet").model, "sonnet");                       // /wl-force wins
});

test("new task: a session holding a lot of another task loses to a clean one; a small one is kept", () => {
  const m = new Manager();
  const big = def("opus-1", "opus", 48_000, { startCtx: 10_000, task: "login", tasks: { login: 40_000 } });
  m.cur = big.id; m.added = 40_000; m.addedBy = { login: 40_000 }; big.seenBy = { login: 40_000 };
  const d = m.choose([big], { kind: "build", task: "stripe-fees", now: NOW });
  assert.equal(d.session, null);
  assert.equal(d.replaces, null);                  // a different task: no handoff, the old session stays for its task
  assert.match(d.reason, /^new Opus: clean context for task "stripe-fees" \(opus-1 holds 40k of other tasks\)$/);
  const small = def("opus-1", "opus", 12_000, { startCtx: 9_000, task: "login", tasks: { login: 4_000 } });
  m.cur = small.id; small.seenBy = { login: 40_000 };
  assert.equal(m.choose([small], { kind: "build", task: "stripe-fees", now: NOW }).session, small);
});

test("back to a task: its own warm session wins over the current one full of something else", () => {
  const m = new Manager();
  const login = def("opus-1", "opus", 30_000, { startCtx: 9_000, task: "login", tasks: { login: 21_000 } });
  const fees = def("opus-2", "opus", 45_000, { startCtx: 9_000, task: "fees", tasks: { fees: 36_000 } });
  m.cur = fees.id; m.added = 57_000; m.addedBy = { login: 21_000, fees: 36_000 }; login.seenBy = { login: 21_000 }; fees.seenBy = { fees: 36_000 };
  const d = m.choose([login, fees], { kind: "fix", task: "login", briefed: true, now: NOW });
  assert.equal(d.session, login);
  assert.match(d.reason, /switched to the session that knows this task/);
});

test("fresh reviewer: a review avoids the session that wrote the code", () => {
  const m = new Manager();
  const writer = def("opus-1", "opus", 20_000, { task: "main", tasks: { main: 12_000 } });
  m.cur = writer.id;
  const d = m.choose([writer], { kind: "review", avoid: ["opus-1"], briefed: true, now: NOW });
  assert.equal(d.session, null);
  assert.match(d.reason, /fresh reviewer, not the session that wrote the code/);
  const other = def("opus-2", "opus", 15_000, { task: "main", tasks: { main: 5_000 } });
  const e = m.choose([writer, other], { kind: "review", avoid: ["opus-1"], now: NOW });
  assert.equal(e.session, other);
  assert.match(e.reason, /not the session that wrote the code/);
});

test("the plan belongs to its task: a session on another task doesn't load it", () => {
  const m = new Manager();
  const a = def("opus-1", "opus", 20_000), b = def("opus-2", "opus", 20_000);
  m.record(a, "plan", { calls: 2, add: 5_000, out: 3_000 }, 0, NOW, { task: "login" });
  assert.equal(m.planLoad(b, false, "login"), 3_000);
  assert.equal(m.planLoad(b, false, "fees"), 0);
  m.record(b, "plan", { calls: 2, add: 5_000, out: 2_000 }, 0, NOW, { task: "fees" });
  assert.equal(m.planLoad(a, false, "fees"), 2_000);
  assert.equal(m.planLoad(a, false, "login"), 0);
  assert.deepEqual(b.tasks, { fees: 5_000 });
});

test("refreshDue: no handoff right after a review (the next prompt acts on it), unless far past the cap", () => {
  const m = new Manager({ cap: 80_000 });
  const s = (ctx) => sess("o", "opus", "medium", ctx, { startCtx: 30_000, task: "main" });
  assert.equal(m.refreshDue(s(85_309), "review", NOW), null);            // bench4-lite #10
  assert.equal(m.refreshDue(s(85_309), "plan", NOW), null);
  assert.equal(m.refreshDue(s(85_309), "build", NOW), "context 85k over 80k");
  assert.equal(m.refreshDue(s(105_000), "review", NOW), "context 105k far over 80k");
});

test("after a held review, the follow-up stays with the reviewer instead of a fresh session", () => {
  const m = new Manager({ cap: 80_000 });
  const rev = sess("opus-2", "opus", "medium", 85_309, { startCtx: 30_000, task: "main", tasks: { main: 55_000 } });
  m.cur = "opus-2"; m.lastOut = 3_000;
  const d = m.choose([rev], { kind: "risky", follows: true, now: NOW, task: "main" });
  assert.equal(d.session?.id, "opus-2", d.reason);
  assert.equal(d.replaces, null);
});

// --- the user's settings (dashboard → mcp/settings.mjs) -----------------------------------

import { resolve as resolveSettings } from "../mcp/settings.mjs";

test("settings in the manager: effort table, a kind's model set by hand, models turned off, handoff size", () => {
  const m = new Manager();
  m.configure(resolveSettings({ quality: 100, kinds: { explain: { model: "opus" }, status: { effort: "low" } }, models: { sonnet: false }, handoff: 60_000 }));
  assert.equal(m.effortFor("build"), "high");                  // Max quality
  assert.equal(m.effortFor("status"), "low");                  // set by hand
  assert.equal(m.floorFor("explain").model, "opus");           // set by hand
  assert.equal(m.floorFor("research").model, "opus");          // Sonnet turned off: next model up
  assert.equal(m.floorFor("question").model, "haiku");
  assert.equal(m.floorFor("build", "sonnet").model, "sonnet"); // /wl-force beats everything
  assert.equal(m.cap, 60_000);
  // A Sonnet session that's open isn't used once Sonnet is off, even where it would meet the floor.
  const d = m.choose([sess("s", "sonnet", "medium", 20_000)], { kind: "question", now: NOW });
  assert.equal(d.session, null);
  assert.equal(d.spec.model, "haiku");
  // Forced to Sonnet: allowed anyway.
  assert.equal(m.choose([sess("s", "sonnet", "medium", 20_000)], { kind: "build", force: "sonnet", now: NOW }).session?.id, "s");
});

test("settings in the manager: the slider's builder, and a builder override (benchmarks) beats it", () => {
  const m = new Manager();
  m.configure(resolveSettings({ quality: 0 }));
  assert.equal(m.floorFor("build").model, "sonnet");
  assert.equal(m.effortFor("plan"), "low");
  m.configure(resolveSettings({ quality: 0 }), { builder: "opus" });
  assert.equal(m.floorFor("build").model, "opus");
  m.configure(resolveSettings({}));
  assert.equal(m.floorFor("build").model, "opus");
  assert.equal(m.effortFor("plan"), "medium");
});
