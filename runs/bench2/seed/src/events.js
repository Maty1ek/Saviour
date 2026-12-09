import { db } from "./db.js";

// An event: { id, name, priceCents, capacity, sold }
export async function createEvent({ id, name, priceCents, capacity }) {
  if (!id || !name) throw new Error("id and name are required");
  if (!Number.isInteger(priceCents) || priceCents < 0) throw new Error("priceCents must be a non-negative integer");
  if (!Number.isInteger(capacity) || capacity < 1) throw new Error("capacity must be a positive integer");
  const event = { id, name, priceCents, capacity, sold: 0 };
  await db.put("events", event);
  return event;
}

export async function getEvent(id) {
  const event = await db.get("events", id);
  if (!event) throw new Error(`no event ${id}`);
  return event;
}

export async function seatsLeft(id) {
  const event = await getEvent(id);
  return event.capacity - event.sold;
}
