// node --test server/evm-vault/strategy.test.mjs — the Base keeper's own rules (strategy.mjs): what the EVM contracts
// change over the Solana keeper's (whose rules are tested in server/solana-vault/strategy.test.mjs), and its settings.
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "./strategy.mjs";
import * as SOL from "../solana-vault/strategy.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, readNetworkSettings, NETWORK_FILE } from "./config.mjs";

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

// ---------------------------------------------------------------- Base Sepolia's thresholds (2026-12-06, proposal 3)
// The network's settings (network-settings.json) and what they do to the shared rules: a vault fills the thin side once
// others' side is 3 % ahead after a settled close and in the final queue (a streak of 1), leaves below 1 %.
const T3 = parseConfig({ CLUSTER: "base-sepolia", EVM_CHAIN: "base-sepolia" }, readNetworkSettings("base-sepolia")).cfg;
const DFL = parseConfig({ CLUSTER: "base-sepolia", EVM_CHAIN: "base-sepolia" }).cfg;
const tk = (n) => BigInt(Math.round(n * 1e8));
/** Others' exposure of a pool T tokens big with longs `r` ahead (r < 0: shorts ahead). */
const sides = (r, T = 300) => ({ L: tk((T * (1 + r)) / 2), S: tk((T * (1 - r)) / 2) });
const BIG = tk(1e6);

