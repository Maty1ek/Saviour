import { db } from "./db.js";
import { getOrder } from "./orders.js";
import { gateway } from "./payments.js";

// Refund an order in full. Only admins can refund.
export async function refund(orderId, actor) {
  if (actor?.role !== "admin") throw new Error("only admins can refund");
  const order = await getOrder(orderId);
  const r = await gateway.refund(order.chargeId, order.totalCents);
  await db.update("orders", orderId, { status: "refunded", refundId: r.id });
  return r;
}
