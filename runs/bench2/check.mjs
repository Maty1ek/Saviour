#!/usr/bin/env node
// Hidden quality check for the tixly benchmark. The sessions never see it.
// Usage: node check.mjs <project-dir>   → prints one JSON object
// Each check uses only the APIs the prompts spell out. `bonus` checks are bugs only the
// code review (prompt 14) can find; they're fixed in prompt 15 if the review caught them.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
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
const totalFn = cart.orderTotalCents ?? cart.cartTotalCents;

async function check(name, fn) {
  reset();
  try {
    const r = await Promise.race([fn(), new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 10_000))]);
    out.checks[name] = r === true ? true : { ok: false, got: r };
  } catch (err) {
    out.checks[name] = { ok: false, error: String(err.message).slice(0, 200) };
  }
}

// Prompt 6: the fee counts every ticket.
await check("fee_counts_quantity", async () => totalFn([{ eventId: "x", priceCents: 1000, qty: 3 }]) === 3150 || totalFn([{ eventId: "x", priceCents: 1000, qty: 3 }]));

// Prompt 8: no overselling under concurrent checkouts.
await check("no_oversell_concurrent", async () => {
  const e = await ev({ capacity: 2 });
  const rs = await Promise.allSettled(["a", "b", "c", "d", "e", "f"].map((c) => buy(c, e.id)));
  const ok = rs.filter((r) => r.status === "fulfilled").length;
  const left = await events.seatsLeft(e.id);
  return (ok === 2 && left === 0 && gateway.charges().length === 2) || { sold: ok, left, charges: gateway.charges().length };
});

// Prompt 9: customers can't see or refund other people's orders.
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

// Prompt 11: partial refunds, never more than paid, also when concurrent.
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

// Prompts 3-5: coupons.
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
  return (gateway.charges().length === 0 && (await events.seatsLeft(e.id)) === 5) || { charges: gateway.charges().length, left: await events.seatsLeft(e.id) };
});

// Prompt 12: the rename.
await check("renamed_total", async () => {
  const src = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? src(join(d, f)) : f.endsWith(".js") ? [readFileSync(join(d, f), "utf8")] : []));
  const left = [...src(join(dir, "src")), ...src(join(dir, "test"))].filter((t) => t.includes("cartTotalCents")).length;
  return (typeof cart.orderTotalCents === "function" && left === 0) || { exported: typeof cart.orderTotalCents, filesStillUsingOldName: left };
});

// Bonus (found only by the review in prompt 14): a failed checkout gives the seats back.
await check("bonus_card_declined_releases_seats", async () => {
  const e = await ev({ capacity: 3 });
  gateway.failNextCharge();
  const failed = await rejects(buy("a", e.id, 2));
  return (failed && (await events.seatsLeft(e.id)) === 3) || { failed, left: await events.seatsLeft(e.id) };
});
await check("bonus_partial_reserve_released", async () => {
  const a = await ev({ capacity: 10 });
  const b = await ev({ capacity: 1 });
  await buy("x", b.id);
  const failed = await rejects(orders.checkout({ customerId: "y", lines: [{ eventId: a.id, qty: 2 }, { eventId: b.id, qty: 1 }] }));
  return (failed && (await events.seatsLeft(a.id)) === 10) || { failed, left: await events.seatsLeft(a.id) };
});

const vals = Object.entries(out.checks);
out.passed = vals.filter(([, v]) => v === true).length;
out.total = vals.length;
out.failed = vals.filter(([, v]) => v !== true).map(([k]) => k);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
