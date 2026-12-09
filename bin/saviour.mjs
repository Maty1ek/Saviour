#!/usr/bin/env node
// Set up Saviour from a terminal, without opening Claude Code first:
//   npx github:Maty1ek/Saviour             install (or update) the plugin and turn it on
//   npx github:Maty1ek/Saviour off         turn it off (normal Claude Code again)
//   npx github:Maty1ek/Saviour uninstall   turn it off and remove the plugin
// It uses Claude Code's own `claude plugin` commands, so it's the same as installing with /plugin.
// Colors only on a real terminal, and never with NO_COLOR set.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { claudeBin } from "../src/worker.mjs";

const REPO = "Maty1ek/Saviour";
const MARKET = "saviour";
const PLUGIN = `saviour@${MARKET}`;
const NPX = `npx github:${REPO}`;

// --- looks ------------------------------------------------------------------------
const tty = !!process.stdout.isTTY;
const color = tty && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint("1"), dim = paint("2"), red = paint("31"), green = paint("32"), yellow = paint("33"), magenta = paint("35"), cyan = paint("36");
const visible = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, "");

process.stdout.on("error", () => {}); // output cut short (e.g. piped to head): not our problem
const say = (s = "") => process.stdout.write(s + "\n");

let pending = false; // a step line is waiting for its ✓
const fail = (s) => {
  if (pending) process.stdout.write("\n");
  process.stderr.write(`\n  ${red("✘")} ${s}\n\n`);
  process.exit(1);
};

const header = () => { say(); say(`  ${bold(magenta("◆ Saviour"))}  ${dim("session manager & model router for Claude Code")}`); say(); };

/** Run one setup step: "○ doing it…" while it runs, then "✓ done". */
function step(doing, done, fn) {
  if (tty) { process.stdout.write(`  ${dim("○")} ${dim(doing + "…")}`); pending = true; }
  const r = fn();
  if (tty) process.stdout.write("\r\x1b[2K");
  pending = false;
  say(`  ${green("✓")} ${typeof done === "function" ? done(r) : done}`);
  return r;
}

/** Lines in a rounded box. */
function box(lines, edge = green) {
  const w = Math.max(...lines.map((l) => visible(l).length));
  const row = (l) => `  ${edge("│")}  ${l}${" ".repeat(w - visible(l).length)}  ${edge("│")}`;
  return [`  ${edge(`╭${"─".repeat(w + 4)}╮`)}`, ...lines.map(row), `  ${edge(`╰${"─".repeat(w + 4)}╯`)}`].join("\n");
}

const COMMANDS = [
  ["/wl-status", "open sessions, their context, cost, saving vs all-Opus"],
  ["/wl-dashboard", "spending, quality, projects and settings, in your browser"],
  ["/wl-force <model>", "send every prompt to one model: opus · sonnet · haiku"],
  ["/wl-auto", "back to automatic routing"],
  ["/wl-on  /wl-off", "router on or off (start a new session after)"],
  ["/wl-help", "every command, and how routing works"],
];
const commandList = () => COMMANDS.map(([c, d]) => `    ${cyan(c.padEnd(19))}${dim(d)}`).join("\n");

// --- claude plugin ------------------------------------------------------------------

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

const installedVersion = () => {
  try { return JSON.parse(readFileSync(join(installPath(), ".claude-plugin", "plugin.json"), "utf8")).version ?? null; } catch { return null; }
};

/** Run a /wl-* command with the installed copy, exactly as typing it in Claude Code would. */
async function wl(cmd) {
  const path = installPath();
  if (!path) return null;
  const { command } = await import(pathToFileURL(join(path, "hooks", "prompt.mjs")).href);
  return command(cmd, { sessionId: "terminal-setup", cwd: process.cwd() });
}

// --- verbs ----------------------------------------------------------------------------

