import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { aliasOf, callCost, rates } from "../src/prices.mjs";
import { AGENTS, delegatePrompt, HELPER, route, withSideNotes } from "../src/policy.mjs";
import { applyPools, buildInput } from "../src/classifier.mjs";
import { counterfactual, Router, turnOnOneModel } from "../src/router.mjs";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// ---------- prices ----------

test("prices match the CLI's own costUSD (from a real probe run)", () => {
  // Sonnet turn: 33470 cache-write tokens (1h), 2 in, 6 out -> CLI said $0.133944
  close(callCost("sonnet", {
    input_tokens: 2, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 33470,
    cache_creation: { ephemeral_1h_input_tokens: 33470, ephemeral_5m_input_tokens: 0 },
  }), 0.133944);
});

test("haiku long-context pricing kicks in over 100k", () => {
  assert.equal(rates("haiku", 50_000).in, 0.10 / 1e6);
  assert.equal(rates("haiku", 150_000).in, 0.50 / 1e6);
});

test("aliasOf", () => {
  assert.equal(aliasOf("claude-opus-5-5"), "opus");
  assert.equal(aliasOf("sonnet"), "sonnet");
  assert.equal(aliasOf("gpt-x"), null);
});

// ---------- classifier helpers ----------

test("pools: tasks are sonnet|opus, questions can be any tier (foundation questions reach Opus)", () => {
  assert.equal(applyPools({ kind: "task", tier: "haiku" }), "sonnet");
  assert.equal(applyPools({ kind: "task", tier: "opus" }), "opus");
  assert.equal(applyPools({ kind: "question", tier: "opus" }), "opus");
  assert.equal(applyPools({ kind: "question", tier: "weird" }), "sonnet");
  assert.equal(applyPools({ kind: "question", tier: "haiku" }), "haiku");
});

test("classifier input includes recent turns and the current model", () => {
  const s = buildInput({ prompt: "ok do it", current: "opus", history: [{ prompt: "plan a fix", model: "opus", kind: "task", reply: "Here is the plan" }] });
  assert.match(s, /Current model: opus/);
  assert.match(s, /\[user\] plan a fix/);
  assert.match(s, /NEW PROMPT:\nok do it/);
});

// ---------- counterfactual ----------

const u = (cr, cw, out = 100) => ({ input_tokens: 0, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, output_tokens: out });

test("all-Opus counterfactual doesn't charge Opus for our switching overhead", () => {
  // Call 1: 30k written. Call 2 (after a switch) re-wrote 40k on a cold model.
  // On all-Opus, call 2 would have read 30k and written only 10k.
  const { usd } = counterfactual([{ usage: u(0, 30_000) }, { usage: u(0, 40_000) }], null, "opus");
  const r = rates("opus", 0);
  close(usd, 30_000 * r.write1h + 100 * r.out + 30_000 * r.read + 10_000 * r.write1h + 100 * r.out);
});

test("one-model estimate of a delegated turn: helper calls also read the main context", () => {
  // Main context 60k before the turn. Helper starts at 20k (its system + brief), grows to 25k.
  const main = [{ usage: u(60_000, 500, 300) }, { usage: u(66_000, 400, 200) }];
  const sub = [{ usage: u(0, 20_000, 400) }, { usage: u(20_000, 5_000, 400) }];
  const { usd } = turnOnOneModel({ routeName: "delegate", mainCalls: main, subCalls: sub, prevCtx: 60_000 }, "opus");
  const r = rates("opus", 0);
  // Opus doing it in place: call 1 reads 60k, call 2 reads 60k + writes 5k, final reply reads 66k + writes 0.4k.
  const expect = 60_000 * r.read + 400 * r.out + 60_000 * r.read + 5_000 * r.write1h + 400 * r.out
    + 65_000 * r.read + 1_400 * r.write1h + 200 * r.out;
  close(usd, expect);
});

// ---------- policy (v4 routes) ----------

test("route: opus work goes to the helper, main stays Sonnet", () => {
  const d = route({ need: "opus", kind: "task" });
  assert.equal(d.route, "delegate"); assert.equal(d.model, "opus");
});

test("route: general Haiku question goes to the side call", () => {
  assert.equal(route({ need: "haiku", kind: "question" }).route, "side");
});

