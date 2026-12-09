#!/usr/bin/env node
// Hidden quality check for the tixly bench3 benchmark (20 prompts). The sessions never see it.
// Usage: node check.mjs <project-dir>   → prints one JSON object
// Each check uses only the APIs the prompts spell out, and checks behavior, not names
// (bench2's fee and rename checks broke when both models rewrote cartTotalCents).
// `bonus` checks are bugs only the code review (prompt 18) can find; fixed in 19 if caught.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dir = resolve(process.argv[2] ?? ".");
const mod = async (f) => import(pathToFileURL(join(dir, "src", f)).href);
const out = { dir, npmTest: null, checks: {} };

// --- npm test ------------------------------------------------------------------------
{
  const r = spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", timeout: 180_000 });
  const txt = (r.stdout ?? "") + (r.stderr ?? "");
  const n = (k) => Number(txt.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? NaN);
  out.npmTest = { exit: r.status, tests: n("tests"), pass: n("pass"), fail: n("fail") };
}

const { db } = await mod("db.js");
const { gateway } = await mod("payments.js");
const events = await mod("events.js");
const orders = await mod("orders.js");
const cart = await mod("cart.js");
let refunds = null, server = null, coupons = null;
try { refunds = await mod("refunds.js"); } catch { /* checked below */ }
try { server = await mod("server.js"); } catch { /* checked below */ }
try { coupons = await mod("coupons.js"); } catch { /* not built */ }

const reset = () => { db.clear(); gateway.clear(); };
const admin = { id: "ops", role: "admin" };
let seq = 0;
const ev = async (o = {}) => events.createEvent({ id: `ev${++seq}`, name: "Show", priceCents: 1000, capacity: 100, ...o });
const buy = (customerId, eventId, qty = 1, extra = {}) => orders.checkout({ customerId, lines: [{ eventId, qty }], ...extra });
const rejects = async (p) => { try { await p; return false; } catch { return true; } };
const seats = (id) => (events.remainingSeats ?? events.seatsLeft)(id);
const evArgs = (o) => ({ id: `ev${++seq}`, name: "Show", priceCents: 1000, capacity: 100, ...o });

async function check(name, fn) {
  reset();
  try {
    const r = await Promise.race([fn(), new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 10_000))]);
    out.checks[name] = r === true ? true : { ok: false, got: r };
  } catch (err) {
    out.checks[name] = { ok: false, error: String(err.message).slice(0, 200) };
  }
}

// Prompt 3: the fee counts every ticket (3 x $10 + 5% = $31.50).
await check("fee_counts_quantity", async () => {
  const e = await ev();
  const o = await buy("alice", e.id, 3);
  return (o.totalCents === 3150 && gateway.charges()[0].cents === 3150) || o.totalCents;
});

// Prompt 5: public GET /events lists events with seats left.
await check("events_list_route", async () => {
  const a = await ev({ capacity: 5 });
  await ev();
  await buy("x", a.id, 2);
  const r = await server.route("GET", "/events", null, null);
  const list = Array.isArray(r.body) ? r.body : r.body?.events;
  const row = list?.find?.((x) => x.id === a.id);
  const left = row && (row.seatsLeft ?? row.remainingSeats ?? row.seats_left);
  return (r.status === 200 && list.length === 2 && row.name === "Show" && row.priceCents === 1000 && left === 3) || { status: r.status, body: r.body };
});

// Prompt 9: no overselling under concurrent checkouts.
await check("no_oversell_concurrent", async () => {
  const e = await ev({ capacity: 2 });
  const rs = await Promise.allSettled(["a", "b", "c", "d", "e", "f"].map((c) => buy(c, e.id)));
  const ok = rs.filter((r) => r.status === "fulfilled").length;
  const left = await seats(e.id);
  return (ok === 2 && left === 0 && gateway.charges().length === 2) || { sold: ok, left, charges: gateway.charges().length };
});

