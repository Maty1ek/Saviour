// Saviour plugin (v4.5): shared helpers for the hooks, commands and status line.
//
// On/off lives in Claude Code's user settings: `"agent": "saviour:router"` makes
// the router agent the main chat (Haiku, only the send tool). No agent = normal
// Claude Code. Verified 2026-12-05. Both directions need a Claude Code restart.
// (A plugin's own settings.json "agent" also works but is deprecated.)

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, LOG, loadSettings, money, saveSettings } from "../cc/lib.mjs";
import { liveDir, liveKey, LEGACY, MODEL_NAMES } from "../mcp/server.mjs";

export { HOME, LOG, money, MODEL_NAMES };

const readJSON = (f, d) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return d; } };

// --- on / off ------------------------------------------------------------------
export const AGENT = "saviour:router";

/** The command list: /wl-help, the first-run welcome and the terminal setup show it. */
export const COMMANDS = `  /wl-on  /wl-off         router on or off, with its status line (start a new session after)
  /wl-status              sessions, their context, cost and the saving vs all-Opus
  /wl-force <model>       send every prompt to one model: opus | sonnet | haiku
  /wl-auto                back to automatic routing
  /wl-dashboard [export]  the dashboard: spending, quality, your projects, and the settings
                          (quality/price slider, models, checks, relay). export: one HTML file
  /wl-help                this list and how routing works`;
export const isOn = () => loadSettings().agent === AGENT;

/** Turn the router on or off for new Claude Code sessions: "changed" | "same" | "other-agent". */
export function setOn(on) {
  const s = loadSettings();
  if (on) {
    if (s.agent === AGENT) return "same";
    if (s.agent && s.agent !== AGENT) return "other-agent"; // the user picked their own agent: leave it alone
    s.agent = AGENT;
  } else {
    if (s.agent !== AGENT) return "same";
    delete s.agent;
  }
  saveSettings(s);
  return "changed";
}

// --- global plugin state (saved status line) --------------------------------------
const GLOBAL = join(HOME, "v45", "state.json");
export const loadGlobal = () => readJSON(GLOBAL, {});
export const saveGlobal = (g) => { mkdirSync(join(HOME, "v45"), { recursive: true }); writeFileSync(GLOBAL, JSON.stringify(g, null, 2) + "\n"); };

// --- per Claude Code session state (force, totals) -------------------------------
const sessFile = (id) => join(HOME, "v45", `${String(id ?? "unknown").replace(/[^\w-]/g, "")}.json`);
export const loadSess = (id) => readJSON(sessFile(id), { last: "", usd: 0, force: null });
export const saveSess = (id, s) => { mkdirSync(join(HOME, "v45"), { recursive: true }); writeFileSync(sessFile(id), JSON.stringify(s) + "\n"); };

/** User words for /wl-force → the model every prompt goes to. */
export const FORCE_NAMES = {
  opus: "opus", planner: "opus", plan: "opus",
  sonnet: "sonnet", builder: "sonnet", build: "sonnet",
  haiku: "haiku",
};

// --- what the MCP server reports ---------------------------------------------------
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Live session table for this folder (from the newest running server), or null. */
export function liveFor(cwd) {
  const dir = liveDir();
  if (!existsSync(dir)) return null;
  const key = liveKey(cwd);
  const snaps = readdirSync(dir).filter((f) => f.startsWith(key + "-"))
    .map((f) => readJSON(join(dir, f), null))
    .filter((s) => s && s.cwd === cwd && alive(s.pid))
    .sort((a, b) => (a.updated < b.updated ? 1 : -1));
  return snaps[0] ?? null;
}

/** Session-turn rows logged by the server for this folder, newer than `since`. */
export function rowsFor(cwd, since = "") {
  if (!existsSync(LOG)) return [];
  const rows = [];
  for (const l of readFileSync(LOG, "utf8").split("\n")) {
    if (!l.includes('"v45-session"')) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (r.kind === "v45-session" && r.cwd === cwd && r.at > since) rows.push(r);
  }
  return rows;
}

export const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
/** A forced model, a session id or an old session name → what the user reads. */
const OLD_LABELS = { planner: "Planner·Opus", builder_sonnet: "Builder·Sonnet", builder_opus: "Builder·Opus" };
export const labelOf = (name) => MODEL_NAMES[name] ?? OLD_LABELS[name]
  ?? String(name ?? "").replace(/^(haiku|sonnet|opus)(?:-(low|medium|high))?(?:-(\d+))?$/, (_, m, e, n) => `${MODEL_NAMES[m]}${e ? `·${e}` : ""}${n > 1 ? ` #${n}` : ""}`);
export { LEGACY };
