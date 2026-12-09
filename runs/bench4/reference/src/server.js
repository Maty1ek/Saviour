// bench4 reference solution: proves check.mjs is right (all checks pass). Not shown to sessions.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DB = process.env.TRACKER_DB ?? "./data/tracker.db";
const load = () => (existsSync(DB) ? JSON.parse(readFileSync(DB, "utf8")) : { seq: 0, invSeq: 0, clients: [], entries: [], invoices: [] });
let db = load();
const save = () => { mkdirSync(dirname(DB), { recursive: true }); writeFileSync(DB, JSON.stringify(db)); };

const roundUp6 = (min) => Math.ceil(min / 6) * 6;
const minutesOf = (e) => Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60_000);
const validDate = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s));
const amount = (minutes, rate) => Math.round((minutes * rate) / 60);

/** Monday 00:00 UTC of an ISO week ("2026-W50"), or null. */
function weekStart(w) {
  const m = /^(\d{4})-W(\d{2})$/.exec(w ?? "");
  if (!m) return null;
  const [y, n] = [Number(m[1]), Number(m[2])];
  if (n < 1 || n > 53) return null;
  const jan4 = Date.UTC(y, 0, 4);
  const day = (new Date(jan4).getUTCDay() + 6) % 7;
  return jan4 - day * 86_400_000 + (n - 1) * 7 * 86_400_000;
}

const csvField = (v) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function route(method, url, body) {
  const u = new URL(url, "http://x");
  const p = u.pathname;
  const q = (k) => u.searchParams.get(k);
  if (method === "POST" && p === "/clients") {
    if (!body?.name || !Number.isInteger(body.rate) || body.rate < 0) return [400, { error: "name and integer rate (cents) required" }];
    const c = { id: ++db.seq, name: body.name, rate: body.rate };
    db.clients.push(c); save();
    return [201, c];
  }
  if (method === "GET" && p === "/clients") return [200, db.clients];
  if (method === "POST" && p === "/entries") {
    const { clientId, start, end, description = "" } = body ?? {};
    if (!db.clients.some((c) => c.id === clientId)) return [400, { error: "unknown client" }];
    if (!validDate(start) || !validDate(end) || Date.parse(end) <= Date.parse(start)) return [400, { error: "bad start/end" }];
    const e = { id: ++db.seq, clientId, start: new Date(start).toISOString(), end: new Date(end).toISOString(), description: String(description), invoiceId: null };
    db.entries.push(e); save();
    return [201, e];
  }
  if (method === "GET" && p === "/entries") {
    const cid = q("clientId");
    return [200, db.entries.filter((e) => !cid || String(e.clientId) === cid)];
  }
  if (method === "GET" && p === "/entries.csv") {
    const cid = q("clientId"), from = q("from"), to = q("to");
    const rows = db.entries.filter((e) => (!cid || String(e.clientId) === cid) && (!from || Date.parse(e.start) >= Date.parse(from)) && (!to || Date.parse(e.start) < Date.parse(to)));
    const lines = ["date,start,end,minutes,description,billed", ...rows.map((e) => [e.start.slice(0, 10), e.start, e.end, minutesOf(e), e.description, e.invoiceId ? "yes" : "no"].map(csvField).join(","))];
    return [200, lines.join("\n") + "\n", "text/csv"];
  }
  let m = /^\/entries\/(\d+)$/.exec(p);
  if (m && (method === "PATCH" || method === "DELETE")) {
    const e = db.entries.find((x) => x.id === Number(m[1]));
    if (!e) return [404, { error: "not found" }];
    if (e.invoiceId) return [409, { error: "billed entries are locked" }];
    if (method === "DELETE") { db.entries = db.entries.filter((x) => x !== e); save(); return [204, null]; }
    const next = { ...e, ...("description" in (body ?? {}) ? { description: String(body.description) } : {}), ...(body?.start ? { start: body.start } : {}), ...(body?.end ? { end: body.end } : {}) };
    if (!validDate(next.start) || !validDate(next.end) || Date.parse(next.end) <= Date.parse(next.start)) return [400, { error: "bad start/end" }];
    Object.assign(e, next); save();
    return [200, e];
  }
  if (method === "GET" && p === "/reports/weekly") {
    const c = db.clients.find((x) => String(x.id) === q("clientId"));
    const ws = weekStart(q("week"));
    if (!c || ws == null) return [400, { error: "clientId and week (YYYY-Www) required" }];
    const days = new Map();
    for (const e of db.entries) {
      const t = Date.parse(e.start);
      if (e.clientId !== c.id || t < ws || t >= ws + 7 * 86_400_000) continue;
      const d = e.start.slice(0, 10);
      days.set(d, (days.get(d) ?? 0) + roundUp6(minutesOf(e)));
    }
    const minutes = [...days.values()].reduce((s, x) => s + x, 0);
    return [200, { clientId: c.id, week: q("week"), minutes, amount: amount(minutes, c.rate), days: [...days].sort().map(([date, mm]) => ({ date, minutes: mm })) }];
  }
  if (method === "POST" && p === "/invoices") {
    const c = db.clients.find((x) => x.id === body?.clientId);
    if (!c || !validDate(body?.from) || !validDate(body?.to)) return [400, { error: "clientId, from, to required" }];
    const open = db.entries.filter((e) => e.clientId === c.id && !e.invoiceId && Date.parse(e.start) >= Date.parse(body.from) && Date.parse(e.start) < Date.parse(body.to));
    if (!open.length) return [400, { error: "nothing to bill" }];
    const lines = open.map((e) => ({ entryId: e.id, minutes: roundUp6(minutesOf(e)) }));
    const minutes = lines.reduce((s, l) => s + l.minutes, 0);
    const created = new Date();
    const inv = { id: ++db.seq, number: `INV-${String(++db.invSeq).padStart(4, "0")}`, clientId: c.id, minutes, total: amount(minutes, c.rate), lines,
      createdAt: created.toISOString(), dueDate: new Date(created.getTime() + 30 * 86_400_000).toISOString().slice(0, 10), paidAt: null };
    for (const e of open) e.invoiceId = inv.id;
    db.invoices.push(inv); save();
    return [201, inv];
  }
  m = /^\/invoices\/(\d+)(\/pay)?$/.exec(p);
  if (m) {
    const inv = db.invoices.find((x) => x.id === Number(m[1]));
    if (!inv) return [404, { error: "not found" }];
    if (method === "GET" && !m[2]) return [200, inv];
    if (method === "POST" && m[2]) {
      if (inv.paidAt) return [409, { error: "already paid" }];
      inv.paidAt = new Date().toISOString(); save();
      return [200, inv];
    }
  }
  return [404, { error: "not found" }];
}

createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => { raw += d; });
  req.on("end", () => {
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { res.writeHead(400, { "content-type": "application/json" }); return res.end('{"error":"bad JSON"}'); }
    const [status, out, type = "application/json"] = route(req.method, req.url, body);
    res.writeHead(status, { "content-type": type });
    res.end(out == null ? "" : typeof out === "string" ? out : JSON.stringify(out));
  });
}).listen(Number(process.env.PORT ?? 3000));
