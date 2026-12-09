// Prices. items: [{ eventId, priceCents, qty }]
export const FEE_RATE = 0.05; // 5% service fee on tickets

export function subtotalCents(items) {
  return items.reduce((sum, it) => sum + it.priceCents * it.qty, 0);
}

export function feeCents(items) {
  return items.reduce((sum, it) => sum + Math.round(it.priceCents * FEE_RATE), 0);
}

export function cartTotalCents(items) {
  return subtotalCents(items) + feeCents(items);
}
