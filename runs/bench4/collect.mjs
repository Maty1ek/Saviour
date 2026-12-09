#!/usr/bin/env node
// After both runs: score each project with the hidden check, compare, and save everything to results/<name>/.
// Usage: node collect.mjs <name> <v45-work-dir> <opus-work-dir> ["title"]

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extra = process.argv.includes("--before-rename") ? ["--before-rename"] : [];
const [name, v45, opus, title] = process.argv.slice(2).filter((a) => a !== "--before-rename");
if (!name || !v45 || !opus) { console.error("usage: node collect.mjs <name> <v45-dir> <opus-dir> [title]"); process.exit(1); }
const dest = join(here, "results", name);
mkdirSync(dest, { recursive: true });

const readRows = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const usd = (n) => `$${n.toFixed(2)}`;
const sum = (xs, f) => xs.reduce((s, x) => s + (f(x) || 0), 0);
const oneOf = (want, got) => (Array.isArray(want) ? want.includes(got) : want === got);

const runs = {};
for (const [mode, d] of [["v45", resolve(v45)], ["opus", resolve(opus)]]) {
  const rows = readRows(d + ".jsonl");
  if (existsSync(d + ".jsonl")) copyFileSync(d + ".jsonl", join(dest, `${mode}.jsonl`));
  // Prompt 8's "pay" checks count only when that run got the "pass" branch.
  const branch = rows.find((r) => r.branch)?.branch ?? null;
  const r = spawnSync("node", [join(here, "check.mjs"), d, ...extra, ...(branch === "pass" ? [] : ["--skip", "pay_due_date_and_twice"])], { encoding: "utf8", timeout: 600_000 });
  writeFileSync(join(dest, `check-${mode}.json`), r.stdout || JSON.stringify({ error: r.stderr }));
  let check = null; try { check = JSON.parse(r.stdout); } catch { /* reported below */ }
  runs[mode] = { rows, check, branch };
}

const lines = [];
const row = (label, a, b) => lines.push(`| ${label} | ${a} | ${b} |`);
lines.push(`| | Saviour | plain Opus |`, `|---|---|---|`);
const v = runs.v45, o = runs.opus;
const cost = (x) => sum(x.rows, (r) => r.usd?.total);
row("prompts done", v.rows.length, o.rows.length);
row("cost", usd(cost(v)), usd(cost(o)));
row("hidden checks", v.check ? `${v.check.passed}/${v.check.total} (+${v.check.bonus} bonus)` : "error", o.check ? `${o.check.passed}/${o.check.total} (+${o.check.bonus} bonus)` : "error");
row("their own tests (npm test)", v.check?.npmTest ? `${v.check.npmTest.pass}/${v.check.npmTest.tests}` : "-", o.check?.npmTest ? `${o.check.npmTest.pass}/${o.check.npmTest.tests}` : "-");
row("prompt 8", v.branch === "fail" ? "invoice bug → bug report sent" : "invoice right first time", o.branch === "fail" ? "invoice bug → bug report sent" : "invoice right first time");
row("time", `${Math.round(sum(v.rows, (r) => r.ms) / 60000)} min`, `${Math.round(sum(o.rows, (r) => r.ms) / 60000)} min`);
const relayed = v.rows.filter((r) => r.relayedVerbatim === false).length;
row("answers relayed word for word", `${v.rows.length - relayed}/${v.rows.length}`, "-");
const fh = (x) => x.rows.map((r) => r.fiveHour).filter((n) => typeof n === "number");
const fhs = [...fh(v), ...fh(o)];
if (fhs.length) row("5h limit (both runs together)", `${Math.round(Math.min(...fhs) * 100)}% → ${Math.round(Math.max(...fhs) * 100)}%`, "");

// Router labels vs. the expected ones (the first session turn of each prompt).
const labelRows = v.rows.map((r) => {
  const first = (r.routes ?? []).find((x) => !x.handoff);
  const got = first?.labels ?? null;
  const e = r.expect ?? {};
  return { turn: r.turn, expect: e, got, kindOk: !!got && oneOf(e.kind, got.kind), taskOk: !!got && oneOf(e.task, got.task ?? "same"), corrOk: !!got && !!e.correction === !!got.correction };
});
const pct = (k) => `${labelRows.filter((x) => x[k]).length}/${labelRows.length}`;
lines.push("", `Router labels: kind ${pct("kindOk")}, task ${pct("taskOk")}, correction ${pct("corrOk")}`);
for (const x of labelRows.filter((x) => !(x.kindOk && x.taskOk && x.corrOk))) {
  lines.push(`  #${x.turn}: expected ${JSON.stringify(x.expect)}, got ${JSON.stringify(x.got && { kind: x.got.kind, task: x.got.task, correction: x.got.correction })}`);
}

// What Saviour's features did.
const routes = v.rows.flatMap((r) => (r.routes ?? []).map((x) => ({ ...x, turn: r.turn })));
const turns = routes.filter((x) => !x.handoff);
const count = (f) => routes.filter(f).length;
lines.push("", "saviour features in this run:",
  `  sessions: ${[...new Set(turns.map((x) => x.label ?? x.session))].join(", ")}`,
  `  effort: ${["low", "medium", "high"].map((e) => `${e} ${turns.filter((x) => x.effort === e).length}`).join(", ")}`,
  `  handoffs: ${count((x) => x.handoff)} · rewinds: ${count((x) => x.correction === "rewind")} · fresh restarts: ${count((x) => x.correction === "fresh")}`,
  `  test checks: ${turns.filter((x) => x.check).length} ran, ${turns.filter((x) => x.check?.ok).length} passed, ${turns.filter((x) => x.check?.tries > 0).length} fixed after a failure`,
  `  all-Opus estimate: ${usd(sum(v.rows, (r) => r.opusEst))} (measured plain Opus: ${usd(cost(o))})`);
lines.push("", "Per prompt:", "| # | Saviour | | plain Opus |", "|---|---|---|---|");
for (let n = 1; n <= Math.max(v.rows.length, o.rows.length); n++) {
  const a = v.rows.find((r) => r.turn === n), b = o.rows.find((r) => r.turn === n);
  const who = (a?.routes ?? []).map((x) => `${x.label ?? x.session}${x.effort ? `·${x.effort}` : ""}${x.handoff ? "↻" : ""}${x.correction ? ` (${x.correction})` : ""}`).join(" + ") || (a ? "router" : "-");
  lines.push(`| ${n} | ${a ? usd(a.usd.total) : "-"} | ${who} | ${b ? usd(b.usd.total) : "-"} |`);
}

const report = lines.join("\n");
writeFileSync(join(dest, "summary.md"), (title ? `# ${title}\n\n` : "") + report + "\n");
writeFileSync(join(dest, "summary.json"), JSON.stringify({ labels: labelRows, branches: { v45: v.branch, opus: o.branch } }, null, 1) + "\n");
if (title) writeFileSync(join(dest, "title.txt"), title + "\n");
console.log(report);
console.log(`\nsaved to ${dest}`);
