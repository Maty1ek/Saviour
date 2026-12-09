#!/usr/bin/env node
// Saviour v4.5 MCP server (stdio, JSON-RPC, no dependencies).
//
// The Claude Code main session runs on Haiku (the router). It calls the `send` tool
// with the user's prompt and what the prompt needs (kind, follows, task). The session manager
// (mcp/manager.mjs) picks a session from a pool of long-lived `claude -p` Workers, one
// model each (Haiku, Sonnet or Opus), and the turn's effort, which is set inside the session.
// It reuses an open session or starts a new one, whichever costs least while meeting the
// prompt's quality floor; a new task gets a clean session once the current one holds much
// of other tasks (mcp/tasks.mjs). A session that gets too big hands off to a fresh one.
// The tool result is the session's answer plus a footer, which the router shows word for word.

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "../src/worker.mjs";
import { nameOf, promptTokensOf } from "../src/prices.mjs";
import { HANDOFF_AT, clip, gist, handoffBlock, handoffPrompt, noteFor, opusEstimate, planBlock, takeNotes, workOf } from "./team.mjs";
import { CARRY_MAX_CHARS, FLOOR, KINDS, MAIN_TASK, MAX_OPEN, Manager, evictable, idleHandoffDue } from "./manager.mjs";
import { DEFAULTS, readSettings, resolve, settingNotes } from "./settings.mjs";
import { briefBlock, loadTasks, saveTasks } from "./tasks.mjs";
import { CHECK_KINDS, checkLine, detectCheck } from "./checks.mjs";
import { changedFiles, snapshot } from "./files.mjs";
import { SESSION_SYS } from "../src/costmodel.mjs";

export const MODEL_NAMES = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" };

// Session names from before the pool (an old router prompt, /wl-force state): what they meant.
export const LEGACY = { planner: "plan", builder_sonnet: "build", builder_opus: "risky" };

// Every session gets the same system prompt, so a new session on a model finds it cached.
export const TEAM_NOTE =
  "You are one of several Claude Code sessions working in this project folder for the same user; Saviour passes each of the user's prompts to one of you. " +
  "Other sessions may have changed files since you last looked: Saviour tells you what they did in a <saviour-note> before the prompt. " +
  "If the project has a plan file (PLAN.md), follow it. Otherwise do what the user asks, the way you normally would. Ignore the .saviour folder: it's Saviour's own log, not part of the project." +
  " If a command is denied, only that command is blocked: other commands still work, so keep going and mention what was blocked. Never use sudo, git push, git reset --hard or rm -rf; they are always blocked." +
  " When you change code, run the project's tests or build if it has them, and say what you ran and what it printed (e.g. \"npm test: 42 passed\"), not just that it works.";

// Small built-in tool set: a session start writes ~8k tokens instead of ~30k. Web search and fetch
// for prompts that need docs or current facts.
export const SESSION_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "WebSearch", "WebFetch"];
// Sessions run in Claude Code's auto mode (its safety check approves ordinary
// commands like xcodebuild or mkdir). These are always blocked on top of that.
// Verified 2026-12-05: also caught inside `a && b` and `a | sh`.
export const SESSION_DENY = [
  "Bash(sudo *)", "Bash(git push*)", "Bash(git reset --hard*)",
  "Bash(rm -rf *)", "Bash(rm -fr *)", "Bash(* | sh)", "Bash(* | bash)",
];
// Pre-approved, so they skip auto mode's check (faster).
export const SESSION_ALLOWED = [
  "Read", "Glob", "Grep", "Edit", "Write", "WebSearch", "WebFetch",
  "Bash(node *)", "Bash(npm *)", "Bash(npx *)",
  "Bash(git status*)", "Bash(git diff*)", "Bash(git log*)",
  "Bash(ls)", "Bash(ls *)",
];

