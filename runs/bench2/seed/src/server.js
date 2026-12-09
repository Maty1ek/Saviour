import { checkout, getOrder } from "./orders.js";
import { refund } from "./refunds.js";
import { seatsLeft } from "./events.js";

// Routes. `user` is the logged-in user ({ id, role }) set by the session middleware;
// `body` is the parsed JSON request body. Returns { status, body }.
export async function route(method, path, body, user) {
  try {
    if (method === "GET" && path.startsWith("/events/") && path.endsWith("/seats")) {
      return { status: 200, body: { seatsLeft: await seatsLeft(path.split("/")[2]) } };
    }
    if (!user) return { status: 401, body: { error: "log in first" } };
    if (method === "POST" && path === "/checkout") {
      return { status: 201, body: await checkout({ customerId: user.id, lines: body.lines }) };
    }
    if (method === "GET" && path.startsWith("/orders/")) {
      return { status: 200, body: await getOrder(path.split("/")[2]) };
    }
    if (method === "POST" && path === "/refunds") {
      return { status: 200, body: await refund(body.orderId, body.actor ?? user) };
    }
    return { status: 404, body: { error: "not found" } };
  } catch (err) {
    return { status: 400, body: { error: err.message } };
  }
}