test("settings per network: Base Sepolia's file (3 % ahead for 1 close, out below 1 %); the environment wins; a network without an entry keeps the defaults; the file may hold no key file, typo or bad value", () => {
  const net = readNetworkSettings("base-sepolia");
  const t = parseConfig({ CLUSTER: "base-sepolia", EVM_CHAIN: "base-sepolia" }, net);
  assert.deepEqual(t.errors, []);
  assert.equal(t.cfg.enterBps, 300n); assert.equal(t.cfg.exitBps, 100n); assert.equal(t.cfg.streakCloses, 1);
  assert.deepEqual([...t.cfg.fromNetwork].sort(), ["VAULT_ENTER_BPS", "VAULT_EXIT_BPS", "VAULT_STREAK"]);
  assert.equal(t.cfg.networkSource, "network-settings.json base-sepolia");
  // the environment wins (the e2e, a run by hand); what it leaves unset still comes from the file
  const e = parseConfig({ CLUSTER: "base-sepolia", EVM_CHAIN: "base-sepolia", VAULT_ENTER_BPS: "800" }, net);
  assert.deepEqual(e.errors, []); assert.equal(e.cfg.enterBps, 800n); assert.equal(e.cfg.exitBps, 100n); assert.deepEqual([...e.cfg.fromNetwork].sort(), ["VAULT_EXIT_BPS", "VAULT_STREAK"]);
  // mainnet (no entry): the defaults, the meaning of every rule unchanged
  const mn = parseConfig({ CLUSTER: "base", EVM_CHAIN: "base" }, readNetworkSettings("base"));
  assert.deepEqual(mn.errors, []); assert.equal(mn.cfg.enterBps, 2000n); assert.equal(mn.cfg.exitBps, 500n); assert.equal(mn.cfg.streakCloses, 3); assert.equal(mn.cfg.networkSource, null);
  // every network the shipped file names parses clean (a typo there would stop that network's keeper)
  for (const chain of Object.keys(JSON.parse(fs.readFileSync(NETWORK_FILE, "utf8"))).filter((k) => k !== "_doc"))
    assert.deepEqual(parseConfig({ CLUSTER: chain, EVM_CHAIN: chain }, readNetworkSettings(chain)).errors, [], chain);
  // a file's problems stop the keeper as the environment's do
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bvault-net-")), f = path.join(dir, "n.json");
  fs.writeFileSync(f, JSON.stringify({ x: { VAULT_ENTR_BPS: 300, VAULT_KEEPER_KEY_FILE: "/tmp/k", VAULT_STREAK: 0, VAULT_EXIT_BPS: "1.5" } }));
  const bad = parseConfig({ CLUSTER: "x", EVM_CHAIN: "x" }, readNetworkSettings("x", f));
  assert.equal(bad.errors.length, 4, bad.errors.join(" | "));
  assert.ok(bad.errors.some((m) => /VAULT_ENTR_BPS in n\.json x is not a setting/.test(m)) && bad.errors.some((m) => /VAULT_KEEPER_KEY_FILE in n\.json x: key files and the push target are the host's/.test(m)));
  assert.ok(bad.errors.some((m) => /VAULT_STREAK \(n\.json x\)=0 is outside 1\.\.100/.test(m)) && bad.errors.some((m) => /VAULT_EXIT_BPS \(n\.json x\)="1\.5" is not a whole number/.test(m)));
  // the blind review's trap 2: the entry threshold lowered alone (to the exit's 5 % or below) stops every run
  fs.writeFileSync(f, JSON.stringify({ y: { VAULT_ENTER_BPS: 300 } }));
  assert.match(parseConfig({ CLUSTER: "y", EVM_CHAIN: "y" }, readNetworkSettings("y", f)).errors.join(), /VAULT_EXIT_BPS \(500\) must be below VAULT_ENTER_BPS \(300\)/);
  fs.writeFileSync(f, "{ not json");
  assert.match(readNetworkSettings("y", f).errors.join(), /n\.json is not JSON/);
  assert.deepEqual(readNetworkSettings("y", path.join(dir, "none.json")), { values: {}, source: null, errors: [] }, "no file: the defaults");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("streak 1 is the least: the lead must show after a settled close AND in the final queue — the close it first shows, the vault waits (one close later); then it enters with V*, about half the lead (the funding-maximising size, unchanged)", () => {
  // NVDA as it stood on 2026-12-06 after the queue (longs 122.57, shorts 115.00) plus a faucet-sized Hedge of 100 NVDAc
  const L = tk(122.57), S = tk(215.0);
  const first = K.decide({ kind: K.STOCK, L, S, streak: { long: 0, short: 0 }, base: 0n, cap: BIG, otherOut: true, cfg: T3 });
  assert.equal(first.action, "wait"); assert.match(first.reason, /shorts ahead 27% for 0 closes; enters after 1/);
  const st = K.updateStreaks({ day: 5, long: 0, short: 0 }, { lastSettled: 6, settledDays: [6], L, S }, T3);
  assert.deepEqual(st, { day: 6, long: 0, short: 1 });
  const d = K.decide({ kind: K.STOCK, L, S, streak: st, base: 0n, cap: BIG, otherOut: true, cfg: T3 });
  assert.equal(d.action, "enter"); assert.equal(d.target, K.vStar(L, S, K.STOCK));
  const frac = Number(d.target) / Number(S - L);
  assert.ok(frac > 0.46 && frac < 0.48, `V* fills ${frac} of the lead`);
  // r → 0: half; at 3 %: 49.6 %; never the whole lead (that would leave the vault no funding to earn)
  for (const r of [0.03, 0.2, 0.5]) { const p = sides(-r); const f = Number(K.vStar(p.L, p.S, K.STOCK)) / Number(p.S - p.L); assert.ok(f > 0.4 && f < 0.5, `${r}: ${f}`); }
  // the defaults (mainnet): the same pool after one close still waits for three
  assert.match(K.decide({ kind: K.STOCK, L, S, streak: st, base: 0n, cap: BIG, otherOut: true, cfg: DFL }).reason, /enters after 3/);
});

test("Base Sepolia's thresholds: in at 3 % ahead, held from 1 % to 3 %, out below 1 % (or the other side ahead); capped by what it may hold", () => {
  const at = (r, base, streak = { long: 1, short: 0 }, cap = BIG) => { const p = sides(r); return K.decide({ kind: K.STABLE, ...p, streak, base, cap, otherOut: true, cfg: T3 }); };
  assert.equal(at(0.029, 0n).action, "stay-out"); assert.match(at(0.029, 0n).reason, /enters only when longs are 3% ahead/);
  assert.equal(at(0.03, 0n).action, "enter");
  assert.equal(at(0.03, 0n, { long: 0, short: 0 }).action, "wait", "no settled close ahead yet");
  const inPos = at(0.035, 0n).target;
  for (const r of [0.029, 0.02, 0.011, 0.01]) assert.notEqual(at(r, inPos).action, "exit", `${r}: between the thresholds it stays`);
  assert.equal(at(0.0099, inPos).action, "exit"); assert.equal(at(-0.05, inPos).action, "exit");
  // in the band it does not add (a top-up needs the entry's conditions); above the lead it reduces (unmatched)
  assert.ok(["hold", "reduce"].includes(at(0.02, inPos).action) && at(0.02, inPos).target <= inPos);
  const capped = at(0.27, 0n, { long: 1, short: 0 }, tk(10));
  assert.equal(capped.action, "enter"); assert.equal(capped.target, tk(10)); assert.match(capped.reason, /capped at 10/);
});

test("no flapping: a pool whose lead moves inside 1–3 % from close to close never takes the vault in or out; it is in from the close after 3 % until a close below 1 %", () => {
  // settled r after each close = the final queue at the next gap (nobody enters in between)
  const run = (rs, base = 0n) => {
    let streak = { day: 0, long: 0, short: 0 };
    return rs.map((r, i) => {
      const p = sides(r);
      streak = K.updateStreaks(streak, { lastSettled: i + 1, settledDays: [i + 1], ...p }, T3);
      const d = K.decide({ kind: K.STABLE, ...p, streak, base, cap: BIG, otherOut: true, cfg: T3 });
      if (!["stay-out", "wait"].includes(d.action)) base = d.target;
      return { r, action: d.action, in: base >= T3.minTokens };
    });
  };
  const s = run([0.005, 0.035, 0.02, 0.015, 0.029, 0.011, 0.009, 0.029, 0.032]);
  assert.deepEqual(s.map((x) => x.in), [false, true, true, true, true, true, false, false, true], JSON.stringify(s));
  assert.deepEqual(s.filter((x) => x.action === "enter" || x.action === "exit").map((x) => `${x.action}@${x.r}`), ["enter@0.035", "exit@0.009", "enter@0.032"]);
  // two closes alternating inside the band, for ten closes: in stays in, out stays out
  const alt = Array.from({ length: 10 }, (_, i) => (i % 2 ? 0.012 : 0.029));
  assert.ok(run([0.04, ...alt]).slice(1).every((x) => x.in && x.action !== "exit" && x.action !== "enter"));
  assert.ok(run([0.005, ...alt]).every((x) => !x.in));
  // around the entry level itself (2.9 % ↔ 3.1 %): it enters once and stays
  const edge = run(Array.from({ length: 10 }, (_, i) => (i % 2 ? 0.029 : 0.031)));
  assert.equal(edge.filter((x) => x.action === "enter").length, 1); assert.ok(edge.every((x) => x.action !== "exit"));
});

test("never both vaults newly in on one pool at the lower thresholds (the keeper's order: the vault that is in decides first, the other sees its target)", () => {
  const min = T3.minTokens;
  const both = (r, base, streak = { long: 1, short: 1 }) => {
    const p = sides(r), dec = [null, null];
    for (const k of K.decideOrder(base[K.STABLE], base[K.STOCK], min)) {
      const o = 1 - k, otherOut = !((dec[o] ? dec[o].target : base[o]) >= min);
      dec[k] = K.decide({ kind: k, ...p, streak, base: base[k], cap: BIG, otherOut, cfg: T3 });
    }
    return dec.map((d, k) => (["stay-out", "wait"].includes(d.action) ? base[k] : d.target));
  };
  const stockIn = K.vStar(...Object.values(sides(-0.1)), K.STOCK), stableIn = K.vStar(...Object.values(sides(0.1)), K.STABLE);
  for (let i = -80; i <= 80; i++) {
    const r = i / 200;   // −40 % … +40 %
    for (const base of [[0n, 0n], [0n, stockIn], [stableIn, 0n]]) {
      const after = both(r, base);
      assert.ok(!(after[0] >= min && after[1] >= min), `r ${r} from ${base}: both in (${after})`);
    }
  }
  // the turn: the stock vault in, longs now 10 % ahead after a close: it leaves and the stable vault takes the short side
  // at the same close (one in after it)
  const turn = both(0.1, [0n, stockIn]);
  assert.equal(turn[K.STOCK], 0n); assert.ok(turn[K.STABLE] >= min);
});

test("the turnover cap still binds: a priced top-up's half/half is bought at once only through the allowance its deposit carries (without it, the day's 25 % share caps the trade)", () => {
  // the NVDA stock vault on 2026-12-06 ($1,666: $833 + 6.0 NVDAc at $138.81) after a $12,500 USDC top-up is priced
  const value = 13_881_000_000n, usd = (n) => BigInt(Math.round(n * 1e6));
  const usdcOwn = usd(833 + 12_500), loose = tk(6.0), nav = usdcOwn + K.usdOf(loose, value, m);
  const q = K.stockRebalance({ usdcOwn, looseStock: loose, inPool: 0n, value, m, bandBps: T3.bandBps, minTokens: T3.minTokens });
  assert.ok(q?.buy && q.usdc > usd(6000) && q.usdc < usd(6400), JSON.stringify(q, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  const dayPart = (nav * 2500n) / 10_000n;
  assert.deepEqual(K.fitTurnover(q, dayPart + usd(12_500), 0n, value, m, T3.minTokens).capped, false, "the deposit's allowance (flowLeft) covers it");
  const capped = K.fitTurnover(q, dayPart, 0n, value, m, T3.minTokens);
  assert.equal(capped.capped, true); assert.ok(capped.q.usdc <= dayPart);
});

test("a change of the entry threshold restarts the streaks from the latest settled close (a count at 20 % is no count at 3 %, nor the other way): never more than the closes counted at it", () => {
  assert.equal(K.streakFrom({ day: 9, long: 0, short: 0, enterBps: 2000 }, T3), null);
  assert.equal(K.streakFrom({ day: 9, long: 0, short: 0 }, T3), null, "a record from before the threshold was kept");
  const kept = { day: 9, long: 2, short: 0, enterBps: 300 };
  assert.equal(K.streakFrom(kept, T3), kept);
  assert.equal(K.streakFrom({ day: 9, long: 3, short: 0, enterBps: 300 }, DFL), null, "lowered at 3 %, raised back to 20 %: counted again");
  // counted again at the latest close: 1 if ahead there at the new threshold (as for a close the keeper missed)
  const p = sides(0.035), q = sides(0.02);
  assert.deepEqual(K.updateStreaks(K.streakFrom(undefined, T3) ?? { day: 0, long: 0, short: 0 }, { lastSettled: 9, settledDays: [3, 6, 9], ...p }, T3), { day: 9, long: 1, short: 0 });
  assert.deepEqual(K.updateStreaks({ day: 0, long: 0, short: 0 }, { lastSettled: 9, settledDays: [9], ...q }, T3), { day: 9, long: 0, short: 0 });
});
