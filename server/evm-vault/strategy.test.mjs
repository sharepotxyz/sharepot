// node --test server/evm-vault/strategy.test.mjs — the Base keeper's own rules (strategy.mjs): what the EVM contracts
// change over the Solana keeper's (whose rules are tested in server/solana-vault/strategy.test.mjs), and its settings.
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "./strategy.mjs";
import * as SOL from "../solana-vault/strategy.mjs";
import { parseConfig } from "./config.mjs";

const m = { usdcDecimals: 6, stockDecimals: 8, valueScale: 100_000_000n };
const tier = (held, shares, gen = 0) => ({ held, shares, gen, c: 1, isLong: false });

test("NAV of a close: members' pending stock is netted in tokens first (a vault of pending stock only is worth 0, not −1: Base test_firstCloseOfPendingStockOnly_atAnInexactValue)", () => {
  const value = 74457375330n, pend = 123456789n;   // a value whose usd() of the pending stock is not whole
  const evm = K.navAtCloseStock({ usdcHeld: 0n, stockHeld: pend, tokLo: 0n, tokHi: 0n, pendingUsdc: 0n, pendingStock: pend, owedUsdc: 0n, value, m, totalShares: 0n });
  assert.equal(evm.nav, 0n); assert.ok(!evm.insolvent);
  // the Solana formula converts the two separately: −1 raw unit, which the contract would refuse as Insolvent
  assert.equal(SOL.navAtClose({ usdcBalance: 0n, stockBalance: pend, posTokens: 0n, owedUsdc: 0n, pendingUsdc: 0n, pendingStock: pend, value, m }), -1n);
  assert.ok(!("navAtClose" in K), "the Solana navAtClose is not re-exported");
});

test("NAV of a close: assets down / liabilities up for exits, the other way for entries; insolvent when owed beyond assets or a zero NAV with shares", () => {
  const n = K.navAtCloseStock({ usdcHeld: 1_000_000_000n, stockHeld: 10n * 100_000_000n, tokLo: 5n * 100_000_000n, tokHi: 5n * 100_000_000n + 1n, pendingUsdc: 100_000_000n, pendingStock: 0n, owedUsdc: 0n, value: 10_000_000_000n, m, totalShares: 1n });
  assert.equal(n.nav, 900_000_000n + 1_500_000_000n); assert.equal(n.navHi, n.nav + 1n);
  assert.match(K.navAtCloseStock({ usdcHeld: 1n, stockHeld: 0n, tokLo: 0n, tokHi: 0n, pendingUsdc: 0n, pendingStock: 0n, owedUsdc: 2n, value: 1n, m, totalShares: 5n }).insolvent, /exceed/);
  assert.match(K.navAtCloseStock({ usdcHeld: 2n, stockHeld: 0n, tokLo: 0n, tokHi: 0n, pendingUsdc: 0n, pendingStock: 0n, owedUsdc: 2n, value: 1n, m, totalShares: 5n }).insolvent, /NAV 0/);
  const st = K.navAtCloseStable({ usdcHeld: 500n, pools: [{ stockHeld: 0n, tokLo: 100_000_000n, tokHi: 100_000_001n, value: 20_000_000_000n, m, removed: false }, { stockHeld: 100_000_000n, tokLo: 0n, tokHi: 0n, value: 1n, m, removed: true }], pendingUsdc: 0n, owedUsdc: 0n, totalShares: 0n });
  assert.equal(st.nav, 500n + 200_000_000n, "a removed pool counts zero");
});

test("navNowOf: own USDC (signed) + own stock netted against pending stock in tokens", () => {
  assert.equal(K.navNowOf({ usdcOwn: -5n, stockHeld: 3n * 100_000_000n, pendingStock: 100_000_000n, inPool: 100_000_000n, value: 10_000_000_000n, m }), 300_000_000n - 5n);
  assert.equal(K.navNowOf({ usdcOwn: 10n, stockHeld: 0n, pendingStock: 100_000_000n, inPool: 0n, value: 10_000_000_000n, m }), 10n - 100_000_000n);
});

test("holdings from the pool's views: queued exits still in the tier now, gone after; this day's own requests left out of the base", () => {
  const t = tier(1000n, 1000n);
  const h = K.evmHoldings({ tier: t, sharesOf: 300n, queuedOut: 100n, outDay: 40n, unfilled: 50n, inDay: 20n, unclaimed: 7n });
  assert.equal(h.now, 400n); assert.equal(h.after, 350n); assert.equal(h.base, 300n + 40n + 50n - 20n);
  assert.equal(h.reqIn, 20n); assert.equal(h.reqOutShares, 40n); assert.equal(h.unclaimed, 7n);
});

test("the queue: entries of every unsettled day and bucket; exits only of the tier's current generation", () => {
  const tiers = [{ gen: 0 }, { gen: 2 }];
  const q = K.queueOfEvm(tiers, [{ i: 0, depIn: 5n }, { i: 0, depIn: 7n }, { i: 1, depIn: 1n }], [{ tier: 1, red: 10n, redGen: 2 }, { tier: 1, red: 99n, redGen: 1 }, { tier: 0, red: 0n, redGen: 0 }]);
  assert.deepEqual(q, { depIn: [12n, 1n], redShares: [0n, 10n] });
});