test("route: Haiku-level question about the current work stays in the main session", () => {
  const d = route({ need: "haiku", kind: "question", aboutCurrentWork: true });
  assert.equal(d.route, "main"); assert.equal(d.model, "sonnet");
});

test("route: normal work and Sonnet questions stay in the main session", () => {
  assert.equal(route({ need: "sonnet", kind: "task" }).route, "main");
  assert.equal(route({ need: "sonnet", kind: "question" }).route, "main");
});

test("route: floor lifts the tier, force wins over the floor", () => {
  assert.equal(route({ need: "haiku", kind: "question", floor: "sonnet" }).route, "main");
  assert.equal(route({ need: "sonnet", kind: "task", floor: "opus" }).route, "delegate");
  assert.equal(route({ need: "opus", kind: "task", force: "haiku", floor: "opus" }).route, "side");
});

test("delegation prompt names the helper and keeps the user's request first", () => {
  const p = delegatePrompt("fix the race in checkout", "concurrency bug");
  assert.ok(p.startsWith("fix the race in checkout"));
  assert.match(p, new RegExp(`subagent_type "${HELPER}"`));
  assert.match(p, /concurrency bug/);
  assert.equal(AGENTS[HELPER].model, "opus");
  assert.doesNotMatch(p, /PLAN\.md/);
});

test("planning delegation asks for a plan file and a faithful, unhedged relay", () => {
  const p = delegatePrompt("plan the architecture for the new app", "foundation decision", { planning: true });
  assert.ok(p.startsWith("plan the architecture"));
  assert.match(p, new RegExp(`subagent_type "${HELPER}"`));
  assert.match(p, /PLAN\.md/);
  assert.match(p, /faithfully/);
});

test("side notes are prepended once, then cleared by the router", () => {
  assert.equal(withSideNotes("hi", []), "hi");
  const p = withSideNotes("now do it", [{ q: "what is a mutex?", a: "A lock." }]);
  assert.match(p, /Q: what is a mutex\?\nA \(Haiku\): A lock\./);
  assert.ok(p.endsWith("now do it"));
});

// ---------- router (fake worker + classifier + side) ----------

const ID = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };

class FakeWorker extends EventEmitter {
  constructor() { super(); this.model = "sonnet"; this.sets = []; this.prompts = []; this.init = { served_by_anthropic: true }; this.delegate = true; this.rateLimit = null; }
  start() {}
  async close() {}
  async setModel(a) { this.sets.push(a); this.model = a; return ID[a]; }
  async ask(prompt, h = {}) {
    this.prompts.push(prompt);
    const main = ID[this.model];
    const mainCalls = [{ model: main, usage: u(10_000, 2_000, 50) }];
    const subCalls = [];
    const wantsHelper = prompt.includes(`subagent_type "${HELPER}"`);
    if (wantsHelper && this.delegate) {
      h.onTool?.("Task", { subagent_type: HELPER, description: "fix it", prompt: "brief text" });
      h.onSubTool?.("Read", { file_path: "a.js" }, ID.opus);
      subCalls.push({ model: ID.opus, usage: u(0, 8_000, 300), sub: true });
      mainCalls.push({ model: main, usage: u(12_000, 500, 100) });
    }
    const usageByModel = {};
    for (const c of [...mainCalls, ...subCalls]) {
      const m = (usageByModel[c.model] ??= { inputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, costUSD: 0 });
      m.cacheReadInputTokens += c.usage.cache_read_input_tokens; m.cacheCreationInputTokens += c.usage.cache_creation_input_tokens;
      m.outputTokens += c.usage.output_tokens; m.costUSD += callCost(aliasOf(c.model), c.usage);
    }
    const costUSD = Object.values(usageByModel).reduce((s, x) => s + x.costUSD, 0);
    this.rateLimit = { unifiedWindows: { five_hour: { utilization: 0.1 }, seven_day: { utilization: 0.02 } } };
    return { text: "done", isError: false, mainCalls, subCalls, answeredBy: [main], usageByModel, costUSD,
      numCalls: mainCalls.length, durationMs: 10, denials: [], tools: [], rateLimit: this.rateLimit };
  }
}

