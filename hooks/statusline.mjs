#!/usr/bin/env node
// Status line: ◆ Saviour · auto · Planner·Opus 18k · Builder·Sonnet working · $0.77
// Opt in with /wl-statusline on (it writes this script into your settings).

import { readFileSync } from "node:fs";
import { isOn, kTok, labelOf, liveFor, loadSess, money } from "./lib.mjs";
import { vsOpus } from "./stop.mjs";

const c = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const dim = c("2"), bold = c("1"), magenta = c("35"), cyan = c("36"), yellow = c("33");

export function line({ on, sess, live }) {
  if (!on) return dim("Saviour off · /wl-on");
  const parts = [bold(magenta("◆ Saviour")), sess.force ? yellow(`forced: ${labelOf(sess.force)}`) : "auto"];
  for (const s of Object.values(live?.sessions ?? {}).filter((x) => x.open || x.busy)) {
    if (!s.open && !s.turns) continue;
    const color = s.model === "opus" ? magenta : cyan;
    parts.push(`${color(s.label)} ${dim(s.busy ? "working" : s.open ? kTok(s.ctx) : "closed")}`);
  }
  if (sess.usd) parts.push(money(sess.usd) + (sess.opusUSD > 0 ? dim(` (${vsOpus(sess.cmpUSD, sess.opusUSD)} than Opus)`) : ""));
  return parts.join(dim(" · "));
}

function main() {
  let input = {};
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* no input */ }
  const cwd = input.workspace?.current_dir ?? input.cwd ?? process.cwd();
  process.stdout.write(line({ on: isOn(), sess: loadSess(input.session_id), live: liveFor(cwd) }));
}

if (process.argv[1]?.endsWith("statusline.mjs")) main();