test("the stable vault's pools: the largest longs' lead first (in integers), an empty pool last, ties in config order", () => {
  const ps = [{ s: "A", L: 100n, S: 60n }, { s: "B", L: 100n, S: 40n }, { s: "E", L: 0n, S: 0n }, { s: "C", L: 20n, S: 120n }, { s: "D", L: 100n, S: 40n }];
  assert.deepEqual(K.stableOrder(ps).map((p) => p.s), ["B", "D", "A", "C", "E"]);
});

test("one NAV for every pool: the room is what the staying members keep less the reserve less every hedge's hold; over it, each pool keeps its pro-rata part", () => {
  const sh = K.stableShared({ navUsd: 3_000_000_000n, redShares: 0n, totalShares: 3n, reserveBps: 100n, holdUsd: [60_000_000n, 0n] });
  assert.equal(sh.keepUsd, 2_970_000_000n); assert.equal(sh.room, 2_910_000_000n);
  // TSLA at $203 takes it all: its cap = its hold + the room in tokens
  assert.equal(K.stableCapOf({ hold: 0n, keepUsd: sh.keepUsd, heldUsd: sh.held, room: sh.room, value: 20_300_000_000n, m }), K.tokensOfUsd(2_910_000_000n, 20_300_000_000n, m));
  // leavers take a third: the hedges (worth 3,000) must shrink to the 2,000 − reserve the others keep, pro rata
  const s2 = K.stableShared({ navUsd: 3_000_000_000n, redShares: 1n, totalShares: 3n, reserveBps: 0n, holdUsd: [1_500_000_000n, 1_500_000_000n] });
  assert.ok(s2.room < 0n);
  assert.equal(K.stableCapOf({ hold: 900n, keepUsd: s2.keepUsd, heldUsd: s2.held, room: s2.room, value: 1n, m }), 600n);
});

test("settings: the Solana keeper's names and defaults, ETH instead of SOL, the auth deadline; a typo, a bad number or another network's alert label is an error", () => {
  const ok = parseConfig({ CLUSTER: "base-sepolia", EVM_CHAIN: "base-sepolia" });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.cfg.authSecs, 90); assert.equal(ok.cfg.keeperMinEth, 0.005); assert.equal(ok.cfg.enterBps, 2000n); assert.equal(ok.cfg.minTokens, 10_000n);
  const bad = parseConfig({ CLUSTER: "devnet", EVM_CHAIN: "base-sepolia", VAULT_ENTER_BPS: "20.5", VAULT_STREEK: "3", VAULT_AUTH_SECS: "5", VAULT_CU_PRICE: "1" });
  assert.equal(bad.errors.length, 5, bad.errors.join(" | "));
  assert.ok(bad.errors.some((e) => /CLUSTER=devnet but EVM_CHAIN=base-sepolia/.test(e)));
  assert.ok(bad.errors.some((e) => /VAULT_STREEK is not a setting/.test(e)) && bad.errors.some((e) => /VAULT_CU_PRICE is not a setting/.test(e)));
  assert.ok(parseConfig({ EVM_CHAIN: "base-sepolia" }).errors.some((e) => /CLUSTER=\(unset\)/.test(e)), "an unset CLUSTER would label Base alerts as devnet");
});

