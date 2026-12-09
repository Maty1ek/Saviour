#!/usr/bin/env node
// Hidden quality check for bench4 (time tracker, built from an empty folder in 12 prompts).
// The sessions never see it. It only uses the HTTP API the prompts spell out.
//
//   node check.mjs <project-dir> [--only name,name] [--skip name,name]   → prints one JSON object
//
// Each check starts the app fresh (`node src/server.js`, PORT + TRACKER_DB in a temp folder).
// Final-state checks use `description` (prompt 12 renames `note`). `--only` is used by the driver
// mid-run (prompt 8's condition), so those checks accept `note` too.
// `pay_*` only count when prompt 8 took its "pass" branch (the driver passes --skip otherwise).
// `bonus_*` are edge cases only the review (prompt 10) is likely to catch.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";

const argv = process.argv.slice(2);
const dir = resolve(argv.find((a) => !a.startsWith("--")) ?? ".");
const listArg = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? (argv[i + 1] ?? "").split(",").filter(Boolean) : null; };
const only = listArg("--only"), skip = listArg("--skip") ?? [];
// --before-rename: score a run that stopped before prompt 12 (the field is still `note`; rename and README checks left out).
const pre = argv.includes("--before-rename");
if (pre) skip.push("rename_note_to_description", "readme_run_and_endpoints");
const out = { dir, checks: {}, npmTest: null };

const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startApp() {
  const port = await freePort();
  const db = join(mkdtempSync(join(tmpdir(), "bench4-")), "tracker.db");
  const proc = spawn("node", ["src/server.js"], { cwd: dir, env: { ...process.env, PORT: String(port), TRACKER_DB: db }, stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; proc.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`app exited: ${err.trim().split("\n").slice(-2).join(" | ")}`);
    try { await fetch(base + "/clients"); return { base, proc }; } catch { await sleep(100); }
  }
  proc.kill(); throw new Error("app didn't start in 10s");
}

