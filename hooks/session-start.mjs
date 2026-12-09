#!/usr/bin/env node
// SessionStart hook: the Saviour banner, so it's clear from the first line who handles this
// session. The very first session after install shows a welcome with the commands instead.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings, saveSettings } from "../cc/lib.mjs";
import { COMMANDS, isOn, labelOf, loadGlobal, loadSess, saveGlobal } from "./lib.mjs";

/** An opted-in status line must point at this copy of the plugin (the path changes on update). */
function fixStatusLine() {
  const s = loadSettings();
  const cmd = s.statusLine?.command;
  if (!cmd?.includes("hooks/statusline.mjs")) return;
  const want = `node "${join(dirname(fileURLToPath(import.meta.url)), "statusline.mjs")}"`;
  if (cmd !== want) { s.statusLine.command = want; saveSettings(s); }
}

/** What to show at session start; null for nothing. `welcomed`: the welcome was shown before. */
export function banner({ on, force = null, welcomed = false }) {
  const routing = force ? `forced to ${labelOf(force)}` : "automatic routing";
  if (!welcomed) {
    const head = on
      ? `◆ Welcome to Saviour. It's on (${routing}): each prompt goes to the model and effort it needs, and the footer under each answer shows which one ran, why, and what it cost.`
      : "◆ Welcome to Saviour. It's installed but off: type /wl-on, then start a new session.";
    return `${head}\n\nCommands (free, no model call):\n${COMMANDS}`;
  }
  return on ? `◆ Saviour · ${routing} · /wl-help` : null;
}

function main() {
  let input = {};
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* no input */ }
  try { fixStatusLine(); } catch { /* never break session start */ }
  const g = loadGlobal();
  const text = banner({ on: isOn(), force: loadSess(input.session_id).force, welcomed: !!g.welcomed });
  if (!g.welcomed) { try { saveGlobal({ ...g, welcomed: true }); } catch { /* show it again next time */ } }
  if (text) process.stdout.write(JSON.stringify({ systemMessage: text }));
}

if (process.argv[1]?.endsWith("session-start.mjs")) main();
