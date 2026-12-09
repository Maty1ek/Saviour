import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, KIND_ORDER, PRESETS, allowedModel, catalog, presetIndex, readSettings, resolve, settingNotes, validate, writeSettings } from "../mcp/settings.mjs";
import { EFFORT, KINDS } from "../mcp/manager.mjs";

test("defaults: no file, an empty object or garbage all give today's behavior (Balanced, Opus builds)", () => {
  for (const raw of [undefined, null, {}, [], "x", 42, { quality: "90", checks: "no", relay: "tiny", handoff: 1234, models: "all", kinds: [] }]) {
    assert.deepEqual(validate(raw), { quality: 50, checks: true, relay: "full", handoff: "auto", models: { haiku: true, sonnet: true }, kinds: {} });
  }
  const r = resolve({});
  assert.equal(r.name, "Balanced");
  assert.equal(r.builder, "opus");
  assert.equal(r.handoffAt, 80_000);
  assert.deepEqual(r.effort, Object.fromEntries(KIND_ORDER.map((k) => [k, EFFORT[k]])));
  assert.deepEqual(r.overrides, {});
});

test("validation: keeps good values, clamps the slider, drops unknown kinds, models and efforts", () => {
  const v = validate({ quality: 140.6, checks: false, relay: "slim", handoff: 60_000, models: { haiku: false, opus: false }, extra: 1,
    kinds: { build: { model: "haiku", effort: "turbo" }, risky: { effort: "high" }, nope: { model: "opus" }, plan: { model: "gpt" } } });
  assert.deepEqual(v, { quality: 100, checks: false, relay: "slim", handoff: 60_000, models: { haiku: false, sonnet: true }, kinds: { build: { model: "haiku" }, risky: { effort: "high" } } });
  assert.equal(validate({ quality: -5 }).quality, 0);
  assert.equal(validate({ quality: NaN }).quality, 50);
  assert.equal(validate({ quality: true }).quality, 50);
  assert.equal(validate({ handoff: "60000" }).handoff, "auto");
  assert.ok(KIND_ORDER.every((k) => KINDS.includes(k)) && KINDS.every((k) => KIND_ORDER.includes(k)));
});

test("slider → preset: the closest of the five steps", () => {
  const at = (q) => PRESETS[presetIndex(q)].name;
  assert.deepEqual([0, 12].map(at), ["Max saving", "Max saving"]);
  assert.deepEqual([13, 37].map(at), ["Saving", "Saving"]);
  assert.deepEqual([38, 50, 62].map(at), ["Balanced", "Balanced", "Balanced"]);
  assert.deepEqual([63, 87].map(at), ["Quality", "Quality"]);
  assert.deepEqual([88, 100].map(at), ["Max quality", "Max quality"]);
  assert.deepEqual(PRESETS.map((p) => p.benchmarked), [false, false, true, false, false]);   // only Balanced is benchmarked
});

test("preset → settings: builder, effort table and handoff size per step", () => {
  const max = resolve({ quality: 0 });
  assert.equal(max.builder, "sonnet");
  assert.equal(max.handoffAt, 60_000);
  assert.ok(KIND_ORDER.every((k) => max.effort[k] === (k === "risky" ? "high" : "low")));
  const saving = resolve({ quality: 25 });
  assert.equal(saving.builder, "sonnet");
  assert.equal(saving.handoffAt, 80_000);
  assert.equal(saving.effort.build, "medium");
  const quality = resolve({ quality: 75 });
  assert.equal(quality.builder, "opus");
  assert.deepEqual([quality.effort.status, quality.effort.build, quality.effort.risky], ["medium", "high", "high"]);
  const best = resolve({ quality: 100 });
  assert.ok(KIND_ORDER.every((k) => best.effort[k] === "high"));
  assert.equal(resolve({ quality: 0 }, { cap: 40_000 }).handoffAt, 30_000);   // "earlier" scales with the base size
  assert.equal(resolve({ quality: 0, handoff: 120_000 }).handoffAt, 120_000); // a size set by hand wins over the slider
});

test("kinds set by hand beat the slider; a model turned off moves up; Opus can't be turned off", () => {
  const r = resolve({ quality: 0, kinds: { build: { model: "opus" }, review: { effort: "high" }, explain: { model: "haiku" } }, models: { haiku: false } });
  assert.equal(r.model.build, "opus");
  assert.equal(r.model.fix, "sonnet");          // still the slider's builder
  assert.equal(r.effort.review, "high");
  assert.equal(r.effort.plan, "low");
  assert.equal(r.model.explain, "sonnet");      // Haiku picked but turned off: next model up
  assert.equal(r.model.question, "sonnet");
  assert.deepEqual(r.overrides, { build: "opus", explain: "sonnet" });
  assert.equal(allowedModel("haiku", { haiku: false, sonnet: false }), "opus");
  assert.equal(resolve({ quality: 0, models: { sonnet: false } }).builder, "opus");
  assert.equal(resolve({ models: { opus: false } }).allowed.opus, true);
});

test("footer notes name a non-default setting only when it changed what the turn got", () => {
  const def = resolve(DEFAULTS);
  const mine = resolve({ quality: 0, kinds: { review: { effort: "high" } } });
  assert.deepEqual(settingNotes(mine, def, "build", { model: "sonnet", effort: "low" }), ["Sonnet (your setting)", "effort low (your setting)"]);
  assert.deepEqual(settingNotes(mine, def, "build", { model: "opus", effort: "low" }), ["effort low (your setting)"]);   // an open Opus session took it anyway
  assert.deepEqual(settingNotes(mine, def, "review", { model: "opus", effort: "high" }), ["effort high (your setting)"]);
  assert.deepEqual(settingNotes(mine, def, "risky", { model: "opus", effort: "high" }), []);                            // same as the default
  assert.deepEqual(settingNotes(def, def, "build", { model: "opus", effort: "medium" }), []);
});

test("read/write: missing or broken file gives defaults; writes are validated", () => {
  const dir = mkdtempSync(join(tmpdir(), "wl-set-"));
  const f = join(dir, "v45", "settings.json");
  assert.deepEqual(readSettings(f), validate({}));
  writeSettings({ quality: 80, relay: "slim", kinds: { fix: { model: "opus", effort: "x" } }, bogus: true }, f);
  assert.deepEqual(readSettings(f), { ...validate({}), quality: 80, relay: "slim", kinds: { fix: { model: "opus" } } });
  assert.equal(JSON.parse(readFileSync(f, "utf8")).bogus, undefined);
  writeFileSync(f, "{not json");
  assert.deepEqual(readSettings(f), validate({}));
  assert.ok(!existsSync(`${f}.${process.pid}.tmp`));
});

test("catalog: what the dashboard needs, consistent with the presets", () => {
  const c = catalog();
  assert.deepEqual(c.kinds, KIND_ORDER);
  assert.equal(c.presets.length, 5);
  assert.deepEqual(c.presets.map((p) => p.handoffAt), [60_000, 80_000, 80_000, 80_000, 80_000]);
  assert.equal(c.floors.plan, "opus");
  assert.ok(KIND_ORDER.every((k) => c.examples[k]));
});
