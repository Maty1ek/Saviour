#!/usr/bin/env node
// Compare the router run with the pinned all-Opus run, turn by turn.
// Usage: node compare.mjs [router.jsonl] [opus.jsonl]
// $ = API list prices, exact from the CLI (Pro doesn't bill them; they show relative usage).

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const load = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const R = load(process.argv[2] ?? join(here, "router.jsonl"));
const O = load(process.argv[3] ?? join(here, "opus.jsonl"));

const usd = (x) => `$${x.toFixed(3)}`;
const pct = (a, b) => (b > 0 ? `${((1 - a / b) * 100).toFixed(0)}%` : "—");
const who = (t) => {
  if (t.decision?.route === "side") return "Haiku side";
  if (t.decision?.route === "delegate") return t.missedDelegation ? "Sonnet (MISSED delegation)" : "Sonnet → Opus helper";
  return "Sonnet";
};

console.log("turn  router                         router $   opus $    cum router  cum opus  saved");
let cr = 0, co = 0;
const n = Math.max(R.length, O.length);
for (let i = 0; i < n; i++) {
  const r = R[i], o = O[i];
  cr += r?.usd.total ?? 0; co += o?.usd.total ?? 0;
  const both = r && o;
  console.log(
    `${String(i + 1).padStart(4)}  ${(r ? who(r) : "…").padEnd(30)} ${(r ? usd(r.usd.total) : "").padStart(8)}  ${(o ? usd(o.usd.total) : "").padStart(7)}` +
    `   ${usd(cr).padStart(9)}  ${usd(co).padStart(8)}  ${both ? pct(cr, co).padStart(5) : ""}`,
  );
  if ((i + 1) % 10 === 0 && both) console.log(`      ── checkpoint ${i + 1}: router ${usd(cr)} vs opus ${usd(co)} → ${pct(cr, co)} less usage ──`);
}

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
if (R.length) {
  const parts = ["main", "helper", "side", "background"].map((k) => `${k} ${usd(sum(R, (t) => t.usd[k] ?? 0))}`).join(" · ");
  console.log(`\nrouter cost split: ${parts} · classifier ${usd(sum(R, (t) => t.cls?.usd ?? 0))}`);
  console.log(`router routes: ${["main", "delegate", "side"].map((k) => `${k} ×${R.filter((t) => t.decision?.route === k).length}`).join(" · ")} · missed delegations ${R.filter((t) => t.missedDelegation).length}`);
  console.log(`router's own all-Opus estimate: ${usd(sum(R, (t) => t.allOpusUSD))} (measured Opus run: ${usd(co)})`);
}
const lim = (xs) => xs.map((t) => t.limits?.fiveHour).filter((x) => x != null);
const l = [...lim(R), ...lim(O)];
if (l.length) console.log(`5h limit (shared by both runs): ${Math.round(Math.min(...l) * 100)}% → ${Math.round(Math.max(...l) * 100)}%`);
