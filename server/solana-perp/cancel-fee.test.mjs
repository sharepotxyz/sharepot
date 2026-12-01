// cancelGross: the amount a cancel took back, from the refund the program's event carries (black-box 12-01).
import { test } from "node:test";
import assert from "node:assert/strict";
import { cancelGross } from "./cancel-fee.mjs";

const refundOf = (a, bps) => a - (a * BigInt(bps)) / 10000n;   // the program: refund = amount - floor(amount x fee / 10000)

test("cancelGross inverts the program's fee for every amount (0.1 % and 1 %)", () => {
  for (const bps of [10, 100]) for (const a of [1n, 7n, 999n, 1000n, 1001n, 99_999n, 100_000_000n, 123_456_789n, 10n ** 15n + 3n]) {
    const g = BigInt(cancelGross(refundOf(a, bps).toString(), bps, false));
    assert.equal(refundOf(g, bps), refundOf(a, bps), `bps ${bps} amount ${a}`);
    assert.ok(g - refundOf(a, bps) >= 0n, "the fee is never negative");
  }
});
test("the black-box case: 1 SPYx cancelled at 0.1 % shows a 0.001 fee, not -0.999", () => {
  assert.equal(cancelGross("99900000", 10, false), "100000000");
});
test("treasury and a zero fee rate: no fee; unknown rate: null (the page then shows no fee rather than a wrong one)", () => {
  assert.equal(cancelGross("5000", 10, true), "5000");
  assert.equal(cancelGross("5000", 0, false), "5000");
  assert.equal(cancelGross("5000", null, false), null);
  assert.equal(cancelGross(null, 10, false), null);
});
