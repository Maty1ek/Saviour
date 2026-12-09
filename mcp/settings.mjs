// Saviour user settings: one file (~/.saviour/v45/settings.json) that the dashboard writes
// and the MCP server reads on every prompt. Missing or invalid values fall back to the defaults,
// which are today's behavior (Balanced: Opus writes the code, the effort table, checks on, full relay).
//
// The quality slider is a percentage. The settings it stands for are the closest of five presets
// (0-12 Max saving, 13-37 Saving, 38-62 Balanced, 63-87 Quality, 88-100 Max quality).
// A kind of prompt set by hand (model and/or effort) ignores the slider. /wl-force beats everything.
// Pure logic plus two small file helpers; benchmarks set SAVIOUR_HOME, so they never read the user's file.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CODE_KINDS, EFFORT, FLOOR } from "./manager.mjs";
import { HANDOFF_AT } from "./team.mjs";

export const MODELS = ["haiku", "sonnet", "opus"];
export const EFFORTS = ["low", "medium", "high"];
export const HANDOFF_CHOICES = [60_000, 80_000, 100_000, 120_000];
const NAME = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" };

// The kinds in the order the dashboard lists them, with an example prompt for each.
export const KIND_ORDER = ["question", "explain", "status", "edit", "tests", "fix", "build", "plan", "review", "research", "risky"];
export const EXAMPLES = {
  question: "What's the difference between let and const?",
  explain: "How does the login flow work?",
  status: "Did the tests pass? What's left?",
  edit: "Rename userId to accountId everywhere.",
  tests: "Add tests for the invoice total.",
  fix: "The export button crashes on an empty list.",
  build: "Add a CSV export to the reports page.",
  plan: "Plan how we add team accounts.",
  review: "Review the payment changes.",
  research: "Which date library should we use today?",
  risky: "Change the database schema for refunds.",
};

export const DEFAULTS = Object.freeze({
  quality: 50, checks: true, relay: "full", handoff: "auto",
  models: Object.freeze({ haiku: true, sonnet: true }), kinds: Object.freeze({}),
});

const bump = { low: "medium", medium: "high", high: "high" };
const table = (f) => Object.fromEntries(KIND_ORDER.map((k) => [k, f(k)]));

/** The five presets. `handoff` is a factor of the base handoff size (80k by default). Only Balanced is benchmarked. */
export const PRESETS = [
  { name: "Max saving", builder: "sonnet", effort: table((k) => (k === "risky" ? "high" : "low")), handoff: 0.75, benchmarked: false,
    summary: "Low, except risky work (high)" },
  { name: "Saving", builder: "sonnet", effort: table((k) => EFFORT[k]), handoff: 1, benchmarked: false, summary: "Per kind of prompt (today's table)" },
  { name: "Balanced", builder: "opus", effort: table((k) => EFFORT[k]), handoff: 1, benchmarked: true, summary: "Per kind of prompt (today's table)" },
  { name: "Quality", builder: "opus", effort: table((k) => bump[EFFORT[k]]), handoff: 1, benchmarked: false, summary: "One step higher (low → medium, medium → high)" },
  { name: "Max quality", builder: "opus", effort: table(() => "high"), handoff: 1, benchmarked: false, summary: "High everywhere" },
];

/** The preset closest to a slider percentage. */
export const presetIndex = (quality) => Math.max(0, Math.min(PRESETS.length - 1, Math.round(quality / 25)));

const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);

/** Clean settings from anything (a parsed file, a POST body): unknown keys dropped, bad values back to the default. */
export function validate(raw) {
  const r = isObj(raw) ? raw : {};
  const out = {
    quality: typeof r.quality === "number" && Number.isFinite(r.quality) ? Math.max(0, Math.min(100, Math.round(r.quality))) : DEFAULTS.quality,
    checks: typeof r.checks === "boolean" ? r.checks : DEFAULTS.checks,
    relay: r.relay === "slim" || r.relay === "full" ? r.relay : DEFAULTS.relay,
    handoff: HANDOFF_CHOICES.includes(r.handoff) ? r.handoff : "auto",
    models: {
      haiku: typeof r.models?.haiku === "boolean" ? r.models.haiku : true,
      sonnet: typeof r.models?.sonnet === "boolean" ? r.models.sonnet : true,
    },
    kinds: {},
  };
  if (isObj(r.kinds)) {
    for (const k of KIND_ORDER) {
      const o = r.kinds[k];
      if (!isObj(o)) continue;
      const e = {};
      if (MODELS.includes(o.model)) e.model = o.model;
      if (EFFORTS.includes(o.effort)) e.effort = o.effort;
      if (e.model || e.effort) out.kinds[k] = e;
    }
  }
  return out;
}