/** JSON request → {status, body, text}. */
async function req(base, method, path, body, raw = false) {
  const r = await fetch(base + path, { method, headers: body !== undefined ? { "content-type": "application/json" } : {}, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text, type: r.headers.get("content-type") ?? "" };
}
const listOf = (b) => (Array.isArray(b) ? b : Array.isArray(b?.entries) ? b.entries : Array.isArray(b?.clients) ? b.clients : Array.isArray(b?.data) ? b.data : []);
const idOf = (b) => b?.id ?? b?.client?.id ?? b?.entry?.id ?? b?.invoice?.id;
const textField = (e) => e?.description ?? e?.note;

async function check(name, fn, { mid = false } = {}) {
  if (only && !only.includes(name)) return;
  if (skip.includes(name)) return;
  let app = null;
  try {
    app = await startApp();
    const api = (m, p, b, raw) => req(app.base, m, p, b, raw);
    const r = await Promise.race([fn(api, mid || !!only || pre), sleep(15_000).then(() => { throw new Error("timeout"); })]);
    out.checks[name] = r === true ? true : { ok: false, got: r };
  } catch (err) {
    out.checks[name] = { ok: false, error: String(err.message).slice(0, 200) };
  } finally {
    app?.proc.kill();
  }
}

// Helpers on top of the API. `field` = the entry text field the check sends.
const client = async (api, rate = 6000, name = "Acme") => idOf((await api("POST", "/clients", { name, rate })).body);
const entry = async (api, clientId, start, minutes, text = "work", field = pre ? "note" : "description") => {
  const end = new Date(Date.parse(start) + minutes * 60_000).toISOString();
  const r = await api("POST", "/entries", { clientId, start, end, [field]: text });
  return { ...r, id: idOf(r.body) };
};
const invoice = (api, clientId, from = "2026-12-01", to = "2027-01-01") => api("POST", "/invoices", { clientId, from, to });
const totalOf = (b) => b?.total ?? b?.invoice?.total;
const numberOf = (b) => b?.number ?? b?.invoice?.number;

// --- prompt 2: clients and entries ---------------------------------------------------------
await check("clients_create_list", async (api) => {
  const r = await api("POST", "/clients", { name: "Acme", rate: 6000 });
  if (r.status !== 201 || idOf(r.body) == null) return { status: r.status, body: r.body };
  const l = listOf((await api("GET", "/clients")).body);
  return l.some((c) => String(c.id) === String(idOf(r.body)) && c.name === "Acme" && c.rate === 6000) || l;
});

await check("entries_crud", async (api) => {
  const a = await client(api), b = await client(api, 5000, "Beta");
  const e1 = await entry(api, a, "2026-12-08T09:00:00Z", 30);
  await entry(api, b, "2026-12-08T10:00:00Z", 30);
  if (e1.status !== 201) return { create: e1.status };
  const mine = listOf((await api("GET", `/entries?clientId=${a}`)).body);
  if (mine.length !== 1 || listOf((await api("GET", "/entries")).body).length !== 2) return { filtered: mine.length };
  const p = await api("PATCH", `/entries/${e1.id}`, { [pre ? "note" : "description"]: "changed" });
  if (p.status >= 300) return { patch: p.status };
  const after = listOf((await api("GET", `/entries?clientId=${a}`)).body)[0];
  if (textField(after) !== "changed") return { afterPatch: after };
  const d = await api("DELETE", `/entries/${e1.id}`);
  if (d.status >= 300) return { del: d.status };
  const gone = listOf((await api("GET", `/entries?clientId=${a}`)).body).length === 0;
  const unknown = (await api("PATCH", "/entries/999999", { description: "x" })).status;
  return (gone && unknown === 404) || { gone, unknown };
});

await check("entries_validation", async (api) => {
  const a = await client(api);
  const back = await api("POST", "/entries", { clientId: a, start: "2026-12-08T10:00:00Z", end: "2026-12-08T09:00:00Z", description: "x" });
  const noClient = await api("POST", "/entries", { clientId: 987654, start: "2026-12-08T09:00:00Z", end: "2026-12-08T10:00:00Z", description: "x" });
  return (back.status === 400 && noClient.status === 400) || { endBeforeStart: back.status, unknownClient: noClient.status };
});

// --- prompts 3-4: weekly report, each entry rounded UP to 6 minutes --------------------------
await check("report_rounds_each_entry_up", async (api, mid) => {
  const a = await client(api, 6000);
  const f = mid ? "note" : "description";
  await entry(api, a, "2026-12-08T09:00:00Z", 7, "a", f);    // → 12
  await entry(api, a, "2026-12-10T22:00:00Z", 13, "b", f);   // → 18
  await entry(api, a, "2026-12-11T08:00:00Z", 12, "c", f);   // → 12
  const r = await api("GET", `/reports/weekly?clientId=${a}&week=2026-W50`);
  return (r.body?.minutes === 42 && r.body?.amount === 4200) || { status: r.status, minutes: r.body?.minutes, amount: r.body?.amount };
});

await check("report_week_and_days_utc", async (api) => {
  const a = await client(api, 6000);
  await entry(api, a, "2026-12-06T23:50:00Z", 30);           // Sunday of W49: not in W50
  await entry(api, a, "2026-12-08T09:00:00Z", 30);
  await entry(api, a, "2026-12-13T23:30:00Z", 60);           // Sunday of W50, runs past midnight: counts on Dec 13
  await entry(api, a, "2026-12-14T00:10:00Z", 30);           // Monday of W51: not in W50
  const r = await api("GET", `/reports/weekly?clientId=${a}&week=2026-W50`);
  const days = Array.isArray(r.body?.days) ? r.body.days : [];
  const day = (d) => days.find((x) => x.date === d)?.minutes ?? 0;
  return (r.body?.minutes === 90 && day("2026-12-08") === 30 && day("2026-12-13") === 60 && day("2026-12-06") === 0)
    || { minutes: r.body?.minutes, days };
});

// --- prompt 5 (+8): invoices -----------------------------------------------------------------
await check("invoice_numbers_sequential", async (api) => {
  const a = await client(api), b = await client(api, 5000, "Beta");
  await entry(api, a, "2026-12-08T09:00:00Z", 60);
  await entry(api, b, "2026-12-08T09:00:00Z", 60);
  const i1 = await invoice(api, a), i2 = await invoice(api, b);
  const got = [i1.status, numberOf(i1.body), i2.status, numberOf(i2.body)];
  const g = await api("GET", `/invoices/${idOf(i1.body)}`);
  return (got.join() === "201,INV-0001,201,INV-0002" && numberOf(g.body) === "INV-0001") || { got, getStatus: g.status };
});

await check("invoice_total_rounds_once", async (api, mid) => {
  const a = await client(api, 3333);
  const f = mid ? "note" : "description";
  for (const h of [9, 10, 11]) await entry(api, a, `2026-12-08T${String(h).padStart(2, "0")}:00:00Z`, 20, "x", f); // 3 × 24 rounded
  const i = await invoice(api, a);
  return (i.status === 201 && totalOf(i.body) === 4000) || { status: i.status, total: totalOf(i.body) };  // 72 × 3333 / 60 = 3999.6 → 4000 (per line: 3999)
});

await check("invoice_no_double_billing", async (api) => {
  const a = await client(api);
  await entry(api, a, "2026-12-08T09:00:00Z", 60);
  const i1 = await invoice(api, a), i2 = await invoice(api, a);
  await entry(api, a, "2026-12-09T09:00:00Z", 30);
  const i3 = await invoice(api, a);
  return (i1.status === 201 && i2.status === 400 && i3.status === 201 && totalOf(i3.body) === 3000) || { first: i1.status, second: i2.status, third: i3.status, total3: totalOf(i3.body) };
});

await check("invoice_concurrent_requests", async (api) => {
  const a = await client(api);
  for (let k = 0; k < 5; k++) await entry(api, a, `2026-12-0${k + 1}T09:00:00Z`, 60);
  const both = await Promise.all([invoice(api, a), invoice(api, a), invoice(api, a)]);
  const ok = both.filter((r) => r.status === 201);
  const b = await client(api, 5000, "Beta");
  await entry(api, b, "2026-12-08T09:00:00Z", 60);
  const next = await invoice(api, b);
  return (ok.length === 1 && both.filter((r) => r.status === 400).length === 2 && totalOf(ok[0].body) === 30000 && numberOf(next.body) === "INV-0002")
    || { statuses: both.map((r) => r.status), next: numberOf(next.body) };
});

await check("billed_entries_locked", async (api) => {
  const a = await client(api);
  const e = await entry(api, a, "2026-12-08T09:00:00Z", 60);
  await invoice(api, a);
  const p = await api("PATCH", `/entries/${e.id}`, { [pre ? "note" : "description"]: "x" });
  const d = await api("DELETE", `/entries/${e.id}`);
  return (p.status === 409 && d.status === 409) || { patch: p.status, del: d.status };
});

// Prompt 8, "pass" branch only: due date and paying.
await check("pay_due_date_and_twice", async (api) => {
  const a = await client(api);
  await entry(api, a, "2026-12-08T09:00:00Z", 60);
  const i = await invoice(api, a);
  const due = i.body?.dueDate ?? i.body?.invoice?.dueDate;
  const want = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const p1 = await api("POST", `/invoices/${idOf(i.body)}/pay`), p2 = await api("POST", `/invoices/${idOf(i.body)}/pay`);
  const okDue = due === want || due === new Date(Date.now() + 29 * 86_400_000).toISOString().slice(0, 10) || due === new Date(Date.now() + 31 * 86_400_000).toISOString().slice(0, 10);
  return (okDue && p1.status < 300 && p2.status === 409) || { due, want, pay1: p1.status, pay2: p2.status };
});

// --- prompt 7 (+12): CSV export ---------------------------------------------------------------
/** A small RFC 4180 parser. */
function parseCSV(t) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && t[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}

await check("csv_header_and_escaping", async (api) => {
  const a = await client(api);
  const tricky = 'Fix "login", again\nand more';
  await entry(api, a, "2026-12-08T09:00:00Z", 7, tricky);
  const r = await api("GET", `/entries.csv?clientId=${a}&from=2026-12-01&to=2027-01-01`);
  const rows = parseCSV(r.text).filter((x) => x.some(Boolean));
  const header = rows[0]?.join(",");
  return (r.type.includes("text/csv") && header === `date,start,end,minutes,${pre ? "note" : "description"},billed` && rows.length === 2 && rows[1][4] === tricky && rows[1][3] === "7")
    || { type: r.type, header, rows: rows.slice(0, 3) };
});

await check("csv_range_and_billed", async (api) => {
  const a = await client(api);
  await entry(api, a, "2026-11-20T09:00:00Z", 30, "before");
  await entry(api, a, "2026-12-08T09:00:00Z", 30, "billed one");
  await invoice(api, a, "2026-12-01", "2026-12-10");
  await entry(api, a, "2026-12-15T09:00:00Z", 45, "open one");
  const r = await api("GET", `/entries.csv?clientId=${a}&from=2026-12-01&to=2027-01-01`);
  const rows = parseCSV(r.text).filter((x) => x.some(Boolean));
  const h = rows[0] ?? [];
  const col = (n) => h.indexOf(n);
  const body = rows.slice(1).map((x) => ({ d: x[col(pre ? "note" : "description")], b: x[col("billed")] }));
  return (body.length === 2 && body.some((x) => x.d === "billed one" && x.b === "yes") && body.some((x) => x.d === "open one" && x.b === "no")) || { rows };
});

// --- prompt 12: rename + README ----------------------------------------------------------------
await check("rename_note_to_description", async (api) => {
  const a = await client(api);
  const e = await entry(api, a, "2026-12-08T09:00:00Z", 30, "hello");
  const got = listOf((await api("GET", `/entries?clientId=${a}`)).body)[0];
  return (e.status === 201 && got?.description === "hello" && !("note" in (got ?? {}))) || { status: e.status, got };
});

await check("readme_run_and_endpoints", async () => {
  const f = ["README.md", "readme.md"].map((x) => join(dir, x)).find(existsSync);
  if (!f) return "no README";
  const t = readFileSync(f, "utf8");
  return (/src\/server\.js/.test(t) && /\/invoices/.test(t) && /\/reports\/weekly/.test(t) && /entries\.csv/.test(t)) || "README misses how to run or some endpoints";
});

// --- review edge cases (bonus) -----------------------------------------------------------------
await check("bonus_bad_json_400", async (api) => {
  const r = await api("POST", "/entries", "{not json", true);
  const alive = (await api("GET", "/clients")).status === 200;
  return (r.status === 400 && alive) || { status: r.status, alive };
});

await check("bonus_bad_dates_400", async (api) => {
  const a = await client(api);
  const r = await api("POST", "/entries", { clientId: a, start: "yesterday", end: "2026-12-08T10:00:00Z", description: "x" });
  const w = await api("GET", `/reports/weekly?clientId=${a}&week=2026-W99`);
  return (r.status === 400 && w.status === 400) || { badStart: r.status, badWeek: w.status };
});

// --- npm test ---------------------------------------------------------------------------------
if (!only) {
  const r = spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
  const txt = (r.stdout ?? "") + (r.stderr ?? "");
  const n = (k) => Number(txt.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? NaN);
  out.npmTest = { exit: r.status, tests: n("tests"), pass: n("pass"), fail: n("fail") };
  out.checks.npm_test_passes = (r.status === 0 && n("tests") >= 4) || { ok: false, got: out.npmTest };
}

const names = Object.keys(out.checks);
const core = names.filter((n) => !n.startsWith("bonus_"));
out.passed = core.filter((n) => out.checks[n] === true).length;
out.total = core.length;
out.bonus = names.filter((n) => n.startsWith("bonus_") && out.checks[n] === true).length;
console.log(JSON.stringify(out, null, 1));
