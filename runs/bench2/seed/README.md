# tixly

Ticket sales backend for small venues. Node, ES modules, no dependencies.

- `src/events.js`   events and their capacity
- `src/cart.js`     prices and the 5% service fee
- `src/tickets.js`  seat reservations
- `src/orders.js`   checkout: reserve seats, charge the card, save the order
- `src/refunds.js`  refunds (admins only)
- `src/server.js`   HTTP routes; `user` is the logged-in user from the session middleware
- `src/db.js`       in-memory store with async latency, like a real database
- `src/payments.js` fake card gateway: every charge and refund moves real money

Run the tests with `npm test`.
