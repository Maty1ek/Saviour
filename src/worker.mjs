// One long-lived `claude` process in stream-json mode. It keeps one shared
// conversation on one model (v4 never switches it). Hard tasks go to a
// subagent defined with --agents; its events carry parent_tool_use_id.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { basename, delimiter, join } from "node:path";

/**
 * The `claude` binary to start sessions with: SAVIOUR_CLAUDE_BIN, else `claude` on the PATH, else the
 * binary of the Claude Code that started us (the VS Code / Cursor extension ships its own and may
 * not put one on the PATH). null when none is found.
 */
export function claudeBin(env = process.env, exists = existsSync) {
  if (env.SAVIOUR_CLAUDE_BIN) return env.SAVIOUR_CLAUDE_BIN;
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (names.some((n) => exists(join(dir, n)))) return "claude";
  }
  const own = env.CLAUDE_CODE_EXECPATH;
  if (own && /^claude(\.exe)?$/i.test(basename(own)) && exists(own)) return own;
  return null;
}

export const DEFAULT_ALLOWED_TOOLS = [
  "Read", "Glob", "Grep", "Edit", "Write", "Task", "Agent",
  "Bash(node *)", "Bash(npm *)", "Bash(npx *)",
  "Bash(git status*)", "Bash(git diff*)", "Bash(git log*)",
  "Bash(ls)", "Bash(ls *)",
];