/** A model the user turned off moves up to the next one (Opus is always on). */
export const allowedModel = (m, allowed) =>
  m === "haiku" && allowed?.haiku === false ? allowedModel("sonnet", allowed) : m === "sonnet" && allowed?.sonnet === false ? "opus" : m;

/**
 * What the settings mean for routing.
 * @param {object} raw settings (validated here)
 * @param {{cap?:number}} [o] the base handoff size (env or test override; 80k by default)
 * @returns {{settings, preset:number, name:string, builder:string, effort:object, model:object, overrides:object,
 *   allowed:object, handoffAt:number, checks:boolean, relay:string}}
 *   effort/model: the effort and lowest model per kind; overrides: only the kinds whose model the user set.
 */
export function resolve(raw, { cap = HANDOFF_AT } = {}) {
  const s = validate(raw);
  const preset = presetIndex(s.quality);
  const p = PRESETS[preset];
  const allowed = { haiku: s.models.haiku, sonnet: s.models.sonnet, opus: true };
  const builder = allowedModel(p.builder, allowed);
  const effort = {}, model = {}, overrides = {};
  for (const k of KIND_ORDER) {
    const o = s.kinds[k] ?? {};
    effort[k] = o.effort ?? p.effort[k];
    model[k] = allowedModel(o.model ?? (CODE_KINDS.includes(k) ? builder : FLOOR[k].model), allowed);
    if (o.model) overrides[k] = model[k];
  }
  const handoffAt = s.handoff === "auto" ? Math.round(cap * p.handoff) : s.handoff;
  return { settings: s, preset, name: p.name, builder, effort, model, overrides, allowed, handoffAt, checks: s.checks, relay: s.relay };
}

/**
 * The footer's note when a non-default setting changed what this turn got:
 * e.g. ["Sonnet (your setting)", "effort high (your setting)"].
 * @param {object} conf resolve(user settings); @param {object} def resolve(DEFAULTS) with the same cap
 * @param {{model:string, effort:string}} used the session's model and the turn's effort
 */
export function settingNotes(conf, def, kind, used) {
  const notes = [];
  if (conf.model[kind] && conf.model[kind] !== def.model[kind] && used.model === conf.model[kind]) notes.push(`${NAME[used.model]} (your setting)`);
  if (conf.effort[kind] && used.effort === conf.effort[kind] && conf.effort[kind] !== def.effort[kind]) notes.push(`effort ${used.effort} (your setting)`);
  return notes;
}

export const settingsFile = (home = process.env.SAVIOUR_HOME ?? join(homedir(), ".saviour")) => join(home, "v45", "settings.json");

/** The user's settings (defaults when the file is missing or broken). One small file read. */
export function readSettings(file = settingsFile()) {
  try { return validate(JSON.parse(readFileSync(file, "utf8"))); } catch { return validate({}); }
}

/** Save settings (validated), atomically so the server never reads half a file. */
export function writeSettings(s, file = settingsFile()) {
  const clean = validate(s);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n");
  renameSync(tmp, file);
  return clean;
}

/** What the dashboard needs to draw the Routing page without guessing: presets, floors, examples. */
export function catalog({ cap = HANDOFF_AT } = {}) {
  return {
    kinds: KIND_ORDER, examples: EXAMPLES, codeKinds: CODE_KINDS,
    floors: Object.fromEntries(KIND_ORDER.map((k) => [k, FLOOR[k].model])),
    presets: PRESETS.map((p) => ({ name: p.name, builder: p.builder, effort: p.effort, summary: p.summary, benchmarked: p.benchmarked, handoffAt: Math.round(cap * p.handoff) })),
    handoffChoices: HANDOFF_CHOICES, defaults: validate({}),
  };
}