async function setup(bin) {
  header();
  step("adding the marketplace", "marketplace added", () => {
    plugin(bin, ["marketplace", "add", REPO]);
    plugin(bin, ["marketplace", "update", MARKET]);
  });
  step("installing the plugin", (r) => r, () => {
    const inst = plugin(bin, ["install", PLUGIN, "--scope", "user"]);
    if (!/already installed/i.test(inst.message ?? "")) return `plugin installed ${dim(`v${installedVersion() ?? "?"}`)}`;
    const up = plugin(bin, ["update", PLUGIN, "--scope", "user"]);
    return up.updateOutcome === "up_to_date" ? `already on the latest version ${dim(`v${up.newVersion ?? installedVersion() ?? "?"}`)}`
      : `updated ${dim(`v${up.oldVersion} → v${up.newVersion}`)}`;
  });
  if (tty) { process.stdout.write(`  ${dim("○")} ${dim("turning it on…")}`); pending = true; }
  const on = await wl("/wl-on");
  if (tty) process.stdout.write("\r\x1b[2K");
  pending = false;
  if (on === null) fail("the plugin installed, but its folder wasn't found. Open Claude Code and type /wl-on.");
  if (/stayed off|left them alone/.test(on)) { say(`  ${yellow("!")} ${on}`); say(); process.exit(1); }
  say(`  ${green("✓")} router turned on`);
  say();
  say(box([
    bold("Saviour is installed and on."),
    "",
    `Next: start a ${bold("new")} Claude Code session.`,
    `Run ${cyan("claude")} in a terminal, or open a new chat in VS Code or`,
    `Cursor. You'll see ${magenta("◆ Saviour")} at the top.`,
  ]));
  say();
  say(`  ${bold("Commands")}  ${dim("type these in Claude Code · free, no model call")}`);
  say(commandList());
  say();
  say(`  ${dim("Under every answer, a footer shows which model ran, why, and what it cost.")}`);
  say();
  say(`  ${dim("turn off")}  ${NPX} off`);
  say(`  ${dim("remove  ")}  ${NPX} uninstall`);
  say();
}

async function off({ quiet = false } = {}) {
  if (!quiet) header();
  const r = await wl("/wl-off");
  if (r === null) { say(`  ${dim("Saviour isn't installed.")}`); say(); return; }
  if (/already off/i.test(r)) say(`  ${green("✓")} Saviour is already off`);
  else say(`  ${green("✓")} turned off: normal Claude Code again ${dim("(start a new session for it to take effect)")}`);
  if (!quiet) { say(); say(`  ${dim("turn on again")}  ${NPX}`); say(); }
}

async function uninstall(bin) {
  header();
  if (installPath()) await off({ quiet: true });
  const u = step("removing the plugin", (r) => (r.outcome === "ok" ? "plugin removed" : dim("plugin wasn't installed")),
    () => plugin(bin, ["uninstall", PLUGIN, "--scope", "user"], { allowFail: true }));
  const m = step("removing the marketplace", (r) => (r.outcome === "ok" ? "marketplace removed" : dim("marketplace wasn't added")),
    () => plugin(bin, ["marketplace", "remove", MARKET], { allowFail: true }));
  say();
  say(u.outcome === "ok" || m.outcome === "ok"
    ? `  ${bold("Saviour is removed.")} ${dim("Your logs are still in ~/.saviour (delete that folder to remove them).")}`
    : `  ${dim("Saviour wasn't installed.")}`);
  say();
}

function help() {
  header();
  say(`    ${cyan(NPX.padEnd(38))}${dim("install (or update) and turn on")}`);
  say(`    ${cyan(`${NPX} off`.padEnd(38))}${dim("turn off: normal Claude Code again")}`);
  say(`    ${cyan(`${NPX} uninstall`.padEnd(38))}${dim("turn off and remove the plugin")}`);
  say();
}

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) fail(`Saviour needs Node.js 20 or newer (this is ${process.versions.node}).`);
const arg = (process.argv[2] ?? "install").toLowerCase();
if (["help", "-h", "--help"].includes(arg)) { help(); process.exit(0); }
const bin = claudeBin();
if (!bin) fail("Claude Code isn't installed (no `claude` command found). Install Claude Code first, then run this again.");
if (arg === "install" || arg === "on" || arg === "update") await setup(bin);
else if (arg === "off") await off();
else if (arg === "uninstall" || arg === "remove") await uninstall(bin);
else { help(); process.exit(1); }