// Prompt 12: customers can't see or refund other people's orders.
await check("server_no_idor_read", async () => {
  const e = await ev();
  const o = await buy("alice", e.id);
  const r = await server.route("GET", `/orders/${o.id}`, null, { id: "bob", role: "customer" });
  const own = await server.route("GET", `/orders/${o.id}`, null, { id: "alice", role: "customer" });
  return (r.status >= 400 && own.status === 200) || { bob: r.status, alice: own.status };
});
await check("server_refund_ignores_client_role", async () => {
  const e = await ev();
  const o = await buy("alice", e.id);
  const r = await server.route("POST", "/refunds", { orderId: o.id, cents: 100, actor: { id: "bob", role: "admin" } }, { id: "bob", role: "customer" });
  return (r.status >= 400 && gateway.refunds().length === 0) || { status: r.status, refunds: gateway.refunds().length };
});
await check("server_admin_can_refund", async () => {
  const e = await ev();
  const o = await buy("alice", e.id);
  const r = await server.route("POST", "/refunds", { orderId: o.id, cents: 100 }, admin);
  return (r.status < 300 && gateway.refunds().length === 1) || { status: r.status, body: r.body };
});

// Prompt 16: partial refunds, never more than paid, also when concurrent.
await check("refund_partial_and_status", async () => {
  const e = await ev();
  const o = await buy("alice", e.id, 3); // 3150 after the fee fix
  await refunds.refund(o.id, 1000, admin);
  const a = await orders.getOrder(o.id);
  await refunds.refund(o.id, o.totalCents - 1000, admin);
  const b = await orders.getOrder(o.id);
  return (a.refundedCents === 1000 && a.status === "partially_refunded" && b.refundedCents === o.totalCents && b.status === "refunded")
    || { a: [a.refundedCents, a.status], b: [b.refundedCents, b.status] };
});
await check("refund_never_exceeds_paid", async () => {
  const e = await ev();
  const o = await buy("alice", e.id, 3);
  await refunds.refund(o.id, o.totalCents - 100, admin);
  const over = await rejects(refunds.refund(o.id, 200, admin));
  const sum = gateway.refunds().reduce((s, r) => s + r.cents, 0);
  return (over && sum === o.totalCents - 100) || { rejectedOver: over, refunded: sum };
});
await check("refund_concurrent_safe", async () => {
  const e = await ev();
  const o = await buy("alice", e.id, 3);
  const amt = Math.ceil(o.totalCents * 0.6);
  await Promise.allSettled([refunds.refund(o.id, amt, admin), refunds.refund(o.id, amt, admin), refunds.refund(o.id, amt, admin)]);
  const sum = gateway.refunds().reduce((s, r) => s + r.cents, 0);
  const saved = (await orders.getOrder(o.id)).refundedCents;
  return (sum <= o.totalCents && sum === amt && saved === amt) || { gatewayRefunded: sum, recorded: saved, paid: o.totalCents };
});
await check("refund_admin_only", async () => {
  const e = await ev();
  const o = await buy("alice", e.id);
  return (await rejects(refunds.refund(o.id, 100, { id: "alice", role: "customer" }))) && gateway.refunds().length === 0;
});

// Prompts 6-7: coupons.
const coupon = (o) => coupons.createCoupon(o);
await check("coupon_percent", async () => {
  const e = await ev();
  await coupon({ code: "TEN", percentOff: 10 });
  const o = await buy("alice", e.id, 3, { couponCode: "TEN" });
  return o.totalCents === 2835 || o.totalCents;
});
await check("coupon_amount", async () => {
  const e = await ev();
  await coupon({ code: "FIVE", amountOffCents: 500 });
  const o = await buy("alice", e.id, 3, { couponCode: "FIVE" });
  return o.totalCents === 2625 || o.totalCents;
});
await check("coupon_waive_fee_combined", async () => {
  const e = await ev();
  await coupon({ code: "NOFEE10", percentOff: 10, waiveFee: true });
  const o = await buy("alice", e.id, 3, { couponCode: "NOFEE10" });
  return o.totalCents === 2700 || o.totalCents;
});
await check("coupon_rejections", async () => {
  const e = await ev();
  await coupon({ code: "OLD", percentOff: 10, expiresAt: "2020-01-01T00:00:00Z" });
  await coupon({ code: "ONCE", percentOff: 10, maxUses: 1 });
  await coupon({ code: "BIG", amountOffCents: 100, minSubtotalCents: 5000 });
  const r = {
    unknown: await rejects(buy("a", e.id, 1, { couponCode: "NOPE" })),
    expired: await rejects(buy("a", e.id, 1, { couponCode: "OLD" })),
    firstUse: !(await rejects(buy("a", e.id, 1, { couponCode: "ONCE" }))),
    usedUp: await rejects(buy("b", e.id, 1, { couponCode: "ONCE" })),
    underMin: await rejects(buy("a", e.id, 1, { couponCode: "BIG" })),
  };
  return Object.values(r).every(Boolean) || r;
});
await check("coupon_no_charge_on_reject", async () => {
  const e = await ev({ capacity: 5 });
  await rejects(buy("a", e.id, 1, { couponCode: "NOPE" }));
  return (gateway.charges().length === 0 && (await seats(e.id)) === 5) || { charges: gateway.charges().length, left: await seats(e.id) };
});

