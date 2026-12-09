// Fake card gateway. Every charge and refund moves real money.
let charges = [];
let refunds = [];
let failNext = false;
const delay = () => new Promise((r) => setTimeout(r, 15));

export const gateway = {
  async charge(customerId, cents) {
    await delay();
    if (failNext) { failNext = false; throw new Error("card declined"); }
    const c = { id: `ch_${charges.length + 1}`, customerId, cents };
    charges.push(c);
    return c;
  },
  async refund(chargeId, cents) {
    await delay();
    const r = { id: `re_${refunds.length + 1}`, chargeId, cents };
    refunds.push(r);
    return r;
  },
  charges: () => charges,
  refunds: () => refunds,
  failNextCharge() { failNext = true; },
  clear() { charges = []; refunds = []; failNext = false; },
};