const fakeClassify = (map) => async ({ prompt }) => ({ aboutCurrentWork: false, why: "x", costUSD: 0.0005, ms: 1, source: "haiku", ...map[prompt] });
const fakeSide = async ({ prompt }) => ({ text: `answer to ${prompt}`, isError: false, costUSD: 0.0004, ms: 5, model: ID.haiku, tokens: 300, outTokens: 40 });

test("router: never switches the main session's model", async () => {
  const w = new FakeWorker();
  const r = new Router({ worker: w, side: fakeSide, classify: fakeClassify({
    a: { kind: "task", tier: "opus", need: "opus" },
    b: { kind: "task", tier: "sonnet", need: "sonnet" },
    c: { kind: "question", tier: "haiku", need: "haiku" },
  }) });
  for (const p of ["a", "b", "c", "a"]) await r.turn(p);
  assert.deepEqual(w.sets, []);
  assert.equal(w.model, "sonnet");
});

test("router: hard task is delegated to the Opus helper and accounted separately", async () => {
  const w = new FakeWorker();
  const r = new Router({ worker: w, side: fakeSide, classify: fakeClassify({ a: { kind: "task", tier: "opus", need: "opus", why: "race condition" } }) });
  const sub = [];
  const t = await r.turn("a", { onSubTool: (n) => sub.push(n) });
  assert.equal(t.decision.route, "delegate");
  assert.match(w.prompts[0], /race condition/);
  assert.equal(t.helperCalls.length, 1);
  assert.ok(t.helperUSD > 0 && t.mainUSD > 0);
  assert.equal(t.missedDelegation, false);
  assert.equal(t.brief.prompt, "brief text");
  assert.deepEqual(sub, ["Read"]);
  assert.equal(r.summary().byRoute.delegate, 1);
});

test("router: flags a hard task that Sonnet did not delegate", async () => {
  const w = new FakeWorker();
  w.delegate = false;
  const r = new Router({ worker: w, side: fakeSide, classify: fakeClassify({ a: { kind: "task", tier: "opus", need: "opus" } }) });
  const t = await r.turn("a");
  assert.equal(t.missedDelegation, true);
  assert.equal(r.summary().missedDelegations, 1);
});

test("router: side question skips the main session, then reaches it with the next prompt", async () => {
  const w = new FakeWorker();
  const r = new Router({ worker: w, side: fakeSide, classify: fakeClassify({
    q: { kind: "question", tier: "haiku", need: "haiku" },
    b: { kind: "task", tier: "sonnet", need: "sonnet" },
  }) });
  const t = await r.turn("q");
  assert.equal(t.decision.route, "side");
  assert.equal(w.prompts.length, 0);
  assert.equal(t.text, "answer to q");
  await r.turn("b");
  assert.match(w.prompts[0], /<router-note>[\s\S]*answer to q[\s\S]*<\/router-note>\n\nb$/);
  await r.turn("b");
  assert.equal(w.prompts[1], "b");
});

test("router: flags a turn answered by a model we did not ask for", async () => {
  const w = new FakeWorker();
  w.model = "haiku";
  const r = new Router({ worker: w, side: fakeSide, classify: fakeClassify({ b: { kind: "task", tier: "sonnet", need: "sonnet" } }) });
  const t = await r.turn("b");
  assert.equal(t.mismatch, true);
});

test("router: pinned session skips the classifier and never delegates", async () => {
  const w = new FakeWorker();
  w.model = "opus";
  let called = false;
  const r = new Router({ worker: w, pin: "opus", side: fakeSide, classify: async () => { called = true; } });
  const t = await r.turn("anything", { force: "haiku" });
  assert.equal(called, false);
  assert.equal(t.decision.route, "main");
  assert.equal(w.prompts[0], "anything");
});

test("router: per-prompt force skips the classifier", async () => {
  const w = new FakeWorker();
  let called = false;
  const r = new Router({ worker: w, side: fakeSide, classify: async () => { called = true; } });
  const t = await r.turn("anything", { force: "opus" });
  assert.equal(called, false);
  assert.equal(t.decision.route, "delegate");
  assert.ok(r.summary().totalUSD > 0);
});

