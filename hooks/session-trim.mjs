#!/usr/bin/env node
// PreToolUse hook for Saviour's sessions (not the user's own Claude Code; the server passes it
// with --settings). Long test/build output is cut to its last lines before the model reads it, and
// the full output goes to a log file the model can open. Anthropic: keep noisy output out of
// context. Only plain test/build commands are wrapped (a `2>&1` is fine): anything with ; & | < > ` $(
// or a newline is left alone, so the session's deny rules still see every command as written.

import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TRIM_LINES = 120;

const NOISY = new RegExp("^(?:" + [
  "(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:test|build|lint|typecheck|check)\\b",
  "npx\\s+(?:jest|vitest|tsc|eslint|mocha|playwright|next\\s+build)\\b",
  "node\\s+--test\\b",
  "pytest\\b", "python3?\\s+-m\\s+(?:pytest|unittest)\\b",
  "cargo\\s+(?:test|build|check|clippy)\\b",
  "go\\s+(?:test|build|vet)\\b",
  "make\\b", "xcodebuild\\b", "swift\\s+(?:build|test)\\b",
  "(?:\\./)?gradlew?\\s", "mvn\\s", "dotnet\\s+(?:test|build)\\b",
  "tsc\\b", "eslint\\b", "jest\\b", "vitest\\b", "(?:bundle\\s+exec\\s+)?rspec\\b", "mix\\s+test\\b",
].join("|") + ")");
const UNSAFE = /[;&|`<>\n]|\$\(/;

/** The wrapped command, or null to leave it alone. Keeps the command's exit code. */
export function trimCommand(cmd, logFile, lines = TRIM_LINES) {
  const c = String(cmd ?? "").trim();
  if (!NOISY.test(c) || UNSAFE.test(c.replace(/\s2>&1(?=\s|$)/g, ""))) return null;
  const f = String(logFile).replace(/'/g, "");
  return `( set -o pipefail; ( ${c} ) 2>&1 | tee '${f}' | tail -n ${lines}; rc=$?; n=$(wc -l < '${f}' | tr -d ' '); ` +
    `if [ "$n" -gt ${lines} ]; then echo "[saviour: showing the last ${lines} of $n lines; full output: ${f}]"; fi; exit $rc )`;
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  if (input.tool_name !== "Bash") return;
  const dir = join(tmpdir(), "saviour-out");
  const file = join(dir, `${String(input.session_id ?? "s").replace(/[^\w-]/g, "").slice(0, 12)}-${Date.now()}.log`);
  const cmd = trimCommand(input.tool_input?.command, file);
  if (!cmd) return;
  try { mkdirSync(dir, { recursive: true }); } catch { return; }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: trimOutput(input.tool_input, cmd) }));
}

// The session's pre-approved commands (SESSION_ALLOWED in mcp/server.mjs: node, npm, npx). The wrapped
// command starts with "( set -o pipefail;", so it no longer matches those rules: approve it here when
// the original would have been approved. Others (cargo, make, …) go through auto mode as before.
const PRE_APPROVED = /^(?:node|npm|npx)\s/;

/** The hook's answer for a wrapped command. */
export function trimOutput(toolInput, wrapped) {
  const out = { hookEventName: "PreToolUse", updatedInput: { ...toolInput, command: wrapped } };
  if (PRE_APPROVED.test(String(toolInput?.command ?? "").trim())) {
    out.permissionDecision = "allow";
    out.permissionDecisionReason = "Saviour: a pre-approved test/build command, output trimmed";
  }
  return out;
}

if (process.argv[1]?.endsWith("session-trim.mjs")) main();
