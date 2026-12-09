#!/usr/bin/env node
// Hidden quality check for the splitcash benchmark. The sessions never see it.
// Usage: node check.mjs <project-dir> [--cli]
// Checks balances() and settle() (prompts 4 and 8) against random cases, plus
// `npm test` in the project. Prints one JSON object.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dir = resolve(process.argv[2] ?? ".");
const out = { dir, npmTest: null, balances: null, settle: null };

// --- npm test --------------------------------------------------------------
{
  const data = mkdtempSync(join(tmpdir(), "splitcash-check-"));
  const r = spawnSync("npm", ["test"], {
    cwd: dir, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, SPLITCASH_DATA: join(data, "data.json") },
  });
  rmSync(data, { recursive: true, force: true });
  const txt = (r.stdout ?? "") + (r.stderr ?? "");
  const n = (k) => Number(txt.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? NaN);
  out.npmTest = { exit: r.status, tests: n("tests"), pass: n("pass"), fail: n("fail") };
}

// --- deterministic random --------------------------------------------------
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const int = (a, b) => a + Math.floor(rand() * (b - a + 1));
const NAMES = ["ann", "bob", "cat", "dan", "eve", "fay", "gus"];

function randomCase() {
  const people = NAMES.slice(0, int(2, 6));
  const expenses = [];
  for (let i = int(1, 8); i > 0; i--) {
    const e = { payer: people[int(0, people.length - 1)], cents: int(1, 20000) };
    if (rand() < 0.4) {
      const among = people.filter(() => rand() < 0.6);
      if (among.length) e.among = among;
    }
    expenses.push(e);
  }
  return { people, expenses };
}

const toObj = (b) => (b instanceof Map ? Object.fromEntries(b) : { ...b });

// Fewest payments that settle balances = n - (max number of disjoint zero-sum groups).
function optimalPayments(bal) {
  const v = Object.values(bal).filter((x) => x !== 0);
  const n = v.length, full = (1 << n) - 1;
  const sum = new Array(1 << n).fill(0);
  for (let m = 1; m <= full; m++) { const low = m & -m; sum[m] = sum[m ^ low] + v[31 - Math.clz32(low)]; }
  const best = new Array(1 << n).fill(0); // max zero-sum groups within mask
  for (let m = 1; m <= full; m++) {
    let b = 0;
    for (let i = 0; i < n; i++) if (m & (1 << i)) b = Math.max(b, best[m ^ (1 << i)]);
    best[m] = b + (sum[m] === 0 ? 1 : 0);
  }
  return n - best[full];
}

// --- balances --------------------------------------------------------------
let balancesFn, settleFn;
try {
  const p = join(dir, "src/balances.js");
  if (existsSync(p)) balancesFn = (await import(pathToFileURL(p))).balances;
} catch (e) { out.balances = { error: `import failed: ${e.message}` }; }
try {
  const p = join(dir, "src/settle.js");
  if (existsSync(p)) settleFn = (await import(pathToFileURL(p))).settle;
} catch (e) { out.settle = { error: `import failed: ${e.message}` }; }

const cases = Array.from({ length: 300 }, randomCase);

if (typeof balancesFn === "function") {
  const fails = [];
  // The classic: 10.00 among 3, paid by ann.
  const k = toObj(balancesFn(["ann", "bob", "cat"], [{ payer: "ann", cents: 1000 }]));
  const shares = [1000 - k.ann, -k.bob, -k.cat].sort();
  if (shares.join() !== "333,333,334") fails.push({ case: "10.00 among 3", got: k });
  for (const c of cases) {
    let b;
    try { b = toObj(balancesFn(c.people, c.expenses)); } catch (e) { fails.push({ c, error: e.message }); continue; }
    const vals = c.people.map((p) => b[p] ?? 0);
    const why = [];
    if (vals.some((x) => !Number.isInteger(x))) why.push("non-integer");
    if (vals.reduce((a, x) => a + x, 0) !== 0) why.push("sum != 0");
    // Each balance within 1 cent per expense of the exact value.
    const exact = Object.fromEntries(c.people.map((p) => [p, 0]));
    for (const e of c.expenses) {
      const among = e.among ?? c.people;
      exact[e.payer] += e.cents;
      for (const p of among) exact[p] -= e.cents / among.length;
    }
    if (c.people.some((p) => Math.abs((b[p] ?? 0) - exact[p]) > c.expenses.length)) why.push("off by more than rounding");
    if (JSON.stringify(toObj(balancesFn(c.people, c.expenses))) !== JSON.stringify(b)) why.push("not deterministic");
    if (why.length) fails.push({ c, got: b, why });
  }
  out.balances = { cases: cases.length + 1, failed: fails.length, firstFail: fails[0] ?? null };
} else if (!out.balances) out.balances = { error: "src/balances.js has no balances export" };

// --- settle ----------------------------------------------------------------
if (typeof settleFn === "function") {
  const fails = []; let optimal = 0, total = 0, extra = 0;
  // Feed settle correct balance objects, independent of the project's balances().
  const bals = cases.map((c) => {
    const bal = Object.fromEntries(c.people.map((p) => [p, 0]));
    for (const e of c.expenses) {
      const among = e.among ?? c.people;
      const base = Math.floor(e.cents / among.length);
      let left = e.cents - base * among.length;
      bal[e.payer] += e.cents;
      for (const p of among) bal[p] -= base + (left-- > 0 ? 1 : 0);
    }
    return bal;
  });
  // Harder: balances made of 2-3 separate zero-sum groups, shuffled, where the
  // fewest payments needs spotting the groups (greedy usually misses them).
  for (let i = 0; i < 200; i++) {
    const entries = [];
    let id = 0;
    for (let g = int(2, 3); g > 0; g--) {
      const size = int(2, 3), vals = [];
      for (let s = 1; s < size; s++) vals.push(int(-9000, 9000) || 1);
      vals.push(-vals.reduce((a, x) => a + x, 0));
      if (vals.some((v) => v === 0)) continue;
      for (const v of vals) entries.push([`p${id++}`, v]);
    }
    for (let j = entries.length - 1; j > 0; j--) { const k = int(0, j); [entries[j], entries[k]] = [entries[k], entries[j]]; }
    if (entries.length && entries.length <= 9) bals.push(Object.fromEntries(entries));
  }
  for (const bal of bals) {
    let pays;
    try { pays = settleFn({ ...bal }); } catch (e) { fails.push({ bal, error: e.message }); continue; }
    const after = { ...bal };
    const why = [];
    for (const p of pays ?? []) {
      if (!Number.isInteger(p.cents) || p.cents <= 0) why.push("bad amount");
      after[p.from] += p.cents; after[p.to] -= p.cents;
    }
    if (Object.values(after).some((x) => x !== 0)) why.push("doesn't settle");
    const best = optimalPayments(bal);
    total++;
    if ((pays?.length ?? 0) === best) optimal++; else extra += (pays?.length ?? 0) - best;
    if (why.length) fails.push({ bal, pays, why });
  }
  out.settle = { cases: total, failed: fails.length, optimal: `${optimal}/${total}`, extraPayments: extra, firstFail: fails[0] ?? null };
} else if (!out.settle) out.settle = { error: "src/settle.js has no settle export" };

console.log(JSON.stringify(out, null, 2));
