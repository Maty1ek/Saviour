// Saviour inside Claude Code: shared state, transcript parsing and turn accounting.
// Used by the prompt hook, the stop hook and the status line.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aliasOf, callCost, nameOf } from "../src/prices.mjs";
import { turnOnOneModel } from "../src/router.mjs";
import { HELPER } from "../src/policy.mjs";

export const HOME = process.env.SAVIOUR_HOME ?? join(homedir(), ".saviour");
export const CLAUDE_HOME = process.env.SAVIOUR_CLAUDE_HOME ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
const STATE = join(HOME, "state.json");
const SESSIONS = join(HOME, "sessions");
export const LOG = join(HOME, "turns.jsonl");

const readJSON = (f, d) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return d; } };
const writeJSON = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(v, null, 2) + "\n"); };

// --- global on/off state ----------------------------------------------------
export const loadState = () => readJSON(STATE, { enabled: false });
export const saveState = (s) => writeJSON(STATE, s);

// --- per-session stats --------------------------------------------------------
const sessFile = (id) => join(SESSIONS, `${String(id).replace(/[^\w-]/g, "")}.json`);
export const loadSession = (id) => readJSON(sessFile(id), { turns: 0, usd: 0, opusUSD: 0, cfOpus: null, decision: null });
export const saveSession = (id, s) => writeJSON(sessFile(id), s);
export const appendLog = (row) => { mkdirSync(HOME, { recursive: true }); appendFileSync(LOG, JSON.stringify(row) + "\n"); };

// --- Claude Code settings.json ---------------------------------------------
export const SETTINGS = join(CLAUDE_HOME, "settings.json");
export const loadSettings = () => readJSON(SETTINGS, {});
export const saveSettings = (s) => writeJSON(SETTINGS, s);

/** Turn routing on or off. On sets the default model to Sonnet (remembering the old one). */
export function setEnabled(on) {
  const st = loadState();
  const settings = loadSettings();
  if (on && !st.enabled) {
    st.prevModel = settings.model ?? null;
    settings.model = "sonnet";
    saveSettings(settings);
  } else if (!on && st.enabled) {
    if (settings.model === "sonnet") {
      if (st.prevModel) settings.model = st.prevModel; else delete settings.model;
      saveSettings(settings);
    }
  }
  st.enabled = on;
  saveState(st);
  return st;
}

// --- transcript parsing ------------------------------------------------------
export const readLines = (f) => {
  if (!f || !existsSync(f)) return [];
  const out = [];
  for (const l of readFileSync(f, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* partial last line */ }
  }
  return out;
};

/** A user entry that is a real typed prompt (not a tool result, not a slash-command echo). */
export function isRealPrompt(e) {
  if (e.type !== "user" || e.isSidechain || e.isMeta) return false;
  const c = e.message?.content;
  const text = typeof c === "string" ? c
    : Array.isArray(c) && !c.some((b) => b.type === "tool_result") ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n")
    : null;
  if (!text) return false;
  return !/^\s*<(command-name|command-message|local-command|bash-input|bash-stdout)/.test(text);
}

export const promptText = (e) => {
  const c = e.message?.content;
  return typeof c === "string" ? c : (c ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
};

/** Assistant API calls in entries, one per message id (streamed blocks repeat the usage; keep the largest output count). */
export function callsOf(entries) {
  const byId = new Map();
  for (const e of entries) {
    if (e.type !== "assistant") continue;
    const m = e.message;
    if (!m?.usage || !m.model || m.model === "<synthetic>") continue;
    const id = m.id ?? e.uuid;
    const prev = byId.get(id);
    if (!prev || (m.usage.output_tokens || 0) >= (prev.usage.output_tokens || 0)) {
      byId.set(id, { model: m.model, usage: m.usage, ts: e.timestamp });
    }
  }
  return [...byId.values()];
}

/** The main model of the session = model of the last main-thread assistant call. */
export function mainModelOf(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "assistant" && !e.isSidechain && e.message?.model && e.message.model !== "<synthetic>") return e.message.model;
  }
  return null;
}

/** Recent typed prompts, oldest first (classifier context). */
export function recentPrompts(entries, n = 3) {
  return entries.filter(isRealPrompt).slice(-n).map((e) => ({ prompt: promptText(e) }));
}

/** Subagent transcripts of a session: <transcript without .jsonl>/subagents/agent-*.jsonl (+ .meta.json). */
function subagentRuns(transcriptPath) {
  const dir = join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => {
    const meta = readJSON(join(dir, f.replace(/\.jsonl$/, ".meta.json")), {});
    return { type: meta.agentType ?? meta.subagent_type ?? meta.type ?? null, entries: readLines(join(dir, f)) };
  });
}

/**
 * Everything that ran since the last typed prompt.
 * @returns {{prompt:string|null, start:string|null, main:object[], helper:object[], other:object[], mainModel:string|null}}
 */
export function lastTurn(transcriptPath, { until = null } = {}) {
  const entries = readLines(transcriptPath);
  let i = entries.length - 1;
  while (i >= 0 && !isRealPrompt(entries[i])) i--;
  const start = i >= 0 ? entries[i].timestamp : null;
  const main = callsOf(entries.slice(i + 1).filter((e) => !e.isSidechain));
  const helper = [], other = [];
  for (const run of subagentRuns(transcriptPath)) {
    const calls = callsOf(run.entries).filter((c) => (!start || (c.ts ?? "") >= start) && (!until || (c.ts ?? "") < until));
    if (!calls.length) continue;
    const isHelper = run.type === HELPER || (run.type == null && calls.every((c) => aliasOf(c.model) === "opus"));
    (isHelper ? helper : other).push(...calls);
  }
  return { prompt: i >= 0 ? promptText(entries[i]) : null, start, main, helper, other, mainModel: mainModelOf(entries) };
}

const cost = (calls) => calls.reduce((s, c) => s + callCost(aliasOf(c.model) ?? "sonnet", c.usage), 0);

/** Price a turn and its all-Opus counterfactual. Mutates nothing; returns the new cfOpus context. */
export function priceTurn(turn, cfOpus) {
  const mainUSD = cost(turn.main), helperUSD = cost(turn.helper), otherUSD = cost(turn.other);
  const cf = turnOnOneModel({
    routeName: turn.helper.length ? "delegate" : "main",
    mainCalls: turn.main, subCalls: turn.helper, side: null, prevCtx: cfOpus,
  }, "opus");
  const usd = mainUSD + helperUSD + otherUSD;
  const opusUSD = cf.usd + otherUSD;
  return { usd, mainUSD, helperUSD, otherUSD, opusUSD, cfOpus: cf.prevCtx };
}

// --- formatting ----------------------------------------------------------------
const c = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
export const dim = c("2"), bold = c("1"), green = c("32"), yellow = c("33"), red = c("31"), cyan = c("36"), magenta = c("35");
export const money = (n) => (n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(4)}`);
export const pctLess = (a, b) => (b > 0 ? Math.round((1 - a / b) * 100) : 0);
export const modelName = (m) => nameOf(m);
export const plain = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");
