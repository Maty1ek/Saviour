import { db } from "./db.js";
import { getEvent } from "./events.js";
import { cartTotalCents } from "./cart.js";
import { reserve } from "./tickets.js";
import { gateway } from "./payments.js";

let nextId = 1;

// Buy tickets. lines: [{ eventId, qty }]. Prices come from the events, never from the client.
export async function checkout({ customerId, lines }) {
  if (!customerId) throw new Error("customerId is required");
  if (!lines?.length) throw new Error("empty cart");
  const items = [];
  for (const { eventId, qty } of lines) {
    const event = await getEvent(eventId);
    items.push({ eventId, priceCents: event.priceCents, qty });
  }
  for (const it of items) await reserve(it.eventId, it.qty);
  const totalCents = cartTotalCents(items);
  const charge = await gateway.charge(customerId, totalCents);
  const order = {
    id: `o${nextId++}`, customerId, items, totalCents,
    chargeId: charge.id, status: "paid", createdAt: new Date().toISOString(),
  };
  await db.put("orders", order);
  return order;
}

export async function getOrder(id) {
  const order = await db.get("orders", id);
  if (!order) throw new Error(`no order ${id}`);
  return order;
}
