// Unit tests for the Claude Code integration (cc/lib.mjs). No API calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "wl-cc-"));
process.env.SAVIOUR_HOME = join(tmp, "home");
process.env.SAVIOUR_CLAUDE_HOME = join(tmp, "claude");
const lib = await import("../cc/lib.mjs");

const usage = (o = {}) => ({ input_tokens: 2, cache_read_input_tokens: 20000, cache_creation_input_tokens: 1000, output_tokens: 100, ...o });
const user = (text, ts) => ({ type: "user", message: { role: "user", content: text }, timestamp: ts });
const toolResult = (ts) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] }, timestamp: ts });
const asst = (id, model, u, ts, extra = {}) => ({ type: "assistant", message: { id, model, usage: u }, timestamp: ts, ...extra });
const writeJsonl = (f, rows) => writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

test("isRealPrompt: typed prompts yes; tool results, meta and command echoes no", () => {
  assert.equal(lib.isRealPrompt(user("fix the bug")), true);
  assert.equal(lib.isRealPrompt(toolResult()), false);
  assert.equal(lib.isRealPrompt({ ...user("x"), isMeta: true }), false);
  assert.equal(lib.isRealPrompt({ ...user("x"), isSidechain: true }), false);
  assert.equal(lib.isRealPrompt(user("<command-name>/model</command-name>")), false);
  assert.equal(lib.isRealPrompt(user("<local-command-stdout>Set model</local-command-stdout>")), false);
});

test("callsOf: one call per message id, keeps the largest output count, skips synthetic", () => {
  const calls = lib.callsOf([
    asst("m1", "claude-sonnet-5-5", usage({ output_tokens: 5 })),
    asst("m1", "claude-sonnet-5-5", usage({ output_tokens: 900 })),
    asst("m2", "claude-sonnet-5-5", usage()),
    asst("m3", "<synthetic>", usage()),
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].usage.output_tokens, 900);
});

test("lastTurn: only calls after the last typed prompt; helper calls from subagent logs, bounded by time", () => {
  const dir = join(tmp, "proj");
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  const t = join(dir, "s1.jsonl");
  writeJsonl(t, [
    user("first", "2026-01-01T00:00:00Z"),
    asst("a1", "claude-sonnet-5-5", usage(), "2026-01-01T00:00:01Z"),
    user("second: hard task", "2026-01-01T00:01:00Z"),
    asst("a2", "claude-sonnet-5-5", usage(), "2026-01-01T00:01:01Z"),
    toolResult("2026-01-01T00:01:30Z"),
    asst("a3", "claude-sonnet-5-5", usage(), "2026-01-01T00:02:00Z"),
  ]);
  writeJsonl(join(dir, "s1", "subagents", "agent-x.jsonl"), [
    asst("h0", "claude-opus-5-5", usage(), "2026-01-01T00:00:30Z", { isSidechain: true }), // earlier turn
    asst("h1", "claude-opus-5-5", usage(), "2026-01-01T00:01:10Z", { isSidechain: true }),
    asst("h2", "claude-opus-5-5", usage(), "2026-01-01T00:01:20Z", { isSidechain: true }),
  ]);
  writeFileSync(join(dir, "s1", "subagents", "agent-x.meta.json"), JSON.stringify({ agentType: "opus-helper" }));

  const turn = lib.lastTurn(t);
  assert.equal(turn.prompt, "second: hard task");
  assert.deepEqual(turn.main.map((c) => c.usage && c.model), ["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  assert.equal(turn.helper.length, 2);
  assert.equal(turn.mainModel, "claude-sonnet-5-5");
  assert.equal(lib.lastTurn(t, { until: "2026-01-01T00:01:15Z" }).helper.length, 1);

  const p = lib.priceTurn(turn, 21000);
  assert.ok(p.helperUSD > 0 && p.mainUSD > 0);
  assert.ok(Math.abs(p.usd - (p.mainUSD + p.helperUSD + p.otherUSD)) < 1e-12);
  assert.ok(p.opusUSD > p.mainUSD, "all-Opus must cost more than the Sonnet part");
});

test("setEnabled: on sets the default model to Sonnet, off restores the old one", () => {
  lib.saveSettings({ model: "opus", other: 1 });
  lib.saveState({ enabled: false });
  lib.setEnabled(true);
  assert.equal(lib.loadSettings().model, "sonnet");
  assert.equal(lib.loadState().prevModel, "opus");
  lib.setEnabled(false);
  assert.deepEqual(lib.loadSettings(), { model: "opus", other: 1 });
});

test("setEnabled: off leaves a model the user changed themselves", () => {
  lib.saveSettings({ model: "opus" });
  lib.saveState({ enabled: false });
  lib.setEnabled(true);
  lib.saveSettings({ model: "haiku" });
  lib.setEnabled(false);
  assert.equal(lib.loadSettings().model, "haiku");
});