export const TOOL = {
  name: "send",
  description:
    "Send the user's prompt to a Saviour session and return its answer. Saviour picks the session (model and effort) from what the prompt needs. " +
    "Pass the user's prompt exactly as they wrote it, with nothing added. Show the returned answer to the user word for word, " +
    "keeping its first person (\"I fixed…\") as is: never retell it as \"the session fixed…\". " +
    "Do not summarize, shorten or comment on it. Do not repeat the footer block: Saviour shows it to the user itself. " +
    "If the result says the user already sees the answer, reply with only the short line it gives.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "The user's prompt, verbatim. Nothing added." },
      kind: { type: "string", enum: KINDS.filter((k) => k !== "question"),
        description: "explain = question about the project or conversation; status = where are we; edit = mechanical change (rename, typo, docs wording); tests = write or fix tests; fix = ordinary bug fix; build = implement a feature or plan step; plan = plan, design, architecture, change a plan; review = review code or a plan, no changes; risky = concurrency, security/auth, payment or refund logic, data loss, or redoing work a session got wrong; research = needs the web (docs, versions, comparisons)" },
      correction: { type: "boolean", description: "true if the prompt says the last answer or change didn't work or was wrong (\"still broken\", \"that's wrong\", \"no, I meant…\", \"undo that\")" },
      follows: { type: "boolean", description: "true if the prompt builds on the last answer (\"fix those\", \"build it\", \"why?\", \"ok go\")" },
      task: { type: "string", enum: ["same", "new", "back"], description: "same = continues the current task (the footer's \"task\"); new = a different feature, bug or area; back = returns to an earlier task. When unsure: same." },
      task_name: { type: "string", description: "For new or back: the task's short name, 1-4 words (e.g. \"login page\", \"stripe fees\"). For back, use a name from the tasks list." },
      why: { type: "string", description: "In at most 6 words, why this kind, e.g. 'payment logic, risky'." },
      force: { type: "string", enum: Object.keys(MODEL_NAMES), description: "Only when a <router> line says the user forced a model." },
    },
    required: ["prompt", "kind", "why"],
  },
};

const HOME = process.env.SAVIOUR_HOME ?? join(homedir(), ".saviour");
export const SLIM_REPLY = "↓";
const HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..", "hooks");

/**
 * Hooks for a Saviour session (never the user's own Claude Code): long test/build output is
 * trimmed; with a control file, the project's check runs before the session answers a coding turn.
 */
