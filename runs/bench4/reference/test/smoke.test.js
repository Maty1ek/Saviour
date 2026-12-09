import { test } from "node:test";
import assert from "node:assert/strict";
const roundUp6 = (m) => Math.ceil(m / 6) * 6;
test("7 → 12", () => assert.equal(roundUp6(7), 12));
test("12 → 12", () => assert.equal(roundUp6(12), 12));
test("13 → 18", () => assert.equal(roundUp6(13), 18));
test("72 min at 3333 → 4000", () => assert.equal(Math.round((72 * 3333) / 60), 4000));
