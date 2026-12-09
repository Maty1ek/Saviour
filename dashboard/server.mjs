#!/usr/bin/env node
// Saviour dashboard: a local web page (no dependencies, bound to 127.0.0.1 only).
//
//   node dashboard/server.mjs [--port 4747] [--cwd <project>] [--open]
//   node dashboard/server.mjs --export <file.html>    one self-contained HTML file, data inside (read-only)
//
// Pages: Overview, Projects (your sessions per folder), Routing and Settings (they write
// ~/.saviour/v45/settings.json, which the MCP server reads on every prompt), Benchmarks.
// Everything stays on your machine. An export contains your prompts and answers.
//
// Writing settings is protected twice: a random token the server puts in the page (other sites
// can't read it), and the Host header must be 127.0.0.1/localhost (a site that points its own
// name at 127.0.0.1, "DNS rebinding", gets refused before it can read the page).

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { catalog, readSettings, settingsFile, validate, writeSettings } from "../mcp/settings.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const BENCH = process.env.SAVIOUR_BENCH ?? join(ROOT, "runs", "bench2");
export const PORT = 4747;
const MAX_BODY = 64 * 1024;

const readJSON = (f, d = null) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return d; } };
const readJSONL = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);

/** All benchmark results, newest first. */
export function benchData(dir = BENCH) {
  const meta = readJSON(join(dir, "meta.json"), { prompts: [], checks: {} });
  const resDir = join(dir, "results");
  const runs = existsSync(resDir) ? readdirSync(resDir).filter((d) => statSync(join(resDir, d)).isDirectory()).map((id) => {
    const p = join(resDir, id);
    const title = existsSync(join(p, "title.txt")) ? readFileSync(join(p, "title.txt"), "utf8").trim() : id;
    return {
      id, title, mtime: statSync(p).mtimeMs,
      v45: readJSONL(join(p, "v45.jsonl")), opus: readJSONL(join(p, "opus.jsonl")),
      checkV45: readJSON(join(p, "check-v45.json")), checkOpus: readJSON(join(p, "check-opus.json")),
    };
  }).sort((a, b) => b.mtime - a.mtime) : [];
  return { meta, runs };
}

async function routedRows() {
  const { LOG } = await import("../cc/lib.mjs");
  return readJSONL(LOG).filter((r) => r.kind === "v45-session" && r.cwd);
}

/** Your sessions: every routed session turn, grouped by project folder, plus live tables. */
export async function sessionsData() {
  const { liveFor } = await import("../hooks/lib.mjs");
  const byCwd = new Map();
  for (const r of await routedRows()) {
    if (!byCwd.has(r.cwd)) byCwd.set(r.cwd, []);
    byCwd.get(r.cwd).push(r);
  }
  const projects = [...byCwd.entries()].map(([cwd, rows]) => ({ cwd, rows, last: rows.at(-1)?.at ?? "", live: liveFor(cwd) }))
    .sort((a, b) => (a.last < b.last ? 1 : -1));
  return { projects };
}

// What the Overview and Projects pages need from each turn (no prompts or answers: those load per project).
const USAGE_KEYS = ["at", "cwd", "usd", "opusUSD", "need", "effort", "session", "label", "task", "handoff", "failed", "correction", "cancelled", "quality", "preset"];
/** Every routed turn, slimmed: cost, model split, kind, check and correction. */
export async function usageData() {
  const rows = (await routedRows()).map((r) => {
    const o = {};
    for (const k of USAGE_KEYS) if (r[k] !== undefined) o[k] = r[k];
    if (r.usageByModel) o.byModel = Object.fromEntries(Object.entries(r.usageByModel).map(([m, u]) => [m, u?.costUSD || 0]));
    else if (Array.isArray(r.model) && r.model.length) o.byModel = { [r.model[0]]: r.usd || 0 };
    if (r.check?.cmd) o.check = { ok: !!r.check.ok, tries: r.check.tries || 0, before: !!r.check.before, timedOut: !!r.check.timedOut };
    return o;
  });
  return { rows };
}

/** One project's turns in full (prompts, answers, footers) and its live session table. */
export async function projectData(cwd) {
  const { liveFor } = await import("../hooks/lib.mjs");
  const rows = (await routedRows()).filter((r) => r.cwd === cwd);
  return { cwd, rows, live: liveFor(cwd) };
}

const short = (f) => { const h = homedir(); return f.startsWith(h + "/") ? "~" + f.slice(h.length) : f; };

