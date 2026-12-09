import { db } from "./db.js";
import { getEvent } from "./events.js";

// Reserve qty seats for an event. Throws if there aren't enough left.
export async function reserve(eventId, qty) {
  if (!Number.isInteger(qty) || qty < 1) throw new Error("qty must be a positive integer");
  const event = await getEvent(eventId);
  if (event.sold + qty > event.capacity) throw new Error(`only ${event.capacity - event.sold} seats left`);
  await db.update("events", eventId, { sold: event.sold + qty });
}

// Give seats back (e.g. after a cancelled order).
export async function release(eventId, qty) {
  const event = await getEvent(eventId);
  await db.update("events", eventId, { sold: Math.max(0, event.sold - qty) });
}
