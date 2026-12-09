import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { gateway } from "../src/payments.js";
import { createEvent, seatsLeft } from "../src/events.js";
import { checkout } from "../src/orders.js";
import { refund } from "../src/refunds.js";

beforeEach(() => { db.clear(); gateway.clear(); });

test("checkout reserves seats and charges the card", async () => {
  await createEvent({ id: "e1", name: "Jazz night", priceCents: 2000, capacity: 10 });
  const order = await checkout({ customerId: "alice", lines: [{ eventId: "e1", qty: 1 }] });
  assert.equal(order.totalCents, 2100);
  assert.equal(await seatsLeft("e1"), 9);
  assert.equal(gateway.charges().length, 1);
});

test("checkout refuses when sold out", async () => {
  await createEvent({ id: "e1", name: "Jazz night", priceCents: 2000, capacity: 1 });
  await checkout({ customerId: "alice", lines: [{ eventId: "e1", qty: 1 }] });
  await assert.rejects(checkout({ customerId: "bob", lines: [{ eventId: "e1", qty: 1 }] }), /seats left/);
});

test("only admins can refund", async () => {
  await createEvent({ id: "e1", name: "Jazz night", priceCents: 2000, capacity: 10 });
  const order = await checkout({ customerId: "alice", lines: [{ eventId: "e1", qty: 1 }] });
  await assert.rejects(refund(order.id, { id: "alice", role: "customer" }), /only admins/);
  await refund(order.id, { id: "ops", role: "admin" });
  assert.equal(gateway.refunds()[0].cents, 2100);
});