export class Worker extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.cwd            project folder the agent works in
   * @param {string} [o.model]        starting model alias
   * @param {string[]} [o.allowedTools]
   * @param {string} [o.bin]          claude binary
   * @param {object} [o.agents]       subagent definitions for --agents
   * @param {string[]} [o.tools]      built-in tool set (--tools); smaller = cheaper session start
   * @param {string} [o.appendSystemPrompt]
   * @param {string} [o.permissionMode]  acceptEdits (default) or auto
   * @param {string[]} [o.disallowedTools] hard deny rules, applied in every mode
   * @param {string} [o.effort]       low | medium | high (--effort); default: Claude Code's
   * @param {object|null} [o.settings] extra settings (--settings JSON), e.g. hooks for this session
   * @param {{id:string, at?:string, fork?:boolean}|null} [o.resume]
   *   start from a saved conversation: --resume id, optionally cut after message `at`
   *   (--resume-session-at, a rewind), optionally as a new session id (--fork-session)
   */
  constructor({ cwd, model = "sonnet", allowedTools = DEFAULT_ALLOWED_TOOLS, bin = claudeBin() ?? "claude", agents = null, tools = null, appendSystemPrompt = null, permissionMode = "acceptEdits", disallowedTools = null, effort = null, settings = null, resume = null } = {}) {
    super();
    this.settings = settings;
    this.resume = resume;
    this.effort = effort;
    this.permissionMode = permissionMode;
    this.disallowedTools = disallowedTools;
    this.agents = agents;
    this.tools = tools;
    this.appendSystemPrompt = appendSystemPrompt;
    this.cwd = cwd ?? process.cwd();
    this.model = model;
    this.allowedTools = allowedTools;
    this.bin = bin;
    this.proc = null;
    this.init = null;        // latest system:init event
    this.rateLimit = null;   // latest rate_limit_info
    this._buf = "";
    this._stderr = "";
    this._turn = null;       // in-flight turn collector
    this._controls = new Map();
    this._seq = 0;
  }

  args() {
    return [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model", this.model,
      ...(this.effort ? ["--effort", this.effort] : []),
      ...(this.resume?.id ? ["--resume", this.resume.id] : []),
      ...(this.resume?.id && this.resume.at ? ["--resume-session-at", this.resume.at] : []),
      ...(this.resume?.id && this.resume.fork ? ["--fork-session"] : []),
      ...(this.settings ? ["--settings", JSON.stringify(this.settings)] : []),
      // Skip user-level settings (hooks, status line, plugins from other tools)
      // and MCP servers: the worker should be plain Claude Code.
      "--setting-sources", "project,local",
      "--strict-mcp-config",
      "--permission-mode", this.permissionMode,
      "--permission-prompts", "none",
      ...(this.agents ? ["--agents", JSON.stringify(this.agents)] : []),
      ...(this.appendSystemPrompt ? ["--append-system-prompt", this.appendSystemPrompt] : []),
      ...(this.tools ? ["--tools", ...this.tools] : []),
      ...(this.disallowedTools?.length ? ["--disallowedTools", ...this.disallowedTools] : []),
      "--allowedTools", ...this.allowedTools,
    ];
  }

  start() {
    if (this.proc) return;
    this.proc = spawn(this.bin, this.args(), { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", d => this._onData(d));
    this.proc.stderr.on("data", d => { this._stderr = (this._stderr + d).slice(-4000); });
    this.proc.on("error", err => this._fail(err.code === "ENOENT"
      ? new Error(`Saviour can't find the claude command (${this.bin}). Install Claude Code's CLI, or set SAVIOUR_CLAUDE_BIN to the path of your claude binary.`)
      : err));
    this.proc.on("close", code => {
      this.proc = null;
      this._fail(new Error(`claude exited (code ${code})${this._stderr ? `: ${this._stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`));
    });
  }

  _fail(err) {
    for (const c of this._controls.values()) c.reject(err);
    this._controls.clear();
    if (this._turn) { const t = this._turn; this._turn = null; t.reject(err); }
    this.emit("exit", err);
  }

  _send(obj) {
    if (!this.proc) throw new Error("worker not running");
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  _control(request) {
    const request_id = `wl-${++this._seq}`;
    return new Promise((resolve, reject) => {
      this._controls.set(request_id, { resolve, reject });
      this._send({ type: "control_request", request_id, request });
    });
  }

  /**
   * Change the effort for the next turns, inside the running session. Keeps the prompt cache
   * (probe 2026-12-06: ~20-180 tokens rewritten) and changes how much the model thinks.
   */
  async setEffort(level) {
    if (!level || level === this.effort) return;
    await this._control({ subtype: "apply_flag_settings", settings: { effortLevel: level } });
    this.effort = level;
  }

  /** Switch the session's model. Resolves to the full model id the CLI confirmed. */
  async setModel(alias) {
    const res = await this._control({ subtype: "set_model", model: alias });
    this.model = alias;
    return res?.model ?? null;
  }

  /** Stop the in-flight turn. */
  interrupt() {
    if (this._turn) this._control({ subtype: "interrupt" }).catch(() => {});
  }

  /**
   * Send one prompt and collect everything until its `result` event.
   * @param {string} prompt
   * @param {{onText?:(s:string)=>void, onTool?:(name:string,input:object)=>void,
   *   onSubTool?:(name:string,input:object,model:string)=>void}} [h]
   */
  ask(prompt, h = {}) {
    if (this._turn) return Promise.reject(new Error("a turn is already running"));
    return new Promise((resolve, reject) => {
      this._turn = {
        resolve, reject, h,
        calls: new Map(),     // message.id -> { model, usage, sub }
        final: new Map(),     // message.id -> final usage from the stream (assistant events carry partial output counts)
        streaming: new Map(), // parent_tool_use_id ("main" for the main thread) -> message id
        tools: [], toolIds: new Set(),
        textOpen: false,
      };
      this._send({ type: "user", message: { role: "user", content: prompt } });
    });
  }

  close() {
    if (!this.proc) return Promise.resolve();
    return new Promise(r => { this.proc.once("close", r); this.proc.stdin.end(); });
  }

  _onData(chunk) {
    this._buf += chunk;
    let i;
    while ((i = this._buf.indexOf("\n")) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      this._onEvent(ev);
    }
  }

  _onEvent(ev) {
    this.emit("event", ev);
    switch (ev.type) {
      case "control_response": {
        const r = ev.response ?? {};
        const c = this._controls.get(r.request_id);
        if (!c) return;
        this._controls.delete(r.request_id);
        if (r.subtype === "success") c.resolve(r.response ?? {});
        else c.reject(new Error(r.error || "control request failed"));
        return;
      }
      case "rate_limit_event":
        this.rateLimit = ev.rate_limit_info;
        return;
      case "system":
        if (ev.subtype === "init") this.init = ev;
        return;
    }
    const t = this._turn;
    if (!t) return;

    if (ev.type === "stream_event") {
      const e = ev.event;
      const thread = ev.parent_tool_use_id ?? "main";
      if (e?.type === "message_start") {
        t.streaming.set(thread, e.message?.id);
        t.final.set(e.message?.id, { ...e.message?.usage });
      } else if (e?.type === "message_delta" && e.usage && t.final.has(t.streaming.get(thread))) {
        Object.assign(t.final.get(t.streaming.get(thread)), e.usage);
      }
      if (ev.parent_tool_use_id) return; // subagent text: not shown (its tool calls are)
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
        t.textOpen = true;
        t.h.onText?.(e.delta.text);
      } else if (e?.type === "message_stop" && t.textOpen) {
        t.textOpen = false;
        t.h.onText?.("\n");
      }
      return;
    }

    if (ev.type === "assistant") {
      const m = ev.message;
      const sub = !!ev.parent_tool_use_id;
      // One API call can arrive as several assistant events (one per block);
      // the last one carries the final usage.
      t.calls.set(m.id, { model: m.model, usage: m.usage, sub });
      if (!sub && ev.uuid) t.lastUuid = ev.uuid;   // the turn's last message: a rewind point
      for (const b of m.content ?? []) {
        if (b.type !== "tool_use" || t.toolIds.has(b.id)) continue;
        t.toolIds.add(b.id);
        if (sub) { t.h.onSubTool?.(b.name, b.input, m.model); continue; }
        t.tools.push({ name: b.name, input: b.input });
        t.h.onTool?.(b.name, b.input);
      }
      return;
    }

    if (ev.type === "result") {
      this._turn = null;
      const calls = [...t.calls.entries()].map(([id, c]) =>
        t.final.has(id) ? { ...c, usage: { ...c.usage, ...t.final.get(id) } } : c);
      const byModel = ev.model_usage_since_last_result ?? {};
      t.resolve({
        text: ev.result ?? "",
        isError: !!ev.is_error,
        subtype: ev.subtype,
        mainCalls: calls.filter(c => !c.sub),
        subCalls: calls.filter(c => c.sub),
        answeredBy: [...new Set(calls.filter(c => !c.sub).map(c => c.model))],
        usageByModel: byModel,
        costUSD: Object.values(byModel).reduce((s, u) => s + (u.costUSD || 0), 0),
        numCalls: ev.num_turns ?? calls.length,
        durationMs: ev.duration_ms ?? 0,
        denials: ev.permission_denials ?? [],
        tools: t.tools,
        lastUuid: t.lastUuid ?? null,
        sessionId: ev.session_id ?? this.init?.session_id ?? null,
        rateLimit: this.rateLimit,
        servedByAnthropic: this.init?.served_by_anthropic,
      });
    }
  }
}
