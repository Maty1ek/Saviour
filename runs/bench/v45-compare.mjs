#!/usr/bin/env node
// Compare the v4.5 run with the measured pinned-Opus run and the v4 router run, turn by turn.
// Usage: node v45-compare.mjs [v45.jsonl] [opus.jsonl] [router.jsonl]
// Also checks the footer's all-Opus estimate against the measured Opus run.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const load = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const V = load(process.argv[2] ?? join(here, "v45.jsonl"));
const O = load(process.argv[3] ?? join(here, "opus.jsonl"));
const R = load(process.argv[4] ?? join(here, "router.jsonl"));

const usd = (x) => `$${x.toFixed(3)}`;
const pct = (a, b) => (b > 0 ? `${((1 - a / b) * 100).toFixed(0)}%` : "—");
const label = { planner: "Planner·Opus", builder_sonnet: "Builder·Sonnet", builder_opus: "Builder·Opus" };

console.log("turn  v4.5 route                       v4.5 $    opus $   v4 $     cum v4.5  cum opus  saved");
let cv = 0, co = 0, cr = 0, est = 0;
for (const v of V) {
  const o = O[v.turn - 1], r = R[v.turn - 1];
  cv += v.usd.total; co += o?.usd.total ?? 0; cr += r?.usd.total ?? 0; est += v.opusEst ?? 0;
  const route = v.routes.map((x) => (label[x.session] ?? x.session) + (x.handoff ? " ↻" : "")).join(" + ") || "router (Haiku)";
  console.log(`${String(v.turn).padStart(4)}  ${route.padEnd(30)} ${usd(v.usd.total).padStart(8)}  ${(o ? usd(o.usd.total) : "—").padStart(7)}  ${(r ? usd(r.usd.total) : "—").padStart(7)}` +
    `   ${usd(cv).padStart(8)}  ${usd(co).padStart(8)}  ${o ? pct(cv, co).padStart(5) : ""}`);
}
if (!V.length) { console.log("(no v4.5 turns yet)"); process.exit(0); }
const n = V.length;
console.log(`\n${n} prompts: v4.5 ${usd(cv)} vs measured Opus ${usd(co)} → ${pct(cv, co)} less · v4 router ${usd(cr)}`);
console.log(`router (Haiku) overhead: ${usd(V.reduce((s, v) => s + v.usd.router, 0))} · handoffs: ${V.reduce((s, v) => s + v.routes.filter((x) => x.handoff).length, 0)}`);
console.log(`footer's all-Opus estimate: ${usd(est)} vs measured ${usd(co)} (${co ? `${Math.round((est / co) * 100)}% of measured` : "—"})`);
console.log(`relayed word for word: ${V.filter((v) => v.relayedVerbatim).length}/${n}`);