/** Settings as the Routing and Settings pages draw them. */
export async function settingsData({ statusLineOn } = {}) {
  const { loadSettings } = await import("../cc/lib.mjs");
  const { isOn } = await import("../hooks/lib.mjs");
  const { isOurLine } = await import("../hooks/prompt.mjs");
  const file = settingsFile();
  return {
    settings: readSettings(file), file: short(file), saved: existsSync(file), ...catalog(),
    on: isOn(), statusline: statusLineOn ? statusLineOn() : isOurLine(loadSettings().statusLine),
  };
}

const page = () => readFileSync(join(here, "index.html"), "utf8");

/** One HTML file with the data inside (no server needed to view it; settings are read-only there). */
export async function exportHTML(file) {
  const sessions = await sessionsData();
  const data = { bench: benchData(), sessions, usage: await usageData(), settings: await settingsData(), exportedAt: new Date().toISOString() };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  writeFileSync(file, page().replace("<!--WL_DATA-->", `<script>window.WL_DATA = ${json};</script>`));
  return file;
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch { /* no browser */ }
}

const sameToken = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function readBody(req) {
  return new Promise((ok, bad) => {
    let size = 0; const parts = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { bad(Object.assign(new Error("too large"), { code: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => ok(Buffer.concat(parts).toString("utf8")));
    req.on("error", bad);
  });
}

/**
 * @param {object} [o]
 * @param {string} [o.token]                   the write token (random by default)
 * @param {(on:boolean)=>void} [o.applyStatusLine] turn Saviour's status line on/off in Claude Code's settings
 * @param {()=>boolean} [o.statusLineOn]       is it on now?
 */
export function serve({ port = PORT, cwd = null, open = false, token = randomBytes(24).toString("hex"), applyStatusLine, statusLineOn, quiet = false } = {}) {
  applyStatusLine ??= async (on) => { const { statusline } = await import("../hooks/prompt.mjs"); statusline(on ? "on" : "off"); };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    const send = (code, type, body) => {
      res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      res.end(body);
    };
    const json = (code, v) => send(code, "application/json", JSON.stringify(v));
    // Only requests addressed to this machine by name: blocks DNS rebinding.
    const p = server.address()?.port;
    const host = req.headers.host;
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) return send(403, "text/plain", "forbidden");
    try {
      if (req.method === "POST") {
        if (path !== "/api/settings") return send(404, "text/plain", "not found");
        const origin = req.headers.origin;
        if (origin && origin !== `http://${host}`) return json(403, { error: "forbidden origin" });
        if (!sameToken(req.headers["x-wl-token"], token)) return json(403, { error: "missing or wrong token" });
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) return json(415, { error: "send JSON" });
        let body;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return json(e.code === 413 ? 413 : 400, { error: e.code === 413 ? "too large" : "bad JSON" }); }
        if (!body || typeof body !== "object") return json(400, { error: "bad JSON" });
        if (body.settings !== undefined) writeSettings(validate(body.settings));
        if (typeof body.statusline === "boolean") await applyStatusLine(body.statusline);
        return json(200, await settingsData({ statusLineOn }));
      }
      if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "method not allowed");
      if (path === "/") return send(200, "text/html; charset=utf-8", page().replace("<!--WL_TOKEN-->", `<meta name="wl-token" content="${token}">`));
      if (path === "/api/bench") return json(200, benchData());
      if (path === "/api/sessions") return json(200, await sessionsData());
      if (path === "/api/usage") return json(200, await usageData());
      if (path === "/api/project") return json(200, await projectData(url.searchParams.get("cwd") ?? ""));
      if (path === "/api/settings") return json(200, await settingsData({ statusLineOn }));
      return send(404, "text/plain", "not found");
    } catch (err) {
      return send(500, "text/plain", String(err.message));
    }
  });
  server.on("error", (err) => {
    // Already running (another /wl-dashboard): just show it.
    if (err.code === "EADDRINUSE") { if (open) openBrowser(`http://127.0.0.1:${port}/`); process.exit(0); }
    throw err;
  });
  server.listen(port, "127.0.0.1", () => {
    const p = server.address().port;
    const url = `http://127.0.0.1:${p}/`;
    if (!quiet) console.log(`Saviour dashboard: ${url}`);
    if (open) openBrowser(url);
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  if (a.includes("--export")) {
    const f = resolve(opt("--export") || "saviour-dashboard.html");
    exportHTML(f).then(() => console.log(`saved ${f} (it contains your prompts and answers)`));
  } else {
    serve({ port: Number(opt("--port")) || PORT, cwd: opt("--cwd"), open: a.includes("--open") });
  }
}

