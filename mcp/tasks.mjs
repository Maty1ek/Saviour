// Saviour tasks: which task each prompt belongs to, and what happened in each task.
//
// The router labels every prompt `task: same | new | back` with a short name. Tasks let the
// manager give each task a clean session (Anthropic: "new task, new session") while the user
// stays in one conversation, and give a session that joins a task a brief of it.
// The registry is saved to .saviour/tasks.json in the project and rendered to
// .saviour/progress.md, so it survives restarts and the user can read it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAIN_TASK } from "./manager.mjs";
import { clip, gist } from "./team.mjs";

export const LOG_MAX = 40;          // entries kept per task
export const BRIEF_ENTRIES = 8;     // newest entries in a brief
export const LAST_ANSWER_CHARS = 2_000;

/** A task name as we store it: lowercase words joined by "-", at most 40 chars. */
export function slug(name) {
  const s = String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s || MAIN_TASK;
}

export class Tasks {
  constructor(saved = null) {
    this.all = new Map();   // name -> {name, started, lastAt, turns, files[], writers[], sessions[], log[], lastAnswer}
    this.current = null;
    if (saved?.tasks) {
      for (const t of saved.tasks) this.all.set(t.name, { ...t, writers: [] });   // session ids don't survive a restart
      this.current = saved.current && this.all.has(saved.current) ? saved.current : null;
    }
  }

  /** Find a task by a name the router gave: exact, then one name containing the other. */
  find(name) {
    const n = slug(name);
    if (this.all.has(n)) return this.all.get(n);
    const hits = [...this.all.values()].filter((t) => t.name.includes(n) || n.includes(t.name));
    return hits.length === 1 ? hits[0] : null;
  }

  /**
   * The task a prompt belongs to, from the router's labels. Creates it when it's new.
   * "new" with a name that exists means that task; "back" to an unknown name starts it.
   * @returns {{task:object, switched:boolean, created:boolean}}
   */
  resolve(label = "same", name = "") {
    const nm = String(name ?? "").trim();
    const cur = this.current ? this.all.get(this.current) : null;
    const moving = label === "new" || label === "back";
    let task = moving ? (nm ? this.find(nm) : null) : cur ?? this.find(nm || MAIN_TASK);
    let created = false;
    if (!task) {
      let n = slug(nm || MAIN_TASK);
      if (moving && !nm) { let i = 2; while (this.all.has(`task-${i}`)) i++; n = `task-${i}`; }
      task = { name: n, started: new Date().toISOString(), lastAt: null, turns: 0, files: [], writers: [], sessions: [], log: [], lastAnswer: "", strikes: 0, handoff: null };
      this.all.set(n, task);
      created = true;
    }
    const switched = this.current !== task.name;
    this.current = task.name;
    return { task, switched, created };
  }

  /** After a turn in `task`. */
  record(task, { sessionId, label, kind, prompt, files = [], answer = "", isError = false, correction = false }) {
    task.turns++;
    task.strikes = correction ? (task.strikes ?? 0) + 1 : 0;   // corrections in a row
    task.lastAt = new Date().toISOString();
    for (const f of files) if (!task.files.includes(f)) task.files.push(f);
    if (files.length && !task.writers.includes(sessionId)) task.writers.push(sessionId);
    if (!task.sessions.includes(label)) task.sessions.push(label);
    task.log.push({ at: task.lastAt, kind, label, prompt: clip(prompt, 200), files, answer: gist(answer, 300), ...(isError ? { error: true } : {}), ...(correction ? { correction: true } : {}) });
    if (task.log.length > LOG_MAX) task.log.splice(0, task.log.length - LOG_MAX);
    task.lastAnswer = String(answer ?? "").slice(0, LAST_ANSWER_CHARS);
  }

  /** A session's handoff notes for this task (written when it got big or went idle), for a later session. */
  setHandoff(task, { text, label }) {
    task.handoff = { text: String(text).slice(0, 8_000), label, at: new Date().toISOString() };
  }

  names() { return [...this.all.keys()]; }

  toJSON() { return { current: this.current, tasks: [...this.all.values()] }; }
}

const hhmm = (iso) => (iso ? iso.slice(11, 16) : "");
const day = (iso) => (iso ? iso.slice(0, 10) : "");

function entryLines(e) {
  const lines = [`- ${day(e.at)} ${hhmm(e.at)} ${e.kind} · ${e.label} · "${e.prompt}"${e.correction ? " (the user said the previous answer was wrong)" : ""}${e.error ? " (ended with an error)" : ""}`];
  if (e.files?.length) lines.push(`  edited: ${e.files.slice(0, 10).join(", ")}${e.files.length > 10 ? ` (+${e.files.length - 10})` : ""}`);
  if (e.answer) lines.push(`  answer: ${e.answer}`);
  return lines;
}

/** The brief a session gets the first time it works on a task that has history. */
export function briefBlock(task, { last = true } = {}) {
  // With handoff notes from an earlier session, only what came after them.
  const after = task.handoff ? task.log.filter((e) => e.at > task.handoff.at) : task.log;
  const log = after.slice(-BRIEF_ENTRIES);
  return [
    `<saviour-task name="${task.name}">`,
    `You're picking up the task "${task.name}" in this conversation. The files on disk are current: read what you need.`,
    ...(task.handoff ? ["", `Notes from the last session on this task (${task.handoff.label}, ${day(task.handoff.at)} ${hhmm(task.handoff.at)}):`, task.handoff.text.trim(), ""] : []),
    ...(log.length ? [`What happened${task.handoff ? " after those notes" : " in it so far"} (oldest first${after.length > log.length ? `, last ${log.length} of ${after.length} prompts` : ""}):`] : []),
    ...log.flatMap(entryLines),
    ...(task.files.length ? [`Files this task touched: ${task.files.slice(-20).join(", ")}`] : []),
    ...(last && task.lastAnswer ? ["", "The last answer in this task:", task.lastAnswer] : []),
    "</saviour-task>",
  ].join("\n");
}

/** .saviour/progress.md: one section per task, the newest first. */
export function progressMarkdown(tasks) {
  const list = [...tasks.all.values()].sort((a, b) => ((b.lastAt ?? b.started) > (a.lastAt ?? a.started) ? 1 : -1));
  const out = ["# Saviour progress", "",
    "Written by Saviour after every prompt, from tasks.json next to it (edits here are overwritten). One section per task, newest first.", ""];
  for (const t of list) {
    out.push(`## ${t.name}${t.name === tasks.current ? " (current)" : ""}`);
    out.push(`Started ${day(t.started)} ${hhmm(t.started)} · ${t.turns} prompt${t.turns === 1 ? "" : "s"}${t.lastAt ? ` · last ${day(t.lastAt)} ${hhmm(t.lastAt)}` : ""}${t.sessions.length ? ` · sessions: ${t.sessions.join(", ")}` : ""}`);
    if (t.files.length) out.push(`Files: ${t.files.join(", ")}`);
    out.push("", ...t.log.flatMap(entryLines), "");
  }
  return out.join("\n");
}

/** Load / save the registry in a project's .saviour folder (dir null: memory only). */
export function loadTasks(dir) {
  if (!dir) return new Tasks();
  try { return new Tasks(JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8"))); } catch { return new Tasks(); }
}

export function saveTasks(dir, tasks) {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    // Keep it out of git by default; the user can delete this file to commit the progress log.
    if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
    writeFileSync(join(dir, "tasks.json"), JSON.stringify(tasks.toJSON(), null, 1) + "\n");
    writeFileSync(join(dir, "progress.md"), progressMarkdown(tasks));
  } catch { /* best effort */ }
}