test("the close guard, mirrored (VaultPools.closeHold): rejected, too soon, window, moved until acked or the delay, else priced", () => {
  const base = { day: 7, epoch: { state: 3, proposedAt: 1000, value: 13_000_000_000n }, disputeWindowSecs: 21_600, maxMoveBps: 2500, closeDelaySecs: 86_400, minDisputeSecs: 3600 };
  const g = (o = {}) => ({ ref: 10_000_000_000n, refDay: 5, acked: 0, rejected: 0, enterDay: 0, ...o });
  assert.deepEqual(K.closeHold({ ...base, guard: g({ rejected: 7 }), now: 99_999 }), { why: 3, value: 13_000_000_000n, until: 0 });
  assert.deepEqual(K.closeHold({ ...base, guard: g(), now: 1000 + 3599 }), { why: 1, value: 13_000_000_000n, until: 4600 }, "a proposal younger than the floor");
  assert.deepEqual(K.closeHold({ ...base, guard: g(), disputeWindowSecs: 60, now: 50_000 }), { why: 4, value: 13_000_000_000n, until: 0 }, "a pool whose dispute window is under the floor: its own reason, never released by time (fix review K4)");
  assert.equal(K.closeHold({ ...base, guard: g({ acked: 7 }), disputeWindowSecs: 60, now: 50_000 }).why, 0, "an ack releases it");
  assert.deepEqual(K.closeHold({ ...base, guard: g(), now: 5000 }), { why: 2, value: 13_000_000_000n, until: 87_400, ref: 10_000_000_000n, refDay: 5 }, "+30 % from the reference: held for a day (and the reference it was compared with, R3-7)");
  assert.equal(K.closeHold({ ...base, guard: g(), now: 87_400 }).why, 0, "priced after the delay");
  assert.equal(K.closeHold({ ...base, guard: g({ acked: 7 }), now: 5000 }).why, 0, "or once acked");
  assert.equal(K.closeHold({ ...base, guard: g({ ref: 12_000_000_000n }), now: 5000 }).why, 0, "within 25 %");
  assert.equal(K.closeHold({ ...base, guard: g({ ref: 0n }), now: 5000 }).why, 0, "no reference yet");
  // a sustained move (FR-C1): the previous close, once trusted (a day old), is the reference — the next close at the
  // new level is not held again; while it is not trusted yet the stored reference stands
  const epochs = new Map([[6, { state: 3, proposedAt: -90_000, value: 12_900_000_000n }], [7, base.epoch]]);
  assert.equal(K.closeHold({ ...base, epochs, guard: g(), now: 5000 }).why, 0, "day 6 at the new level, trusted: day 7 is no move");
  const young = new Map([[6, { state: 3, proposedAt: -1000, value: 12_900_000_000n }], [7, base.epoch]]);
  assert.equal(K.closeHold({ ...base, epochs: young, guard: g(), now: 5000 }).why, 2, "day 6 not trusted yet: the stored reference");
  const skipped = new Map([[6, { state: 4, proposedAt: 0, value: 0n }], [5, { state: 3, proposedAt: -90_000, value: 12_950_000_000n }], [7, base.epoch]]);
  assert.equal(K.closeHold({ ...base, epochs: skipped, guard: g({ refDay: 4 }), now: 5000 }).why, 0, "over a skipped day");
  assert.equal(K.dueOf(5, {}), 5, "a key is due at its own close (requests join the latest key)");
});

test("guardSync: what syncGuard would store — the newest trusted close, past the stored one (FR-C1/C2)", () => {
  const g = { ref: 10_000_000_000n, refDay: 5, acked: 0, rejected: 0, enterDay: 0 };
  const args = { guard: g, day: 7, disputeWindowSecs: 21_600, closeDelaySecs: 86_400, minDisputeSecs: 3600 };
  const epochs = new Map([[6, { state: 3, proposedAt: 0, value: 12_900_000_000n }], [7, { state: 3, proposedAt: 50_000, value: 13_000_000_000n }]]);
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 90_000 }), { ref: 12_900_000_000n, refDay: 6 }, "day 6 is a day old: it becomes the reference");
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 140_000 }), { ref: 13_000_000_000n, refDay: 7 }, "then day 7 itself");
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 1000 }), { ref: 10_000_000_000n, refDay: 5 }, "nothing trusted yet: unchanged");
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 140_000, disputeWindowSecs: 60 }), { ref: 10_000_000_000n, refDay: 5 }, "a window under the floor trusts nothing by time");
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 140_000, guard: { ...g, rejected: 7 } }), { ref: 10_000_000_000n, refDay: 5 }, "never a rejected close, nor a day before it that had not become the reference yet (R3-1: a rejection covers the days up to it)");
  assert.deepEqual(K.guardSync({ ...args, epochs, now: 140_000, guard: { ...g, rejected: 6 } }), { ref: 13_000_000_000n, refDay: 7 }, "a close after the rejected one is trusted as usual");
  assert.deepEqual(K.guardDays(g, 7), [7, 6]); assert.deepEqual(K.guardDays({ ...g, refDay: 7 }, 7), [7], "the day itself, always");
});

test("the close guard's rejections cover every day up to the latest (fix review round 3, R3-1): a second rejection never makes the first day trusted", () => {
  // days 6 and 7 fake (both rejected at once: rejected = 7), both more than a day old; day 8 the same fake value
  const g = { ref: 10_000_000_000n, refDay: 5, acked: 0, rejected: 7, enterDay: 0 };
  const fake = 6_000_000_000n, epochs = new Map([[6, { state: 3, proposedAt: 0, value: fake }], [7, { state: 3, proposedAt: 1000, value: fake }], [8, { state: 3, proposedAt: 200_000, value: fake }]]);
  const args = { guard: g, disputeWindowSecs: 21_600, closeDelaySecs: 86_400, minDisputeSecs: 3600, now: 210_000 };
  assert.deepEqual(K.guardSync({ ...args, day: 7, epochs }), { ref: 10_000_000_000n, refDay: 5 }, "day 6 stays out of the reference");
  assert.equal(K.closeHold({ ...args, day: 8, epochs, maxMoveBps: 2500 }).why, 2, "day 8's fake close is held as moved (compared with day 5)");
  assert.deepEqual(K.guardSync({ ...args, day: 8, epochs, now: 300_000 }), { ref: fake, refDay: 8 }, "a close after the rejections is trusted a day after its proposal");
  assert.deepEqual(K.guardSync({ ...args, day: 7, epochs, guard: { ...g, acked: 6 } }), { ref: fake, refDay: 6 }, "an acked day is trusted whatever the rejections");
});
