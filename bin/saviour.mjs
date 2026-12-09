#!/usr/bin/env node
// Set up Saviour from a terminal, without opening Claude Code first:
//   npx github:Maty1ek/Saviour             install (or update) the plugin and turn it on
//   npx github:Maty1ek/Saviour off         turn it off (normal Claude Code again)
//   npx github:Maty1ek/Saviour uninstall   turn it off and remove the plugin
// It uses Claude Code's own `claude plugin` commands, so it's the same as installing with /plugin.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { claudeBin } from "../src/worker.mjs";
import { COMMANDS } from "../hooks/lib.mjs";

const REPO = "Maty1ek/Saviour";
const MARKET = "saviour";
const PLUGIN = `saviour@${MARKET}`;
const NEW_SESSION = "Start Claude Code: run `claude` in a terminal, or open a new chat in VS Code or Cursor.";

process.stdout.on("error", () => {}); // output cut short (e.g. piped to head): not our problem
const say = (s = "") => process.stdout.write(s + "\n");
const fail = (s) => { process.stderr.write(`✘ ${s}\n`); process.exit(1); };

/** Run `claude plugin …` with --json; returns the parsed result line or fails with its message. */
function plugin(bin, args, { allowFail = false } = {}) {
  const r = spawnSync(bin, ["plugin", ...args, "--json"], { encoding: "utf8", shell: process.platform === "win32" });
  if (r.error) fail(`couldn't run ${bin}: ${r.error.message}`);
  const line = (r.stdout ?? "").trim().split("\n").filter(Boolean).at(-1) ?? "";
  let out = {};
  try { out = JSON.parse(line); } catch { out = { outcome: r.status === 0 ? "ok" : "error", message: (r.stderr || r.stdout || "").trim() }; }
  if (out.outcome !== "ok" && !allowFail) fail(`claude plugin ${args[0]} ${args[1] ?? ""}: ${out.message || "failed"}`);
  return out;
}

/** The installed plugin's folder (user scope), or null. */
function installPath() {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  try {
    const all = JSON.parse(readFileSync(join(dir, "plugins", "installed_plugins.json"), "utf8"));
    const rows = all.plugins?.[PLUGIN] ?? [];
    return (rows.find((r) => r.scope === "user") ?? rows[0])?.installPath ?? null;
  } catch { return null; }
}

/** Run a /wl-* command with the installed copy, exactly as typing it in Claude Code would. */
async function wl(cmd) {
  const path = installPath();
  if (!path) return null;
  const { command } = await import(pathToFileURL(join(path, "hooks", "prompt.mjs")).href);
  return command(cmd, { sessionId: "terminal-setup", cwd: process.cwd() });
}

async function setup(bin) {
  say("◆ Saviour setup");
  say("  adding the marketplace…");
  plugin(bin, ["marketplace", "add", REPO]);
  plugin(bin, ["marketplace", "update", MARKET]);
  say("  installing the plugin…");
  const inst = plugin(bin, ["install", PLUGIN, "--scope", "user"]);
  if (/already installed/i.test(inst.message ?? "")) {
    const up = plugin(bin, ["update", PLUGIN, "--scope", "user"]);
    say(up.updateOutcome === "up_to_date" ? `  already installed, latest version (${up.newVersion ?? "?"})` : `  updated: ${up.oldVersion} → ${up.newVersion}`);
  }
  const on = await wl("/wl-on");
  if (on === null) fail("the plugin installed, but its folder wasn't found. Open Claude Code and type /wl-on.");
  if (/stayed off|left them alone/.test(on)) { say(); say(on); process.exit(1); }
  say("  turned on");
  say();
  say("✔ Saviour is installed and on.");
  say(`  ${NEW_SESSION}`);
  say("  Each prompt goes to the model and effort it needs; the footer under each answer shows which");
  say("  one ran, why, and what it cost.");
  say();
  say("Commands, typed in Claude Code (free, no model call):");
  say(COMMANDS);
  say();
  say(`Turn off: npx github:${REPO} off   ·   remove: npx github:${REPO} uninstall`);
}

async function off() {
  const r = await wl("/wl-off");
  say(r === null ? "Saviour isn't installed." : r.replace(/ \/wl-on turns it on again\.$/, ` To turn it on again: npx github:${REPO}`));
}

async function uninstall(bin) {
  if (installPath()) await off();
  const u = plugin(bin, ["uninstall", PLUGIN, "--scope", "user"], { allowFail: true });
  const m = plugin(bin, ["marketplace", "remove", MARKET], { allowFail: true });
  say(u.outcome === "ok" || m.outcome === "ok" ? "✔ Saviour is removed. Your logs are still in ~/.saviour (delete that folder to remove them)." : "Saviour wasn't installed.");
}

const HELP = `Saviour, a usage-saving model router for Claude Code

  npx github:${REPO}             install (or update) and turn on
  npx github:${REPO} off         turn off: normal Claude Code again
  npx github:${REPO} uninstall   turn off and remove the plugin`;

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) fail(`Saviour needs Node.js 20 or newer (this is ${process.versions.node}).`);
const arg = (process.argv[2] ?? "install").toLowerCase();
if (["help", "-h", "--help"].includes(arg)) { say(HELP); process.exit(0); }
const bin = claudeBin();
if (!bin) fail("Claude Code isn't installed (no `claude` command found). Install Claude Code first, then run this again.");
if (arg === "install" || arg === "on" || arg === "update") await setup(bin);
else if (arg === "off") await off();
else if (arg === "uninstall" || arg === "remove") await uninstall(bin);
else { say(HELP); process.exit(1); }