export function sessionSettings(ctlFile = null) {
  return { hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node "${join(HOOKS, "session-trim.mjs")}"` }] }],
    ...(ctlFile ? { Stop: [{ hooks: [{ type: "command", command: `node "${join(HOOKS, "session-check.mjs")}" "${ctlFile}"`, timeout: 300 }] }] } : {}),
  } };
}

const usd = (n) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`);
const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** A path as the user wants to read it: relative inside the project, ~ outside, "memory/…" for Claude Code's memory. */
export function shortPath(f, cwd) {
  if (!f || !isAbsolute(f)) return f;
  const rel = relative(cwd, f);
  if (!rel.startsWith("..")) return rel;
  const mem = f.match(/\/\.claude\/projects\/[^/]+\/(memory\/.+)$/);
  if (mem) return mem[1];
  const home = homedir();
  return f.startsWith(home + "/") ? "~" + f.slice(home.length) : f;
}

function toolMessage(name, input = {}, cwd) {
  const f = input.file_path ?? input.notebook_path ?? input.path;
  if (f) return `${name} ${shortPath(f, cwd)}`;
  if (input.command) return `${name} ${String(input.command).split("\n")[0].slice(0, 60)}`;
  if (input.pattern) return `${name} ${input.pattern}`;
  return name;
}

/** Context after a turn: the last main call's prompt plus its output. */
export function contextOf(mainCalls = []) {
  const last = mainCalls.at(-1);
  return last ? promptTokensOf(last.usage ?? {}) + (last.usage?.output_tokens || 0) : 0;
}

/** Cache use of a turn's main calls: tokens read from cache, written to it, and sent uncached. */
export function cacheOf(mainCalls = []) {
  let read = 0, write = 0, input = 0;
  for (const c of mainCalls) { read += c.usage?.cache_read_input_tokens || 0; write += c.usage?.cache_creation_input_tokens || 0; input += c.usage?.input_tokens || 0; }
  return { read, write, input };
}

/**
 * Files a turn changed, as the user reads them: those its Edit/Write calls name, plus `onDisk`,
 * the project files whose size or mtime changed during the turn (edits made through Bash).
 */
export function editedFiles(r, cwd, onDisk = []) {
  return [...new Set([...(r.tools ?? [])
    .filter((t) => ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(t.name))
    .map((t) => shortPath(t.input?.file_path ?? t.input?.notebook_path, cwd))
    .filter(Boolean), ...onDisk])];
}

export function footer({ label, expected, r, ctx, cwd, why, opusUSD, decision, check = "", files = editedFiles(r, cwd) }) {
  const ran = r.answeredBy?.length ? r.answeredBy.map(nameOf).join("+") : nameOf(expected);
  const parts = [`─ ${label} (${ran})`, ...(decision ? [decision] : why ? [String(why).slice(0, 60)] : []), `${r.numCalls} call${r.numCalls === 1 ? "" : "s"}`,
    `${Math.round((r.durationMs || 0) / 1000)}s`, usd(r.costUSD || 0),
    ...(opusUSD != null ? [`all-Opus est. ${usd(opusUSD)}`] : []), `context ${kTok(ctx)}`];
  const lines = [parts.join(" · ")];
  if (files.length) lines.push(`  files: ${files.join(", ")}`);
  if (check) lines.push(`  ${check}`);
  if (r.denials?.length) lines.push(`  blocked: ${r.denials.map((d) => `${d.tool_name}${d.tool_input?.command ? `(${String(d.tool_input.command).slice(0, 60)})` : ""}`).join(", ")}`);
  const wrong = (r.answeredBy ?? []).filter((m) => !m.includes(expected));
  if (wrong.length) lines.push(`  ⚠ expected ${nameOf(expected)}, got ${wrong.map(nameOf).join(", ")}`);
  return lines.join("\n");
}

/** Live status file for this folder + server process (read by /wl-status and the status line). */
export const liveDir = () => join(HOME, "v45", "live");
export const liveKey = (cwd) => createHash("sha1").update(cwd).digest("hex").slice(0, 12);

/**
 * @param {object} o
 * @param {(msg:object)=>void} o.write          send one JSON-RPC message to the client
 * @param {string} [o.cwd]
 * @param {(spec:object)=>object} [o.makeWorker] inject workers (tests); spec = {model, effort, label, note}
 * @param {(row:object)=>void} [o.log]
 * @param {string|null} [o.learnFile]           where the manager keeps the work it measured (null: memory only)
 * @param {()=>number} [o.now]
 */
/**
 * @param {string|null} [o.taskDir]   where tasks.json and progress.md go (the project's .saviour; null: memory only)
 * @param {()=>object} [o.settings]   the user's settings (mcp/settings.mjs), read on every prompt; default: the defaults.
 *                                    The stdio entry reads ~/.saviour/v45/settings.json (the dashboard writes it).
 * @param {(()=>string)|null} [o.builder] the model that writes code, overriding the settings (tests and benchmarks)
 * @param {()=>object} [o.state]      {relay, checks} overriding the settings (tests)
 * @param {string|null} [o.ctlDir]    where session check control files go (null: no checks)
 * @param {(cwd:string)=>Map|null} [o.snap] snapshot of the project's files (tests inject one)
 */
export function createServer({ write, cwd = process.cwd(), makeWorker, log, live, handoffAt = HANDOFF_AT, saveHandoff, learnFile = null, now = Date.now, taskDir = null, settings = () => DEFAULTS, builder = null, state = () => ({}), ctlDir = null, snap = snapshot } = {}) {
  const defaultConf = resolve(DEFAULTS, { cap: handoffAt });
  makeWorker ??= (spec) => new Worker({
    cwd, model: spec.model, effort: spec.effort ?? null, tools: SESSION_TOOLS, allowedTools: SESSION_ALLOWED, appendSystemPrompt: spec.note,
    permissionMode: "auto", disallowedTools: SESSION_DENY, settings: sessionSettings(spec.ctl), resume: spec.resume ?? null,
  });
  log ??= (row) => { try { mkdirSync(HOME, { recursive: true }); appendFileSync(join(HOME, "turns.jsonl"), JSON.stringify(row) + "\n"); } catch { /* logging is best effort */ } };

  const liveFile = join(liveDir(), `${liveKey(cwd)}-${process.pid}.json`);
  live ??= (snapshot) => {
    try { mkdirSync(liveDir(), { recursive: true }); writeFileSync(liveFile, JSON.stringify(snapshot) + "\n"); } catch { /* best effort */ }
  };
  saveHandoff ??= (name, text) => {
    const dir = join(HOME, "v45", "handoffs", liveKey(cwd));
    const file = join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
    try { mkdirSync(dir, { recursive: true }); writeFileSync(file, text.trim() + "\n"); return file; } catch { return null; }
  };
  let learned = {};
  if (learnFile) { try { learned = JSON.parse(readFileSync(learnFile, "utf8")); } catch { /* first run */ } }
  const manager = new Manager({ learned, cap: handoffAt });
  const tasks = loadTasks(taskDir);
  if (tasks.current) manager.task = tasks.current;
  const saveLearned = () => {
    if (!learnFile) return;
    try { mkdirSync(dirname(learnFile), { recursive: true }); writeFileSync(learnFile, JSON.stringify(manager.learned, null, 1) + "\n"); } catch { /* best effort */ }
  };

  const pool = new Map();       // id -> session {id, n, label, model, effort (current), worker, turns, usd, ctx, lastAt, seen, noteIdx, busy, task, tasks, sid, history, ctl}
  const totals = {};            // id -> { label, model, turns, usd, ctx, lastAt, task, handoffs, rewinds, read, write, input } (kept after a session closes)
  const noteLog = [];           // sync notes, {from, task, files, text}; each session reads from its noteIdx on
  const handoffs = new Map();   // "task|model" -> handoff text for the next new session on that task and model
  const handing = new Map();    // id -> promise of a handoff in progress
  const counts = {};            // model -> sessions started (for ids and #2 labels)
  const inflight = new Map();   // JSON-RPC request id -> session id
  const cancelled = new Set();  // JSON-RPC ids the client cancelled (their answer is never shown)
  let cfCtx = null;             // context of the imagined single Opus session
  let checkBaseline = null;     // signature of the project's last check failure (shared: a failure one session saw was there before for all)
  let last = null;              // {id, label, text, task, kind, prompt, files, uuid} of the last answer (carried on a follow-up, rewound on a correction)
  const plans = new Map();      // task -> {label, parts: [plan, ...updates]}: its latest plan, given to every session on it once

  const publish = () => live({
    cwd, pid: process.pid, updated: new Date().toISOString(),
    sessions: Object.fromEntries(Object.entries(totals).map(([id, t]) => [id, {
      ...t, open: pool.has(id), busy: !!pool.get(id)?.busy || handing.has(id),
    }])),
  });

  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });
  const toolError = (id, text) => reply(id, { content: [{ type: "text", text }], isError: true });

  function closeSession(s) {
    if (pool.get(s.id) === s) pool.delete(s.id);
    s.worker.close?.().catch?.(() => {});
  }

  const hkey = (task, model) => `${task}|${model}`;

  const ctlFor = (id) => (ctlDir ? join(ctlDir, `${liveKey(cwd)}-${process.pid}-${id}.json`) : null);
  const writeCtl = (s, ctl) => { if (!s.ctl) return; try { mkdirSync(dirname(s.ctl), { recursive: true }); writeFileSync(s.ctl, JSON.stringify(ctl)); } catch { /* best effort */ } };
  const readCtl = (s) => { try { return s.ctl ? JSON.parse(readFileSync(s.ctl, "utf8")) : null; } catch { return null; } };

  // A worker's exit drops its session, unless the session has moved on to another worker (a rewind).
  function attach(s, worker) {
    s.worker = worker;
    worker.on?.("exit", () => { if (pool.get(s.id) === s && s.worker === worker) pool.delete(s.id); });
    worker.start();
  }

  function openSession(spec, task, effort) {
    const n = (counts[spec.model] = (counts[spec.model] ?? 0) + 1);
    const id = `${spec.model}-${n}`;
    const label = MODEL_NAMES[spec.model] + (n > 1 ? ` #${n}` : "");
    while (pool.size >= MAX_OPEN) { const v = evictable([...pool.values()]); if (!v) break; closeSession(v); }
    const ctl = ctlFor(id);
    // A session that takes over through a handoff already knows its predecessor's turns.
    // A new one without a handoff reads the files itself, so it skips older sync notes.
    const h = handoffs.get(hkey(task, spec.model));
    const s = { id, n, label, model: spec.model, effort, worker: null, turns: 0, usd: 0, ctx: 0, lastAt: now(), seen: 0,
      noteIdx: h?.noteIdx ?? noteLog.length, prev: h?.from ?? null, fresh: true, task, tasks: {}, sid: null, history: [], ctl };
    writeCtl(s, { active: false });
    attach(s, makeWorker({ model: spec.model, effort, label, note: TEAM_NOTE, ctl }));
    pool.set(id, s);
    totals[id] ??= { label, model: spec.model, turns: 0, usd: 0, ctx: 0 };
    return s;
  }

  /**
   * Take the failed last turn out of a session's context (Anthropic: rewind instead of piling on
   * corrections). The conversation restarts from the end of the turn before it (`--resume-session-at`,
   * as a fork, which keeps the cached prefix); files stay as they are on disk.
   * What came with the failed prompt (sync notes, the plan, the check note) left the context with
   * it, so the session's record of what it was told goes back to the turn before too, and those
   * come again with the retry. Not a plan the failed turn wrote: that's what the user rejected.
   * Returns the failed turn's history entry (its `carry` is the carried answer it got, which the
   * retry gets again), or null when the session can't be rewound (its first turn: open a fresh one).
   */
  function rewind(s) {
    const prev = s.history.at(-2);
    if (!prev?.uuid || !s.sid) return null;
    const old = s.worker;
    attach(s, makeWorker({ model: s.model, effort: s.effort, label: s.label, note: TEAM_NOTE, ctl: s.ctl, resume: { id: s.sid, at: prev.uuid, fork: true } }));
    old.close?.().catch?.(() => {});
    const failed = s.history.pop();
    s.ctx = prev.ctx; s.tasks = { ...prev.tasks }; s.seenBy = { ...prev.seenBy };
    s.noteIdx = prev.noteIdx; s.checkTold = prev.checkTold;
    if (!failed.wrotePlan) s.planSeq = prev.planSeq;
    manager.added -= failed.add ?? 0;
    if (failed.task) manager.addedBy[failed.task] = Math.max(0, (manager.addedBy[failed.task] ?? 0) - (failed.add ?? 0));
    s.rewinds = (s.rewinds ?? 0) + 1;
    const t = totals[s.id]; if (t) { t.ctx = s.ctx; t.rewinds = (t.rewinds ?? 0) + 1; }
    return failed;
  }

  /** The note in front of a retried prompt: what was asked, and that its file changes are still there. */
  const retryBlock = (l) => [
    "<saviour-retry>",
    `Your last attempt at the request below didn't work for the user, so Saviour took it out of your context. ${l.files?.length ? `Its file changes are still on disk (${l.files.join(", ")}): re-read those files before you change anything.` : "It didn't change any files."} Find the real cause before you change code.`,
    `The request: "${clip(l.prompt, 1500)}"`,
    "</saviour-retry>",
  ].join("\n");

  const strikesBlock = () => [
    "<saviour-strikes>",
    "The last two attempts in this task didn't work for the user (the brief above marks the prompts where they said so). You're a fresh session so those attempts don't steer you: re-read the code, find the real cause, then fix it.",
    "</saviour-strikes>",
  ].join("\n");

  async function send(id, args = {}, progressToken) {
    if (args.session && !LEGACY[args.session] && !args.kind) return toolError(id, `Unknown session "${args.session}". Pass kind instead (${KINDS.join(", ")}).`);
    const kind = FLOOR[args.kind] ? args.kind : LEGACY[args.session] ?? "build";
    const force = MODEL_NAMES[args.force] ? args.force : null;
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return toolError(id, "Empty prompt.");
    let step = 0;
    const progress = (message) => {
      if (progressToken === undefined) return;
      write({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++step, message } });
    };
    // The user's settings, read on every prompt (a small file; defaults when missing or broken).
    let conf;
    try { conf = resolve(settings(), { cap: handoffAt }); } catch { conf = defaultConf; }
    const st = { relay: conf.relay, checks: conf.checks, ...state() };
    manager.configure(conf, { builder: builder?.() ?? null, capNote: conf.handoffAt !== defaultConf.handoffAt ? " (your setting)" : "" });

    // Which task: the router's label, resolved against the task registry.
    const { task } = tasks.resolve(["same", "new", "back"].includes(args.task) ? args.task : "same", args.task_name);
    // A correction of the last answer, in the same task: rewind it, or after two, start fresh.
    const correction = !!args.correction && !!last && last.task === task.name;
    const strike = correction ? (task.strikes ?? 0) + 1 : 0;

    let s = null, effort, reason, retry = "", predicted = null, retryCarry = "", routed = false;
    const failedIn = correction ? pool.get(last.id) : null;
    if (correction && strike >= 2) {
      // Two strikes (Anthropic: after two failed corrections, start clean with a better prompt).
      const model = force ?? "opus";
      effort = "high";
      s = openSession({ model }, task.name, effort);
      reason = `second correction in a row: a fresh ${MODEL_NAMES[model]} session that sees what went wrong, not the failed attempts`;
      retry = strikesBlock();
    } else if (correction && failedIn && !failedIn.busy && !handing.has(failedIn.id) && failedIn.history.at(-1)?.uuid === last.uuid && (!force || failedIn.model === force)) {
      const was = manager.effortFor(last.kind);
      effort = was === "low" ? "medium" : was;
      const failed = rewind(failedIn);
      if (failed) {
        s = failedIn;
        retryCarry = failed.carry ?? "";
        reason = "correction: the failed attempt was taken out of the session's context; it retries with what you said";
      } else {
        s = openSession({ model: failedIn.model }, task.name, effort);
        reason = `correction: a fresh ${MODEL_NAMES[failedIn.model]} session retries without the failed attempt`;
      }
      progress(`${s.label} · ${reason}`);
      retry = retryBlock(last);
    } else {
      // A review goes to a session that didn't write this task's code (a fresh reviewer).
      const avoid = kind === "review" ? task.writers.filter((w) => pool.has(w)) : [];
      const choose = () => manager.choose([...pool.values()].map((x) => (handing.has(x.id) ? { ...x, busy: true, ref: x } : x)),
        { kind, follows: !!args.follows, force, now: now(), task: task.name, briefed: task.turns > 0, avoid });
      let d = choose();
      // The session that fits is writing its handoff: wait, so the fresh one starts with it.
      const waiting = !d.session && [...handing.keys()].map((sid) => pool.get(sid)).find((h) => h && h.model === d.spec.model && (h.task ?? MAIN_TASK) === task.name);
      if (waiting) {
        progress(`${waiting.label} · finishing its handoff to a fresh session`);
        await handing.get(waiting.id);
        d = choose();
      }
      // A new session takes over from an open one like it: the old one writes a handoff first,
      // steered by the prompt the new one is about to get.
      if (!d.session && d.replaces) {
        const old = d.replaces;
        progress(`${old.label} · writing a handoff for a fresh session`);
        await startHandoff(old, d.reason.replace(/^new [^:]+: /, ""), `The first prompt it will get is: "${clip(prompt, 400)}". Make sure the notes cover what that needs.`);
        if (pool.get(old.id) === old) d = { ...d, session: old, reason: "stayed: the handoff failed" };
      }
      effort = d.effort;
      s = d.session ? (d.session.ref ?? d.session) : openSession(d.spec, task.name, effort);
      reason = d.reason;
      predicted = d.usd;
      routed = true;
    }
    // A non-default setting that changed this turn's choice is named in the footer (not when forced).
    const hasCheck = !!s.ctl && CHECK_KINDS.includes(kind);
    const yours = routed && !force ? settingNotes(conf, defaultConf, kind, { model: s.model, effort }) : [];
    if (hasCheck && !st.checks && defaultConf.checks && detectCheck(cwd)) yours.push("no check (your setting)");
    const shown = `${MODEL_NAMES[s.model]}·${effort}${s.n > 1 ? ` #${s.n}` : ""}`;
    const decision = `task ${task.name} · ${kind}${force ? ` (forced ${MODEL_NAMES[force]})` : ""} · ${reason}${yours.length ? ` · ${yours.join(" · ")}` : ""}`;

    s.busy = true;
    inflight.set(id, s.id);
    publish();
    progress(`→ ${shown} · ${decision}`);
    // What the session gets: a handoff (a new session after a handoff) or the task's brief (a
    // session new to a task with history), the task's plan once, sync notes that matter for
    // this task, the answer it follows up on (if another session wrote it), a retry note after
    // a correction, the prompt as typed.
    const handoff = s.fresh ? handoffs.get(hkey(task.name, s.model)) : null;
    const mine = new Set(task.files);
    const note = takeNotes(noteLog.slice(s.noteIdx)
      .filter((n) => n.from !== s.id && n.from !== s.prev && (n.task === task.name || n.files?.some((f) => mine.has(f))))
      .map((n) => n.text));
    const carry = args.follows && !correction && last && last.id !== s.id
      ? `<saviour-previous-answer>\nThe user's prompt follows up on this answer, written by another session of your team (${last.label}):\n\n${last.text.slice(0, CARRY_MAX_CHARS)}${last.text.length > CARRY_MAX_CHARS ? "\n[…cut]" : ""}\n</saviour-previous-answer>`
      : retryCarry;   // a retry gets again the answer its failed attempt followed up on
    const plan = plans.get(task.name);
    const planText = plan && manager.planLoad(s, !!carry, task.name) > 0 ? planBlock(plan.label, plan.parts) : "";
    // The brief leaves out the last answer when the plan block or the carried answer already has it.
    const lastShown = !!carry || (!!planText && String(plan.parts.at(-1) ?? "").startsWith(task.lastAnswer));
    const brief = !handoff && task.turns > 0 && !(task.name in (s.tasks ?? {})) ? briefBlock(task, { last: !lastShown }) : "";
    // Coding turns: the project's check runs before the session answers (session Stop hook).
    // The session hears the command once, so it knows the project has one and can report on it.
    const check = hasCheck && st.checks ? detectCheck(cwd) : null;
    const checkNote = check && s.checkTold !== check ? `<saviour-check>This project's check is \`${check}\`. Saviour runs it when you finish a coding prompt and shows you any failure.</saviour-check>` : "";
    const text = [handoff ? handoffBlock(handoff.label, handoff.text) : brief, planText, note, carry, retry, checkNote, prompt].filter(Boolean).join("\n\n");
    writeCtl(s, check ? { active: true, check, blocks: 0, maxBlocks: 2, timeoutMs: 180_000, baseline: checkBaseline } : { active: false });
    try {
      // Effort is per turn, set inside the running session (keeps its cache).
      if (s.effort !== effort) {
        try { await s.worker.setEffort?.(effort); s.effort = effort; } catch { /* keep going at the session's effort */ }
      }
      const before = snap(cwd);
      const r = await s.worker.ask(text, { onTool: (n, input) => progress(`${shown} · ${toolMessage(n, input, cwd)}`) });
      // Files the turn changed: from the disk (Bash edits too), plus Edit/Write calls outside the project.
      const files = editedFiles(r, cwd, changedFiles(before, snap(cwd)));
      if (handoff) handoffs.delete(hkey(task.name, s.model));
      // The turn's work: how much the context grew. Not the cache writes, which also count a
      // new session's system prompt and a full rewrite after the cache expired.
      const ctxBefore = s.fresh ? SESSION_SYS : s.ctx;
      s.fresh = false;
      s.noteIdx = noteLog.length;
      const ctx = contextOf(r.mainCalls);
      const work = { ...workOf(r.mainCalls), add: r.mainCalls?.length ? Math.max(0, ctx - ctxBefore) : 0 };
      const loadTok = Math.round((text.length - prompt.length) / 4);
      s.ctx = ctx; s.lastAt = now();
      const rec = manager.record(s, kind, work, loadTok, now(), { task: task.name, effort: s.effort });
      saveLearned();
      if (r.sessionId) s.sid = r.sessionId;
      if (check) s.checkTold = check;
      // What the session holds after this turn, so a rewind can go back to it.
      s.history.push({ uuid: r.lastUuid ?? null, ctx, tasks: { ...s.tasks }, add: work.add, task: task.name,
        noteIdx: s.noteIdx, planSeq: s.planSeq, checkTold: s.checkTold, seenBy: { ...s.seenBy }, carry, wrotePlan: !!rec.plan });
      if (s.history.length > 6) s.history.shift();
      const checked = check ? readCtl(s)?.result ?? null : null;
      if (checked) checkBaseline = checked.ok ? null : checked.timedOut ? checkBaseline : checked.sig ?? checkBaseline;
      const est = opusEstimate(work, cfCtx);
      cfCtx = est.cfCtx;
      s.turns++; s.usd += r.costUSD || 0;
      const cache = cacheOf(r.mainCalls);
      const t = (totals[s.id] ??= { label: s.label, model: s.model, turns: 0, usd: 0, ctx: 0 });
      t.turns++; t.usd += r.costUSD || 0; t.ctx = ctx; t.lastAt = new Date().toISOString(); t.task = task.name;
      t.read = (t.read ?? 0) + cache.read; t.write = (t.write ?? 0) + cache.write; t.input = (t.input ?? 0) + cache.input;
      const foot = footer({ label: shown, expected: s.model, r, ctx, cwd, why: args.why, opusUSD: est.usd, decision, check: checkLine(checked), files });
      const body = (r.text || "(no text answer)").trimEnd();
      log({ footer: foot, why: args.why ?? null, need: kind, follows: !!args.follows, labels: { kind: args.kind ?? null, task: args.task ?? null, taskName: args.task_name ?? null, correction: !!args.correction, follows: !!args.follows }, decision: reason, predictedUSD: predicted, ...(force ? { force } : {}),
        at: new Date().toISOString(), kind: "v45-session", cwd, session: s.id, label: s.label, effort: s.effort, task: task.name, model: r.answeredBy,
        usd: r.costUSD || 0, opusUSD: est.usd, ctx, calls: r.numCalls, ms: r.durationMs, denials: r.denials?.length ?? 0,
        work, cache, usageByModel: r.usageByModel, prompt: prompt.slice(0, 200), relay: st.relay,
        quality: conf.settings.quality, preset: conf.name, ...(yours.length ? { yours } : {}),
        ...(correction ? { correction: strike >= 2 ? "fresh" : "rewind" } : {}), ...(checked ? { check: checked } : {}),
        answer: body.slice(0, 50_000), ...(cancelled.has(id) ? { cancelled: true } : {}),
      });
      noteLog.push({ from: s.id, task: task.name, files, text: noteFor({ label: s.label, prompt, r, files }) });
      last = { id: s.id, label: s.label, text: body, task: task.name, kind, files, uuid: r.lastUuid ?? null,
        // A retry keeps the original request, so a second correction knows what was asked.
        prompt: correction && last?.prompt ? last.prompt : prompt };
      if (rec.plan === "replace") plans.set(task.name, { label: s.label, parts: [body] });
      else if (rec.plan === "append") plans.get(task.name)?.parts.push(body);
      tasks.record(task, { sessionId: s.id, label: s.label, kind, prompt, files, answer: body, isError: !!r.isError, correction });
      saveTasks(taskDir, tasks);
      // The manager decides whether this session should hand off now (in the background).
      if (!r.isError && !cancelled.has(id)) s.handoffDue = manager.refreshDue(s, kind, now());
      // The footer goes in its own block: the Stop hook shows it to the user, so Haiku
      // doesn't have to copy it (in the first real run it dropped a line of it).
      // Slim relay: the Stop hook shows the answer too, and the router keeps only a gist.
      const names = tasks.names();
      const forRouter = st.relay === "slim"
        ? `[saviour: the user already sees this answer in full; Saviour shows it under your reply. Reply with only: ${SLIM_REPLY}]\nGist, for labeling the next prompt: ${gist(body, 500)}`
        : body;
      reply(id, {
        content: [
          { type: "text", text: forRouter },
          { type: "text", text: `[Saviour footer, shown to the user automatically. Do not repeat it.${st.relay === "slim" ? "" : " Show the answer above word for word, keeping its \"I\" as is."}]\n${foot}\n[current task: ${task.name}${names.length > 1 ? `; tasks: ${names.join(", ")}` : ""}]` },
        ],
        isError: !!r.isError,
      });
    } catch (err) {
      toolError(id, `${s.label} failed: ${err.message}`);
    } finally {
      s.busy = false;
      inflight.delete(id);
      cancelled.delete(id);
      if (s.handoffDue) { const why = s.handoffDue; s.handoffDue = null; startHandoff(s, why); }
      publish();
    }
  }

  /**
   * The session got big or went idle: it writes a handoff (its cache is warm, so this is cheap),
   * then it closes, and the next new session on its task and model starts with the handoff in
   * front. The notes are also kept with the task, for a later session on any model.
   * Runs after the answer went out (the manager saw it coming), before a prompt when the
   * manager picks a fresh session to replace an open one, or when the session has been idle
   * for 50 minutes (before its cache expires).
   * @param {string} [next] what comes next, to steer the notes
   */
  function startHandoff(s, why = "", next = "") {
    const before = s.ctx;
    // The handoff turn writes notes, not code: the project's check must not run on it.
    writeCtl(s, { active: false });
    const p = (async () => {
      try {
        const r = await s.worker.ask(handoffPrompt(s.label, before, next));
        const text = (r.text || "").trim();
        if (r.isError || text.length < 200) throw new Error(r.isError ? "the handoff turn failed" : "the handoff was too short");
        const file = saveHandoff(s.id, text);
        const taskName = s.task ?? MAIN_TASK;
        handoffs.set(hkey(taskName, s.model), { text, label: s.label, from: s.id, noteIdx: noteLog.length });
        const tk = tasks.all.get(taskName);
        if (tk) { tasks.setHandoff(tk, { text, label: s.label }); saveTasks(taskDir, tasks); }
        closeSession(s);
        const t = (totals[s.id] ??= { label: s.label, model: s.model, turns: 0, usd: 0, ctx: 0 });
        t.usd += r.costUSD || 0; t.ctx = 0; t.handoffs = (t.handoffs || 0) + 1;
        log({ footer: `↻ ${s.label} handed off (${kTok(before)} → fresh session${why ? `: ${why}` : ""}) · ${usd(r.costUSD || 0)}${file ? ` · notes: ${shortPath(file, cwd)}` : ""}`,
          at: new Date().toISOString(), kind: "v45-session", handoff: true, why: why || null, cwd, session: s.id, label: s.label, task: taskName, model: r.answeredBy,
          usd: r.costUSD || 0, opusUSD: 0, ctx: before, calls: r.numCalls, ms: r.durationMs, file });
      } catch (err) {
        // Keep the old session; the next big turn tries again.
        log({ footer: `⚠ ${s.label} handoff failed (${err.message}); the session keeps going`, at: new Date().toISOString(),
          kind: "v45-session", handoff: true, failed: true, cwd, session: s.id, label: s.label, usd: 0, opusUSD: 0 });
      } finally {
        handing.delete(s.id);
        publish();
      }
    })();
    handing.set(s.id, p);
    return p;
  }

  /** Every minute: a big session idle for 50 minutes writes its handoff before its cache expires. */
  function tick() {
    const t = now();
    for (const s of [...pool.values()]) {
      if (handing.has(s.id) || !idleHandoffDue(s, t)) continue;
      startHandoff(s, "idle 50 min, notes written before its cache expires",
        "The user has been away for a while and may come back to this task later: make the notes enough to continue it from a cold start.");
    }
  }

  function handle(msg) {
    const { id, method, params = {} } = msg ?? {};
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "saviour", version: "0.2.1" },
        });
      case "notifications/initialized":
        return;
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: [TOOL] });
      case "tools/call":
        if (params.name !== TOOL.name) return fail(id, -32602, `Unknown tool ${params.name}`);
        return send(id, params.arguments, params._meta?.progressToken);
      case "notifications/cancelled": {
        const sid = inflight.get(params.requestId);
        if (sid) { cancelled.add(params.requestId); pool.get(sid)?.worker.interrupt(); }
        return;
      }
      default:
        if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
    }
  }

  const close = () => {
    try { rmSync(liveFile, { force: true }); } catch { /* ignore */ }
    return Promise.all([...pool.values()].map((s) => s.worker.close?.().catch(() => {})));
  };
  return { handle, close, tick, pool, noteLog, handoffs, handing, manager, totals, tasks, estimate: () => cfCtx };
}

// --- stdio entry point --------------------------------------------------------
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const write = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const cwd = process.env.SAVIOUR_CWD ?? process.cwd();
  const server = createServer({ write, cwd, learnFile: join(HOME, "v45", "work.json"), taskDir: join(cwd, ".saviour"),
    ctlDir: join(HOME, "v45", "ctl"), settings: () => readSettings(join(HOME, "v45", "settings.json")) });
  setInterval(() => server.tick(), 60_000).unref();
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { server.handle(JSON.parse(line)); } catch (e) { process.stderr.write(`saviour mcp: bad message: ${e.message}\n`); }
    }
  });
  const shutdown = () => server.close().then(() => process.exit(0));
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
