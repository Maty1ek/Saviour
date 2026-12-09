#!/usr/bin/env node
// After both runs: score each work dir with the hidden check and copy everything the
// dashboard needs into results/<name>/.
// Usage: node collect.mjs <name> <v45-work-dir> <opus-work-dir> ["title"]

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [name, v45, opus, title] = process.argv.slice(2);
if (!name || !v45 || !opus) { console.error("usage: node collect.mjs <name> <v45-dir> <opus-dir> [title]"); process.exit(1); }
const dest = join(here, "results", name);
mkdirSync(dest, { recursive: true });
for (const [mode, dir] of [["v45", resolve(v45)], ["opus", resolve(opus)]]) {
  if (existsSync(dir + ".jsonl")) copyFileSync(dir + ".jsonl", join(dest, `${mode}.jsonl`));
  const r = spawnSync("node", [join(here, "check.mjs"), dir], { encoding: "utf8", timeout: 300_000 });
  writeFileSync(join(dest, `check-${mode}.json`), r.stdout || JSON.stringify({ error: r.stderr }));
  try { const j = JSON.parse(r.stdout); console.log(`${mode}: ${j.passed}/${j.total} hidden checks, npm test ${j.npmTest.pass}/${j.npmTest.tests}`); } catch { console.log(`${mode}: check failed`); }
}
if (title) writeFileSync(join(dest, "title.txt"), title + "\n");
console.log(`saved to ${dest}`);
