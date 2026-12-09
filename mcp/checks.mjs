// Saviour checks: the command that tells whether the project still works (tests, type check or
// build), run by the session Stop hook (hooks/session-check.mjs) after coding turns.
// .saviour/config.json {"check": "..."} overrides the guess; {"check": null} turns it off.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const CHECK_KINDS = ["build", "fix", "tests", "edit", "risky"];
const NPM_DEFAULT_TEST = /no test specified/;

const readJSON = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

/** The project's check command, or null when there's none we trust. */
export function detectCheck(cwd) {
  const cfg = readJSON(join(cwd, ".saviour", "config.json"));
  if (cfg && "check" in cfg) return cfg.check || null;
  const pkg = readJSON(join(cwd, "package.json"));
  if (pkg) {
    const sc = pkg.scripts ?? {};
    if (sc.test && !NPM_DEFAULT_TEST.test(sc.test)) return "npm test";
    if (sc.typecheck) return "npm run typecheck";
    if (existsSync(join(cwd, "tsconfig.json"))) return "npx tsc --noEmit";
    if (sc.build) return "npm run build";
    return null;
  }
  if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test -q";
  if (existsSync(join(cwd, "go.mod"))) return "go test ./...";
  if (existsSync(join(cwd, "pytest.ini")) || existsSync(join(cwd, "pyproject.toml")) && hasPyTests(cwd)) return "python3 -m pytest -q";
  if (existsSync(join(cwd, "Package.swift"))) return "swift build";
  return null;
}

function hasPyTests(cwd) {
  try { return existsSync(join(cwd, "tests")) || readdirSync(cwd).some((f) => /^test_.*\.py$/.test(f)); } catch { return false; }
}

/** The footer's check line, or "" when no check ran. */
export function checkLine(result) {
  if (!result?.cmd) return "";
  if (result.ok) return `check ✓ ${result.cmd}${result.tries ? ` (fixed after ${result.tries} failed run${result.tries === 1 ? "" : "s"})` : ""}`;
  if (result.timedOut) return `check ? ${result.cmd} (timed out, skipped)`;
  if (result.before) return `check ✗ ${result.cmd} (was failing before this prompt)`;
  if (result.gaveUp) return `check ✗ ${result.cmd} (still failing after 2 tries)`;
  return `check ✗ ${result.cmd}`;
}