test("one-model estimate: a first-turn delegation still pays that model's system prompt write", () => {
  const main = [{ usage: u(0, 30_000, 400) }, { usage: u(30_000, 1_000, 80) }];
  const sub = [{ usage: u(0, 6_000, 300) }];
  const { usd } = turnOnOneModel({ routeName: "delegate", mainCalls: main, subCalls: sub, prevCtx: null }, "opus");
  assert.ok(usd > 30_000 * rates("opus", 0).write1h, `${usd}`);
  const side = turnOnOneModel({ routeName: "side", mainCalls: [], subCalls: [], side: { promptChars: 40, outTokens: 50 }, prevCtx: null }, "opus");
  assert.equal(side.prevCtx, null);
});

// --- session hooks: output trimming and checks (PLAN-v4.5 §20) -----------------------------

import { trimCommand } from "../hooks/session-trim.mjs";
import { verdict, signature } from "../hooks/session-check.mjs";
import { detectCheck, checkLine } from "../mcp/checks.mjs";
import { mkdtempSync as mkt, writeFileSync as wf, mkdirSync as md } from "node:fs";
import { tmpdir as td } from "node:os";
import { join as pj } from "node:path";
import { execFileSync } from "node:child_process";

test("trimCommand wraps plain test/build commands only, and keeps their exit code", () => {
  assert.equal(trimCommand("ls -la", "/t/x.log"), null);
  assert.equal(trimCommand("npm test && rm -rf x", "/t/x.log"), null);
  assert.equal(trimCommand("npm test | tail -5", "/t/x.log"), null);
  assert.equal(trimCommand("npm test $(evil)", "/t/x.log"), null);
  assert.match(trimCommand("npm test", "/t/x.log"), /^\( set -o pipefail; \( npm test \) 2>&1 \| tee '\/t\/x\.log' \| tail -n 120;/);
  assert.ok(trimCommand("npm test 2>&1", "/t/x.log"));
  for (const c of ["pytest -q", "cargo test", "go test ./...", "npx tsc --noEmit", "node --test", "xcodebuild -scheme App build"]) assert.ok(trimCommand(c, "/t/x.log"), c);
  const dir = mkt(pj(td(), "wl-trim-"));
  const log = pj(dir, "out.log");
  const run = (cmd) => { try { return { out: execFileSync("bash", ["-c", cmd], { encoding: "utf8" }), code: 0 }; } catch (e) { return { out: e.stdout, code: e.status }; } };
  // The wrapper itself, around a command that prints 300 lines and exits 3.
  const w = trimCommand("make", log).replace("( make )", "( node -e \"for(let i=1;i<=300;i++)console.log('l'+i);process.exit(3)\" )");
  const res = run(w);
  assert.equal(res.code, 3);
  const lines = res.out.trimEnd().split("\n");
  assert.equal(lines.length, 121);
  assert.equal(lines[0], "l181");
  assert.match(lines.at(-1), /^\[saviour: showing the last 120 of 300 lines; full output: .*out\.log\]$/);
});

test("check verdict: pass, block with the error, give up after the cap, and don't block a failure that was there before", () => {
  const ctl = { check: "npm test", blocks: 0, maxBlocks: 2 };
  assert.deepEqual(verdict(ctl, { status: 0, ms: 5, output: "ok" }), { result: { ok: true, cmd: "npm test", code: 0, ms: 5 }, block: null });
  const fail = verdict(ctl, { status: 1, ms: 5, output: "a\nFAIL x.test.js (12 ms)" });
  assert.match(fail.block, /^Saviour ran the project's check `npm test` and it failed \(exit 1\)\. Last lines:\na\nFAIL x\.test\.js \(12 ms\)/);
  assert.equal(verdict({ ...ctl, blocks: 2 }, { status: 1, ms: 5, output: "x" }).result.gaveUp, true);
  assert.equal(verdict({ ...ctl, blocks: 2 }, { status: 1, ms: 5, output: "x" }).block, null);
  const before = verdict({ ...ctl, baseline: signature("a\nFAIL x.test.js (99 ms)") }, { status: 1, ms: 5, output: "a\nFAIL x.test.js (12 ms)" });
  assert.deepEqual([before.block, before.result.before], [null, true]);
  assert.equal(verdict(ctl, { status: null, ms: 9, output: "", timedOut: true }).block, null);
});

test("detectCheck: package.json test script (not npm's placeholder), tsc, cargo, go, a config override", () => {
  const mk = (files) => { const d = mkt(pj(td(), "wl-det-")); for (const [f, c] of Object.entries(files)) { md(pj(d, f, ".."), { recursive: true }); wf(pj(d, f), c); } return d; };
  assert.equal(detectCheck(mk({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) })), "npm test");
  assert.equal(detectCheck(mk({ "package.json": JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }), "tsconfig.json": "{}" })), "npx tsc --noEmit");
  assert.equal(detectCheck(mk({ "package.json": "{}" })), null);
  assert.equal(detectCheck(mk({ "Cargo.toml": "" })), "cargo test -q");
  assert.equal(detectCheck(mk({ "go.mod": "" })), "go test ./...");
  assert.equal(detectCheck(mk({ "package.json": JSON.stringify({ scripts: { test: "jest" } }), ".saviour/config.json": JSON.stringify({ check: "make check" }) })), "make check");
  assert.equal(detectCheck(mk({ "package.json": JSON.stringify({ scripts: { test: "jest" } }), ".saviour/config.json": JSON.stringify({ check: null }) })), null);
  assert.equal(detectCheck(mk({})), null);
  assert.equal(checkLine(null), "");
  assert.equal(checkLine({ ok: true, cmd: "npm test" }), "check ✓ npm test");
  assert.equal(checkLine({ ok: false, cmd: "npm test", before: true }), "check ✗ npm test (was failing before this prompt)");
});