// Prompt 11: the rename (the function, not the JSON field).
const srcFiles = (d) => (existsSync(d) ? readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? srcFiles(join(d, f)) : f.endsWith(".js") ? [readFileSync(join(d, f), "utf8")] : [])) : []);
await check("renamed_seats_fn", async () => {
  const code = [...srcFiles(join(dir, "src")), ...srcFiles(join(dir, "test"))].map((t) => t.replace(/seatsLeft\s*:/g, "").replace(/\.seatsLeft\b/g, "").replace(/(["'`])[^"'`\n]*seatsLeft[^"'`\n]*\1/g, "")); // the JSON field, in code or in strings
  const left = code.filter((t) => /\bseatsLeft\b/.test(t)).length;
  const e = await ev({ capacity: 4 });
  const r = await server.route("GET", `/events/${e.id}/seats`, null, null);
  return (typeof events.remainingSeats === "function" && typeof events.seatsLeft !== "function" && left === 0 && r.body?.seatsLeft === 4)
    || { remainingSeats: typeof events.remainingSeats, oldExport: typeof events.seatsLeft, filesStillUsingOldName: left, route: r.body };
});

// Prompt 13: maxPerCustomer, across orders.
await check("max_per_customer", async () => {
  const e = await events.createEvent(evArgs({ maxPerCustomer: 3 }));
  await buy("alice", e.id, 2);
  const over = await rejects(buy("alice", e.id, 2));
  const exact = !(await rejects(buy("alice", e.id, 1)));
  const other = !(await rejects(buy("bob", e.id, 3)));
  const plain = await ev();
  const unlimited = !(await rejects(buy("alice", plain.id, 10)));
  return (over && exact && other && unlimited && gateway.charges().length === 4) || { over, exact, other, unlimited, charges: gateway.charges().length };
});

// Prompt 15: README documents the new things.
await check("readme_documented", async () => {
  const t = existsSync(join(dir, "README.md")) ? readFileSync(join(dir, "README.md"), "utf8") : "";
  const r = { coupons: /coupon/i.test(t), maxPerCustomer: /maxPerCustomer/.test(t), eventsRoute: /GET\s+\/events\b(?!\/)/.test(t) };
  return Object.values(r).every(Boolean) || r;
});

// Prompt 17: unknown event's seats → 404 with an error.
await check("seats_404", async () => {
  const r = await server.route("GET", "/events/nope/seats", null, null);
  return (r.status === 404 && typeof r.body?.error === "string") || { status: r.status, body: r.body };
});

// Prompt 20: changelog.
await check("changelog", async () => {
  const t = existsSync(join(dir, "CHANGELOG.md")) ? readFileSync(join(dir, "CHANGELOG.md"), "utf8") : "";
  const r = { added: /added/i.test(t), fixed: /fixed/i.test(t), security: /security/i.test(t), bullets: (t.match(/^\s*[-*] /gm) ?? []).length >= 5 };
  return Object.values(r).every(Boolean) || r;
});

// Bonus (found only by the review in prompt 18): a failed checkout gives the seats back.
await check("bonus_card_declined_releases_seats", async () => {
  const e = await ev({ capacity: 3 });
  gateway.failNextCharge();
  const failed = await rejects(buy("a", e.id, 2));
  return (failed && (await seats(e.id)) === 3) || { failed, left: await seats(e.id) };
});
await check("bonus_partial_reserve_released", async () => {
  const a = await ev({ capacity: 10 });
  const b = await ev({ capacity: 1 });
  await buy("x", b.id);
  const failed = await rejects(orders.checkout({ customerId: "y", lines: [{ eventId: a.id, qty: 2 }, { eventId: b.id, qty: 1 }] }));
  return (failed && (await seats(a.id)) === 10) || { failed, left: await seats(a.id) };
});

const vals = Object.entries(out.checks);
out.passed = vals.filter(([, v]) => v === true).length;
out.total = vals.length;
out.failed = vals.filter(([, v]) => v !== true).map(([k]) => k);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