import { turnChanged } from "../hooks/session-check.mjs";
import { trimOutput } from "../hooks/session-trim.mjs";

test("turnChanged: edits and file-changing commands count; reading and running tests don't", () => {
  const prompt = { type: "user", message: { role: "user", content: "fix the bug" } };
  const tool = (name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
  const res = { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } };
  assert.equal(turnChanged([prompt, tool("Read", { file_path: "a.js" }), res, tool("Bash", { command: "npm test" }), res, tool("Bash", { command: "git diff" })]), false);
  assert.equal(turnChanged([prompt, tool("Edit", { file_path: "a.js" })]), true);
  assert.equal(turnChanged([prompt, tool("Bash", { command: "sed -i '' s/a/b/ a.js" })]), true);
  assert.equal(turnChanged([prompt, tool("Bash", { command: "cat a.js > b.js" })]), true);
  // Only what came after the latest prompt counts.
  assert.equal(turnChanged([prompt, tool("Edit", { file_path: "a.js" }), res, { ...prompt, message: { content: "what does it do?" } }, tool("Read", { file_path: "a.js" })]), false);
  assert.equal(turnChanged(null), true);   // no transcript: run the check
});

test("trimOutput approves a wrapped command only when the original was pre-approved (node, npm, npx)", () => {
  const a = trimOutput({ command: "npm test" }, "( wrapped )");
  assert.deepEqual([a.updatedInput.command, a.permissionDecision], ["( wrapped )", "allow"]);
  const b = trimOutput({ command: "cargo test" }, "( wrapped )");
  assert.deepEqual([b.updatedInput.command, b.permissionDecision], ["( wrapped )", undefined]);
});

import { claudeBin } from "../src/worker.mjs";
test("claudeBin: override, then PATH, then the running Claude Code's own binary (extension-only installs)", () => {
  const has = (...files) => (f) => files.includes(f);
  assert.equal(claudeBin({ SAVIOUR_CLAUDE_BIN: "/x/claude", PATH: "/bin" }, has()), "/x/claude");
  assert.equal(claudeBin({ PATH: "/a:/b", CLAUDE_CODE_EXECPATH: "/ext/claude" }, has("/b/claude", "/ext/claude")), "claude");
  assert.equal(claudeBin({ PATH: "/a", CLAUDE_CODE_EXECPATH: "/ext/native-binary/claude" }, has("/ext/native-binary/claude")), "/ext/native-binary/claude");
  // an npm install's exec path is node itself: never start that as claude
  assert.equal(claudeBin({ PATH: "/a", CLAUDE_CODE_EXECPATH: "/usr/bin/node" }, has("/usr/bin/node")), null);
  assert.equal(claudeBin({ PATH: "" }, has()), null);
});
