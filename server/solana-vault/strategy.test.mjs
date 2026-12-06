// node --test server/solana-vault/strategy.test.mjs — the vault keeper's rules (strategy.mjs), table-driven: empty pool,
// one side zero, skipped days in streaks, rounding to raw units, both directions (stable vault / stock vault mirror).
import test from "node:test";
import assert from "node:assert/strict";
import * as K from "./strategy.mjs";

const T8 = 100_000_000n;                                 // one token (8 decimals)
const tok = (x) => BigInt(Math.round(x * 1e8));
const usd = (x) => BigInt(Math.round(x * 1e6));
const M = { usdcDecimals: 6, stockDecimals: 8, valueScale: 100_000_000n, tradeBoundBps: 300 };
const V100 = 100n * T8;                                   // $100 a token (value 1e10, value_scale 1e8)
const cfg = K.DEFAULTS;
const tier = (c, isLong, held, shares = held * 10_000_000_000n, gen = 0) => ({ c, isLong, gen, held, shares });
// launch tiers: long 3x (c 2), long 2x (c 1), hedge (c 1 short), short 1x (c 2), short 2x (c 3)
const poolOf = (held) => ({ hedgeTier: 2, fundingBps: 10, tiers: [tier(2, true, held[0]), tier(1, true, held[1]), tier(1, false, held[2]), tier(2, false, held[3]), tier(3, false, held[4])] });
const day = (dep = [], red = [], redGen = [0, 0, 0, 0, 0]) => ({
  batches: [0, 1, 2, 3, 4].map((i) => [{ depIn: dep[i] ?? 0n }, { depIn: 0n }]), redQueued: [0, 1, 2, 3, 4].map((i) => [red[i] ?? 0n, 0n]), redGen,
});

test("isqrt: exact floor square roots, small and huge", () => {
  for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 99n, 100n, 101n]) {
    const r = K.isqrt(n);
    assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n, `isqrt(${n}) = ${r}`);
  }
  for (const n of [10n ** 36n, 10n ** 38n + 12345n, (1n << 127n) - 1n, 999_999_999_999_999_999_999n]) {
    const r = K.isqrt(n);
    assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n);
  }
  assert.throws(() => K.isqrt(-1n));
});

test("V* = T(√(1+r)−1) maximises the funding a vault collects, H(D−H)/(T+H), in raw units, both directions", () => {
  const cases = [[tok(100), tok(40)], [tok(320), tok(800)], [tok(1), 0n], [tok(12345.678), tok(0.5)], [10n ** 17n, 3n * 10n ** 16n]];
  for (const [L, S] of cases) {
    for (const kind of [K.STABLE, K.STOCK]) {
      const D = kind === K.STABLE ? L - S : S - L, T = L + S, v = K.vStar(L, S, kind);
      if (D <= 0n) { assert.equal(v, 0n, "no target when the vault's side is not the thin one"); continue; }
      const f = Number(T) * (Math.sqrt(1 + Number(D) / Number(T)) - 1);
      assert.ok(Math.abs(Number(v) - f) <= Math.max(2, f * 1e-12), `V* ${v} vs ${f}`);
      // H(D−H)/(T+H) peaks where H² + 2TH − DT = 0: V* is the floor of that root, exactly
      const q = (H) => H * H + 2n * T * H - D * T;
      assert.ok(q(v) <= 0n && q(v + 1n) > 0n, `V* ${v} is not the floor of the optimum`);
    }
  }
  assert.equal(K.vStar(0n, 0n, K.STABLE), 0n, "empty pool");
  // one side zero: r = 1, V* = T(√2 − 1)
  assert.equal(K.vStar(tok(100), 0n, K.STABLE), K.isqrt(tok(100) * tok(100) * 2n) - tok(100));
  assert.equal(K.vStar(0n, tok(100), K.STOCK), K.isqrt(tok(100) * tok(100) * 2n) - tok(100));
  assert.equal(K.vStar(tok(100), 0n, K.STOCK), 0n);
  // a tier with c = 2 needs half the tokens for the same exposure (rounded down to a raw unit)
  assert.equal(K.vStar(tok(100), tok(40), K.STABLE, 2), K.vStar(tok(100), tok(40), K.STABLE) / 2n);
});

test("units: usd() and its inverse round as asked, at raw-unit precision", () => {
  assert.equal(K.usdOf(T8, V100, M), usd(100));
  assert.equal(K.usdOf(1n, V100, M), 1n);                               // 1e-8 token at $100 = 1e-6 $ = 1 raw
  assert.equal(K.usdOf(1n, 7_445_737_533n, M), 0n);                     // $74.457… : 0.74 raw → 0 down
  assert.equal(K.usdOf(1n, 7_445_737_533n, M, true), 1n);               // … 1 up
  assert.equal(K.tokensOfUsd(usd(100), V100, M), T8);
  assert.equal(K.tokensOfUsd(1n, 7_445_737_533n, M), 1n);               // 1 raw $ = 1.343 raw tokens → 1
  assert.equal(K.tokensOfUsd(1n, 7_445_737_533n, M, true), 2n);
  const t = tier(1, false, 3n, 10n);
  assert.equal(K.sharesToTokens(5n, t), 1n);                            // 5 × 3 / 10 = 1.5 → 1
  assert.equal(K.tokensToShares(1n, t), 4n);                            // 1 × 10 / 3 = 3.33 → 4 (frees at least 1)
  assert.equal(K.tokensToShares(1n, t, false), 3n);
  assert.equal(K.tokensToShares(5n, tier(1, false, 0n, 0n)), 0n, "empty tier");
});

test("queue: entries of both buckets, exits only of the tier's current generation; vault holdings now / after / base", () => {
  const pool = poolOf([0n, tok(100), tok(50), 0n, 0n]);
  pool.tiers[2].gen = 1;
  const d1 = day([0n, tok(10)], [0n, 0n, 5n * 10n ** 10n], [0, 0, 0, 0, 0]);   // red of gen 0 in the hedge tier: void
  d1.batches[1][1].depIn = tok(2);                                              // treasury bucket
  const d2 = day([], [0n, tok(5) * 10n ** 10n, tok(10) * 10n ** 10n], [0, 0, 1, 0, 0]);
  const q = K.queueOf(pool, [d1, null, d2]);
  assert.deepEqual(q.depIn, [0n, tok(12), 0n, 0n, 0n]);
  assert.deepEqual(q.redShares, [0n, tok(5) * 10n ** 10n, tok(10) * 10n ** 10n, 0n, 0n]);
  // a vault in the hedge tier: 20 tokens booked, an exit of 5 queued for day 7 (this gap), an entry of 3 queued for day 6
  const t = pool.tiers[2];
  const pos = { shares: tok(20) * 10n ** 10n, gen: 1, entries: [{ day: 6, dep: tok(3) }, { day: 4, dep: tok(9) }], exits: [{ day: 7, red: tok(5) * 10n ** 10n, redGen: 1 }, { day: 5, red: tok(1) * 10n ** 10n, redGen: 1 }] };
  const h = K.vaultHoldings({ tier: t, pos, lastSettled: 5, day: 7 });
  assert.equal(h.now, tok(25));          // booked + its exit still in the tier (day 5's exit is filled: gone)
  assert.equal(h.after, tok(23));        // booked + the queued entry of day 6
  assert.equal(h.base, tok(28));         // + this day's exit not counted as done
  assert.equal(h.reqOutShares, tok(5) * 10n ** 10n);
  assert.equal(h.reqIn, 0n);
  const h2 = K.vaultHoldings({ tier: t, pos: { ...pos, gen: 0 }, lastSettled: 5, day: 7 });
  assert.equal(h2.heldShares, 0n, "a wiped generation holds nothing");
  assert.deepEqual(K.vaultHoldings({ tier: t, pos: null, lastSettled: 5, day: 7 }).now, 0n);
});

test("others' exposure: the vaults' own tokens left out; empty pool and one side zero", () => {
  const empty = K.othersAfterQueue(poolOf([0n, 0n, 0n, 0n, 0n]), { depIn: [0n, 0n, 0n, 0n, 0n], redShares: [0n, 0n, 0n, 0n, 0n] }, []);
  assert.equal(empty.long, 0n); assert.equal(empty.short, 0n);
  const pool = poolOf([tok(10), tok(100), tok(30), tok(20), 0n]);
  const q = { depIn: [0n, tok(10), 0n, 0n, 0n], redShares: [0n, 0n, 0n, 0n, 0n] };
  const o = K.othersAfterQueue(pool, q, [{ tier: 2, after: tok(30) }, { tier: 1, after: tok(5) }]);
  assert.equal(o.long, 2n * tok(10) + tok(105));
  assert.equal(o.short, 2n * tok(20));                                 // the hedge is all the vault's
  assert.equal(o.tiers[2].others, 0n);
  assert.equal(o.tiers[1].queueIn, tok(10));
  const oneSide = K.othersAfterQueue(poolOf([0n, tok(50), 0n, 0n, 0n]), { depIn: [0n, 0n, 0n, 0n, 0n], redShares: [0n, 0n, 0n, 0n, 0n] }, []);
  assert.equal(K.ratio(oneSide.long, oneSide.short), 1);
  assert.ok(K.ahead(oneSide.long, oneSide.short, true, 2000n));
  assert.ok(!K.ahead(0n, 0n, true, 2000n) && !K.ahead(0n, 0n, false, 2000n), "an empty pool is ahead neither way");
  const s = K.othersSettled(pool, [{ tier: 2, now: tok(31) }]);
  assert.equal(s.short, 2n * tok(20), "a vault's tokens never make others negative");
});

test("streaks: once per settled close, skipped days neither count nor break, a missed close restarts, both directions", () => {
  const L = tok(140), S = tok(60), Lb = tok(110), Sb = tok(90);   // r = 0.40 / 0.10
  const up = (prev, lastSettled, settledDays, l = L, s = S) => K.updateStreaks(prev, { lastSettled, settledDays, L: l, S: s }, cfg);
  const rows = [
    // [prev, lastSettled, settledDays, L, S, expected {day,long,short}]
    [{ day: 0, long: 0, short: 0 }, 1, [1], L, S, { day: 1, long: 1, short: 0 }],
    [{ day: 1, long: 1, short: 0 }, 2, [2], L, S, { day: 2, long: 2, short: 0 }],
    [{ day: 2, long: 2, short: 0 }, 2, [2], L, S, { day: 2, long: 2, short: 0 }],          // same close again: no change
    [{ day: 2, long: 2, short: 0 }, 3, [], L, S, { day: 3, long: 2, short: 0 }],           // day 3 skipped: no close
    [{ day: 3, long: 2, short: 0 }, 5, [5], L, S, { day: 5, long: 3, short: 0 }],          // 4 skipped, 5 settled: extends
    [{ day: 5, long: 3, short: 0 }, 6, [6], Lb, Sb, { day: 6, long: 0, short: 0 }],        // r 10 %: breaks
    [{ day: 6, long: 0, short: 0 }, 7, [7], S, L, { day: 7, long: 0, short: 1 }],          // mirror: shorts ahead
    [{ day: 7, long: 0, short: 1 }, 8, [8], S, L, { day: 8, long: 0, short: 2 }],
    [{ day: 8, long: 0, short: 2 }, 11, [9, 10, 11], S, L, { day: 11, long: 0, short: 1 }], // missed closes: restart
    [{ day: 11, long: 0, short: 1 }, 12, [12], tok(60), tok(40), { day: 12, long: 1, short: 0 }], // exactly 20 %: counts
    [{ day: 12, long: 1, short: 0 }, 13, [13], tok(5999), tok(4001), { day: 13, long: 0, short: 0 }], // 19.98 %: does not
    [{ day: 13, long: 0, short: 0 }, 14, [14], 0n, 0n, { day: 14, long: 0, short: 0 }],    // empty pool
    [{ day: 14, long: 0, short: 0 }, 15, [15], tok(1), 0n, { day: 15, long: 1, short: 0 }], // one side zero: r = 1
  ];
  for (const [prev, ls, sd, l, s, want] of rows) assert.deepEqual(up(prev, ls, sd, l, s), want, `${JSON.stringify(prev)} → ${ls}`);
  assert.deepEqual(up(undefined, 0, [], L, S), { day: 0, long: 0, short: 0 });
});

test("caps: what the vault can afford after the withdrawals due (stable: NAV; stock: its stock and, 1x, its USDC)", () => {
  // stable: NAV $5,000, 60 % of the shares leave → $2,000 stays, less its 1 % reserve ($50) → 19.5 tokens at $100
  assert.equal(K.stableCap({ navUsd: usd(5000), redShares: 60n, totalShares: 100n, value: V100, m: M }), tok(19.5));
  assert.equal(K.stableCap({ navUsd: usd(5000), redShares: 60n, totalShares: 100n, value: V100, m: M, reserveBps: 0n }), tok(20));
  assert.equal(K.stableCap({ navUsd: usd(5000), redShares: 100n, totalShares: 100n, value: V100, m: M }), 0n, "everyone leaves");
  assert.equal(K.stableCap({ navUsd: usd(5000), redShares: 0n, totalShares: 0n, value: V100, m: M }), 0n, "no members");
  assert.equal(K.stableCap({ navUsd: -1n, redShares: 0n, totalShares: 10n, value: V100, m: M }), 0n);
  // stock: $1,500 USDC and 15 tokens, nobody leaves → 15 (both limits equal)
  assert.equal(K.stockCap({ usdcOwn: usd(1500), stockOwn: tok(15), redShares: 0n, totalShares: 10n, value: V100, m: M }), tok(15));
  // the 1x guard: less USDC than stock → USDC decides
  assert.equal(K.stockCap({ usdcOwn: usd(1000), stockOwn: tok(15), redShares: 0n, totalShares: 10n, value: V100, m: M }), tok(10));
  // a third leaves: two thirds of each
  assert.equal(K.stockCap({ usdcOwn: usd(1500), stockOwn: tok(15), redShares: 1n, totalShares: 3n, value: V100, m: M }), tok(10));
  // USDC owed beyond what it has: that much stock is sold first; no USDC left → no Long 2x
  assert.equal(K.stockCap({ usdcOwn: -usd(100), stockOwn: tok(15), redShares: 0n, totalShares: 3n, value: V100, m: M }), 0n);
});

test("in: 1 % of NAV, never below the smallest move", () => {
  assert.equal(K.inMinOf(usd(5000), V100, M), tok(0.5));
  assert.equal(K.inMinOf(0n, V100, M), K.DEFAULTS.minTokens);
  assert.equal(K.inMinOf(usd(0.5), V100, M), K.DEFAULTS.minTokens);
});

test("withdrawals: the leavers' share of the position is freed in shares, rounded up; the stable vault's USDC may cover them", () => {
  const w = (a) => K.withdrawFloor({ kind: K.STOCK, usdcOwn: usd(1500), navUsd: usd(3000), redShares: 1n, totalShares: 3n, heldShares: 1000n, ...a });
  assert.equal(w({}), 334n, "a third of 1,000 shares, rounded up");
  assert.equal(w({ redShares: 0n }), 0n, "nobody leaves");
  assert.equal(w({ redShares: 3n }), 1000n, "everyone leaves: all of it");
  assert.equal(w({ heldShares: 0n }), 0n, "nothing in the pool");
  assert.equal(w({ usdcOwn: usd(100_000) }), 334n, "the stock vault always pays the leavers half/half");
  // stable: $2,256 of USDC, NAV $5,000, 60 % leave ($3,000 + $50 reserve) → its USDC does not cover them
  const s = (a) => K.withdrawFloor({ kind: K.STABLE, usdcOwn: usd(2256), navUsd: usd(5000), redShares: 60n, totalShares: 100n, heldShares: 2_744n, ...a });
  assert.equal(s({}), 1647n);
  assert.equal(s({ redShares: 10n }), 0n, "$550 is covered by its USDC");
  assert.equal(s({ redShares: 44n }), 0n, "$2,200 + $50 still covered");
  assert.equal(s({ redShares: 45n }), 1235n, "$2,250 + $50 is not");
});

test("decide: table of both vaults (stay-out, wait, enter, hold, top-up, reduce, exit), never both in", () => {
  const L = tok(100), S = tok(40);                  // longs ahead 43 %
  const v = K.vStar(L, S, K.STABLE);                // ≈ 27.4 tokens
  const big = tok(1000);
  const rows = [
    // [name, args, action, target]
    ["empty pool", { kind: K.STABLE, L: 0n, S: 0n, base: 0n, cap: big }, "stay-out", 0n],
    ["stable, shorts ahead", { kind: K.STABLE, L: S, S: L, base: 0n, cap: big }, "stay-out", 0n],
    ["stable, longs ahead only 10 %", { kind: K.STABLE, L: tok(55), S: tok(45), base: 0n, cap: big }, "stay-out", 0n],
    ["stable, longs ahead for 2 closes", { kind: K.STABLE, L, S, base: 0n, cap: big, streak: { long: 2, short: 0 } }, "wait", 0n],
    ["stable, the stock vault is in", { kind: K.STABLE, L, S, base: 0n, cap: big, otherOut: false }, "wait", 0n],
    ["stable enters V*", { kind: K.STABLE, L, S, base: 0n, cap: big }, "enter", v],
    ["stable enters capped", { kind: K.STABLE, L, S, base: 0n, cap: tok(10) }, "enter", tok(10)],
    ["stable, nothing to put in", { kind: K.STABLE, L, S, base: 0n, cap: 0n }, "stay-out", 0n],
    ["one side zero: all longs", { kind: K.STABLE, L: tok(100), S: 0n, base: 0n, cap: big }, "enter", K.vStar(tok(100), 0n, K.STABLE)],
    ["stable holds inside the band", { kind: K.STABLE, L, S, base: v - tok(1), cap: big }, "hold", v - tok(1)],
    ["stable tops up past 1.25×", { kind: K.STABLE, L, S, base: tok(20), cap: big }, "top-up", v],
    ["stable top-up capped", { kind: K.STABLE, L, S, base: tok(20), cap: tok(22) }, "top-up", tok(22)],
    ["stable would be unmatched", { kind: K.STABLE, L, S, base: tok(70), cap: big }, "reduce", v],
    ["stable frees withdrawals first", { kind: K.STABLE, L, S, base: v, cap: tok(20) }, "reduce", tok(20)],
    ["stable: longs ahead only 4 %", { kind: K.STABLE, L: tok(52), S: tok(48), base: tok(5), cap: big }, "exit", 0n],
    ["stable: shorts now ahead", { kind: K.STABLE, L: S, S: L, base: tok(5), cap: big }, "exit", 0n],
    ["stable: between 5 % and 20 %, still in", { kind: K.STABLE, L: tok(55), S: tok(45), base: tok(4.5), cap: big }, "hold", tok(4.5)],
    ["stable: between 5 % and 20 %, no top-up", { kind: K.STABLE, L: tok(55), S: tok(45), base: tok(2), cap: big }, "hold", tok(2)],
    ["stable: crowded but the streak is short, no top-up", { kind: K.STABLE, L, S, base: tok(5), cap: big, streak: { long: 1, short: 0 } }, "hold", tok(5)],
    ["stable: crowded, the stock vault in, no top-up", { kind: K.STABLE, L, S, base: tok(5), cap: big, otherOut: false }, "hold", tok(5)],
    // fee dust (the treasury's hedge shares) under 1 % of NAV is not "in"
    ["stable: fee dust only, streak short → waits", { kind: K.STABLE, L, S, base: tok(0.12), inMin: tok(0.5), cap: big, streak: { long: 1, short: 0 } }, "wait", tok(0.12)],
    ["stable: fee dust only, shorts ahead → stays out (no exit for dust)", { kind: K.STABLE, L: S, S: L, base: tok(0.12), inMin: tok(0.5), cap: big }, "stay-out", tok(0.12)],
    ["stable: fee dust, enters on top of it", { kind: K.STABLE, L, S, base: tok(0.12), inMin: tok(0.5), cap: big }, "enter", v],
    ["stable: withdrawals take it all", { kind: K.STABLE, L, S, base: tok(5), cap: 0n }, "exit", 0n],
    // mirror: the stock vault
    ["stock, longs ahead", { kind: K.STOCK, L, S, base: 0n, cap: big }, "stay-out", 0n],
    ["stock waits for its streak", { kind: K.STOCK, L: S, S: L, base: 0n, cap: big, streak: { long: 0, short: 1 } }, "wait", 0n],
    ["stock enters V*", { kind: K.STOCK, L: S, S: L, base: 0n, cap: big, streak: { long: 0, short: 3 } }, "enter", K.vStar(S, L, K.STOCK)],
    ["stock enters, 1x cap", { kind: K.STOCK, L: S, S: L, base: 0n, cap: tok(15), streak: { long: 0, short: 3 } }, "enter", tok(15)],
    ["stock, the stable vault is in", { kind: K.STOCK, L: S, S: L, base: 0n, cap: big, otherOut: false, streak: { long: 0, short: 3 } }, "wait", 0n],
    ["stock exits when shorts are no longer ahead", { kind: K.STOCK, L, S, base: tok(15), cap: big }, "exit", 0n],
    ["stock reduces when unmatched", { kind: K.STOCK, L: S, S: L, base: tok(70), cap: big }, "reduce", K.vStar(S, L, K.STOCK)],
    // members leaving at this close: no entry, no top-up, and at least their share freed
    ["stable does not enter while members leave", { kind: K.STABLE, L, S, base: 0n, cap: big, leaving: true }, "wait", 0n],
    ["stable does not top up while members leave", { kind: K.STABLE, L, S, base: tok(20), cap: big, leaving: true }, "hold", tok(20)],
    ["stable frees the leavers' share", { kind: K.STABLE, L, S, base: tok(20), cap: big, leaving: true, free: tok(8) }, "reduce", tok(12)],
    ["stock frees the leavers' share", { kind: K.STOCK, L: S, S: L, base: tok(15), cap: tok(10), leaving: true, free: tok(5) }, "reduce", tok(10)],
    ["the cap frees more than their share", { kind: K.STOCK, L: S, S: L, base: tok(15), cap: tok(8), leaving: true, free: tok(5) }, "reduce", tok(8)],
    ["a tiny share is still freed", { kind: K.STOCK, L: S, S: L, base: tok(15), cap: big, leaving: true, free: 5n }, "reduce", tok(15) - 5n],
  ];
  for (const [name, a, action, target] of rows) {
    const d = K.decide({ streak: { long: 3, short: 0 }, otherOut: true, cfg, ...a });
    assert.equal(d.action, action, `${name}: ${d.action} (${d.reason})`);
    assert.equal(d.target, target, `${name}: target ${d.target}`);
    assert.equal(d.amount, d.target > a.base ? d.target - a.base : a.base - d.target, `${name}: amount`);
    assert.equal(typeof d.reason, "string");
  }
  // the interface's example sentences
  assert.match(K.decide({ kind: K.STABLE, L: tok(3.2), S: tok(8), streak: { long: 0, short: 2 }, base: 0n, cap: big, otherOut: true }).reason, /^shorts ahead 43%: the stable vault only fills the short side when longs are ahead$/);
  assert.match(K.decide({ kind: K.STOCK, L: tok(3.2), S: tok(8), streak: { long: 0, short: 2 }, base: 0n, cap: big, otherOut: true }).reason, /^shorts ahead 43% for 2 closes; enters after 3$/);
  // the decision order puts the vault that is in first; with the stable vault entering, the stock vault waits
  assert.deepEqual(K.decideOrder(0n, tok(5)), [K.STOCK, K.STABLE]);
  assert.deepEqual(K.decideOrder(tok(5), 0n), [K.STABLE, K.STOCK]);
  assert.deepEqual(K.decideOrder(0n, 0n), [K.STABLE, K.STOCK]);
});

test("gap orders: what to send now, idempotent across runs of one gap; cancel, exit all, dust", () => {
  const t = tier(1, false, tok(100), tok(100) * 10n ** 10n);
  const o = (a) => K.gapOrders({ reqIn: 0n, reqOutShares: 0n, availShares: tok(30) * 10n ** 10n, tier: t, ...a });
  assert.deepEqual(o({ target: tok(27), base: 0n }), { enter: tok(27), cancel: 0n, exitShares: 0n });
  assert.deepEqual(o({ target: tok(27), base: 0n, reqIn: tok(27) }), { enter: 0n, cancel: 0n, exitShares: 0n }, "second run in the same gap");
  assert.deepEqual(o({ target: tok(27), base: 0n, reqIn: tok(27) - 5n }), { enter: 0n, cancel: 0n, exitShares: 0n }, "dust is no order");
  assert.deepEqual(o({ target: tok(20), base: 0n, reqIn: tok(27) }), { enter: 0n, cancel: tok(7), exitShares: 0n });
  assert.deepEqual(o({ target: tok(20), base: tok(30) }), { enter: 0n, cancel: 0n, exitShares: tok(10) * 10n ** 10n });
  assert.deepEqual(o({ target: tok(20), base: tok(30), reqOutShares: tok(10) * 10n ** 10n, availShares: tok(20) * 10n ** 10n }), { enter: 0n, cancel: 0n, exitShares: 0n });
  assert.deepEqual(o({ target: 0n, base: tok(30) }), { enter: 0n, cancel: 0n, exitShares: tok(30) * 10n ** 10n }, "exit all = every share");
  assert.deepEqual(o({ target: tok(30), base: tok(30) }), { enter: 0n, cancel: 0n, exitShares: 0n });
  // the leavers' share is sent whatever the dust threshold, and only once
  assert.deepEqual(o({ target: tok(30), base: tok(30), minOutShares: 7n }), { enter: 0n, cancel: 0n, exitShares: 7n });
  assert.deepEqual(o({ target: tok(30), base: tok(30), minOutShares: 7n, reqOutShares: 7n }), { enter: 0n, cancel: 0n, exitShares: 0n });
  assert.deepEqual(o({ target: tok(25), base: tok(30), minOutShares: tok(8) * 10n ** 10n }), { enter: 0n, cancel: 0n, exitShares: tok(8) * 10n ** 10n }, "the larger of the two");
  // an exit rounds its shares up: it frees at least the tokens asked
  const t3 = tier(1, false, 3n, 10n);
  assert.deepEqual(K.gapOrders({ target: 0n + 1n, base: 2n, reqIn: 0n, reqOutShares: 0n, availShares: 10n, tier: t3, minTokens: 1n }), { enter: 0n, cancel: 0n, exitShares: 4n });
});

test("stock vault half/half from its state alone (whoever sent the close): the band, deposits, leavers, what is owed first, loose stock only", () => {
  const r = (s) => K.stockRebalance({ usdcOwn: 0n, looseStock: 0n, inPool: 0n, value: V100, m: M, ...s });
  // audit 2026-12-02 清單外 B: a stranger priced the first close; the deposits ($2,000 + 10 tokens at $100) are the
  // vault's own now, so its state alone says buy $500 (= 5 tokens at the last close) — nothing depends on the close tx
  assert.deepEqual(r({ usdcOwn: usd(2000), looseStock: tok(10) }), { buy: true, usdc: usd(500) });
  assert.deepEqual(r({ looseStock: tok(10) }), { buy: false, stock: tok(5) }, "stock only: sell half");
  assert.equal(r({ usdcOwn: usd(1000), looseStock: tok(10) }), null, "half/half: nothing");
  // the band: 5 % of the NAV (rounded down) — 102 of 2,102 ($105) is inside it, 110 of 2,110 ($105) is not
  assert.equal(r({ usdcOwn: usd(1102), looseStock: tok(10) }), null);
  assert.deepEqual(r({ usdcOwn: usd(1110), looseStock: tok(10) }), { buy: true, usdc: usd(55) });
  assert.equal(r({ usdcOwn: usd(1110), looseStock: tok(10), bandBps: 1000n }), null, "the band is a setting");
  // in Long 2x the same: its tokens in the pool are its stock, so entering or leaving trades nothing
  assert.equal(r({ usdcOwn: usd(1000), inPool: tok(10) }), null);
  assert.equal(r({ usdcOwn: usd(1000), looseStock: tok(4), inPool: tok(6) }), null);
  // a quarter leaves at a close: $500 owed out of $1,000 USDC, 10 tokens ($1,000) → sells $250 (2.5 tokens)
  assert.deepEqual(r({ usdcOwn: usd(500), looseStock: tok(10) }), { buy: false, stock: tok(2.5) });
  // everyone but a few leave: it owes $500 more than its USDC → half the difference ($750) covers it
  assert.deepEqual(r({ usdcOwn: -usd(500), looseStock: tok(10) }), { buy: false, stock: tok(7.5) });
  // insolvent at the last close: it only pays what is owed, as far as its loose stock goes
  assert.deepEqual(r({ usdcOwn: -usd(1500), looseStock: tok(10) }), { buy: false, stock: tok(10) });
  assert.equal(r({ usdcOwn: -usd(1500) }), null);
  // never what is in the pool (that moves only in the gap): 1 loose token of the 20 it has
  assert.deepEqual(r({ usdcOwn: 0n, looseStock: tok(1), inPool: tok(19) }), { buy: false, stock: tok(1) });
  assert.equal(r({ usdcOwn: usd(0.0002), looseStock: 0n, inPool: 0n }), null, "dust");
  assert.equal(r({ usdcOwn: usd(2000), looseStock: tok(10), value: 0n }), null, "no close yet");
});

test("the desk's price: last close x live / last official close; fresh while open, the last close while closed", () => {
  const wall = 1_800_000_000, live = (x) => ({ ok: true, price: 101.5, lastClose: 100, at: wall - 30, open: true, ...x });
  const d = K.deskValue({ lastValue: V100, live: live(), wallNow: wall, maxAgeSecs: 120 });
  assert.equal(d.value, 10_150_000_000n); assert.equal(d.movePct, 1.5);
  // the last value is the pool's (whatever its rule): only the move comes from the live source
  assert.equal(K.deskValue({ lastValue: 7_445_737_533n, live: live({ price: 744.57, lastClose: 744.57 }), wallNow: wall }).value, 7_445_737_533n);
  const stale = K.deskValue({ lastValue: V100, live: live({ at: wall - 121 }), wallNow: wall, maxAgeSecs: 120 });
  assert.equal(stale.value, null); assert.match(stale.why, /121 s old/);
  assert.equal(K.deskValue({ lastValue: V100, live: live({ at: wall - 7200, open: false }), wallNow: wall }).value, 10_150_000_000n, "a closed market's last price stands");
  assert.match(K.deskValue({ lastValue: V100, live: { ok: false, reason: "Yahoo down" }, wallNow: wall }).why, /no live price \(Yahoo down\)/);
  assert.equal(K.deskValue({ lastValue: 0n, live: live(), wallNow: wall }).value, null);
  // beyond the program's ±3 % bound: no trade, and the plan says why
  const up = K.deskValue({ lastValue: V100, live: live({ price: 103.5 }), wallNow: wall });
  const q = K.buyQuote(tok(10), up.value, M, 1n);
  assert.equal(q.usdc, usd(1035));
  assert.match(K.boundNote(q, M, V100, up.movePct), /moved \+3\.5% since the last close: .* outside the program's ±3% bound/);
  const ok = K.buyQuote(tok(10), K.deskValue({ lastValue: V100, live: live({ price: 102.9 }), wallNow: wall }).value, M, 1n);
  assert.equal(K.boundNote(ok, M, V100, 2.9), null);
  // a purchase for a sum: whole raw tokens at the desk's price, never more than the sum
  assert.deepEqual(K.buyForUsdc(usd(1000), up.value, M, 1n), { buy: true, stock: 966_183_574n, usdc: 999_999_999n });
});

test("the program's turnover cap (engine.rs turnover_room, round 2): value now × bps − what the daily part gave + the allowance deposits carry; paying sales exempt", () => {
  const v = { turnoverBps: 2500, turnoverDay: 7, turnoverUsed: usd(1_000), flowLeft: usd(3_000) };
  assert.equal(K.turnoverRoom(v, usd(10_000), 7), usd(2_500 - 1_000 + 3_000));
  assert.equal(K.turnoverRoom(v, usd(10_000), 8), usd(2_500 + 3_000), "a new perp day: the daily part is whole again");
  assert.equal(K.turnoverRoom({ ...v, turnoverUsed: usd(9_000) }, usd(10_000), 7), usd(3_000), "the daily part never below 0; the carried allowance stays");
  assert.equal(K.turnoverRoom({ ...v, turnoverBps: 10_000 }, usd(4_000), 8), usd(7_000), "it follows the value now (a drained vault gets less)");
  assert.equal(K.turnoverRoom(v, -5n, 8), usd(3_000));
  // one raw stock unit at the top of the bound, rounded up: at $100, 1 raw unit = $0.000001 → 2 raw with the +3 %
  const tol = K.unitTolerance(V100, M, 300);
  assert.equal(tol, 2n);
  const buy = { buy: true, stock: tok(10), usdc: usd(1_000) }, sell = { buy: false, stock: tok(10), usdc: usd(1_000) };
  assert.equal(K.countedOf(buy, usd(5_000), tol), usd(1_000), "a purchase counts whole");
  assert.equal(K.countedOf(sell, usd(400), tol), usd(600) - tol, "a sale only beyond what it is short of for its members, and one unit");
  assert.equal(K.countedOf(sell, 0n, tol), usd(1_000), "no tolerance when it is not short");
  assert.equal(K.countedOf(sell, usd(4_000), tol), 0n);
  assert.deepEqual(K.fitTurnover(buy, usd(1_000), 0n, V100, M, 10_000n, tol), { q: buy, capped: false });
  const small = K.fitTurnover(buy, usd(250), 0n, V100, M, 10_000n, tol);
  assert.equal(small.capped, true); assert.equal(small.q.stock, tok(2.5)); assert.ok(small.q.usdc <= usd(250));
  const s2 = K.fitTurnover(sell, usd(100), usd(400), V100, M, 10_000n, tol);
  assert.ok(s2.capped && K.countedOf(s2.q, usd(400), tol) <= usd(100) && s2.q.usdc >= usd(499.99), `cut to what is short + what is left: ${s2.q.usdc}`);
  const s3 = K.fitTurnover(sell, 0n, usd(400), V100, M, 10_000n, tol);
  assert.ok(s3.capped && s3.q.usdc >= usd(400) && K.countedOf(s3.q, usd(400), tol) === 0n, "nothing left: still all that is owed, within the unit the program exempts");
  assert.deepEqual(K.fitTurnover(buy, 0n, 0n, V100, M), { q: null, capped: true });
  // the allowance a close leaves (R3-1): deposits less withdrawals, floored at 0, at most the NAV after the close
  assert.equal(K.flowAfterClose(usd(500), usd(10_000), 0n, usd(20_000)), usd(10_500));
  assert.equal(K.flowAfterClose(usd(10_500), 0n, usd(10_000), usd(10_000)), usd(500), "a deposit that leaves again takes its allowance with it");
  assert.equal(K.flowAfterClose(usd(100), 0n, usd(10_000), usd(5_000)), 0n);
  assert.equal(K.flowAfterClose(usd(9_000), usd(9_000), 0n, usd(12_000)), usd(12_000), "never above the NAV after");
  // close_day rounds each vault day on its own: two half-unit stock deposits are worth 0 + 0, not 1
  const m = { usdcDecimals: 6, stockDecimals: 8, valueScale: 100_000_000n }, value = 100_000_000n; // $1 a token
  const halfRaw = { depUsdc: 0n, depStock: 50n, redShares: 0n };
  assert.deepEqual(K.closeSums([halfRaw, halfRaw], usd(1_000), 0n, value, m), { depUsd: 0n, owedAdd: 0n });
  const red = { depUsdc: usd(1), depStock: 0n, redShares: 1n };
  const two = K.closeSums([red, red], 2_999_999n, 1_000_000n, value, m); // 1 share = 1.5 raw
  assert.equal(two.owedAdd, 2n, "each day's payout rounded down on its own (1 + 1, not 3)");
  assert.equal(K.payoutOf(2n, 2_999_999n, 1_000_000n), 3n);
  assert.equal(two.depUsd, usd(2));
  // the virtual holder in a payout: red × (nav + 1) / (ts + 1e6)
  assert.equal(K.payoutOf(5n * 10n ** 12n, usd(10_000), 10n ** 13n), (5n * 10n ** 12n * (usd(10_000) + 1n)) / (10n ** 13n + 1_000_000n));
  assert.equal(K.payoutOf(0n, usd(1), 10n), 0n);
});

test("R-4: a single member withdraws everything, the stock rose a little before the exit filled: the paying sale covers all she is owed, she claims", () => {
  // the program's side (engine.rs sold / turnover_room / unit_tolerance / claim, round 2)
  let stuck = 0;
  for (let bp = 1; bp <= 300; bp += 7) {
    // she leaves at close 10 (owed $10,000, all the vault had, now 16.666… tokens at $600 in its stock); the exit fills
    // at close 11 with the stock up bp/100 %: withdrawals carry no allowance, the stock vault's daily part is 25 %
    const value = (600n * T8 * (10_000n + BigInt(bp))) / 10_000n, tol = K.unitTolerance(value, M, 300);
    const v = { usdc: 0n, owed: usd(10_000), stock: K.tokensOfUsd(usd(10_000), 600n * T8, M, true), turnoverBps: 2500, turnoverDay: 0, turnoverUsed: 0n, flowLeft: 0n };
    const navNow = () => K.maxB(v.usdc + K.usdOf(v.stock, value, M) - v.owed, 0n);
    const sold = (q) => {
      const short = K.maxB(v.owed - v.usdc, 0n), counted = K.maxB(q.usdc - (short > 0n ? short + tol : 0n), 0n);
      if (counted > K.turnoverRoom(v, navNow(), 11)) return "TurnoverCap";
      v.usdc += q.usdc; v.stock -= q.stock; return "ok";
    };
    const want = K.stockRebalance({ usdcOwn: v.usdc - v.owed, looseStock: v.stock, inPool: 0n, value, m: M });
    const q0 = K.sellQuote(want.stock, value, M, 1n), f = K.fitTurnover(q0, K.turnoverRoom(v, navNow(), 11), v.owed - v.usdc, value, M, 1n, tol);
    if (!f.q || sold(f.q) !== "ok" || v.usdc < v.owed) stuck++;
  }
  assert.equal(stuck, 0, "the last claimer was left short");
});

test("stray accounts of a vault's Authority: one listing with balances, empties and its own account skipped, largest first, capped", () => {
  const own = "Own1111111111111111111111111111111111111111";
  const accs = Array.from({ length: 400 }, (_, i) => ({ pubkey: `Empty${i}`, amount: "0" })).concat([{ pubkey: own, amount: "999" }, { pubkey: "Dust", amount: "7" }, { pubkey: "Claimed", amount: "500000000" }]);
  assert.deepEqual(K.sweepPlan(accs, own, 8).map((a) => a.pubkey), ["Claimed", "Dust"]);
  const many = Array.from({ length: 30 }, (_, i) => ({ pubkey: `D${i}`, amount: String(i + 1) }));
  assert.deepEqual(K.sweepPlan(many, own, 8).map((a) => a.pubkey), ["D29", "D28", "D27", "D26", "D25", "D24", "D23", "D22"]);
});

test("quotes round in the vault's favour and stay inside the program's bound; shortfall sales cover what is owed", () => {
  const v = 7_445_737_533n;                       // $74.457… a token
  for (const x of [1n, 7n, tok(0.001), tok(1), tok(27.3333333), tok(1000)]) {
    const b = K.buyQuote(x, v, M, 1n), s = K.sellQuote(x, v, M, 1n);
    if (b) { assert.ok(b.usdc * M.valueScale * 10n ** 8n <= x * v * 10n ** 6n, "a purchase never costs more than the stock is worth"); assert.ok(K.withinBound(b, M, v)); }
    assert.ok(s.usdc * M.valueScale * 10n ** 8n >= x * v * 10n ** 6n, "a sale never pays less than the stock is worth");
    assert.ok(K.withinBound(s, M, v));
  }
  assert.equal(K.buyQuote(1n, v, M, 1n), null, "a purchase worth 0 raw USDC is no trade");
  assert.ok(!K.withinBound({ buy: true, stock: T8, usdc: usd(104) }, M, V100), "4 % over the close is out of bound");
  assert.ok(!K.withinBound({ buy: false, stock: T8, usdc: usd(96) }, M, V100));
  const sf = K.shortfallSale({ usdcBalance: usd(100), pendingUsdc: usd(50), owedUsdc: usd(1000), looseStock: tok(100), value: v, m: M });
  assert.ok(sf && !sf.buy && usd(100) + sf.usdc >= usd(1050), "the sale covers pending + owed");
  assert.equal(K.shortfallSale({ usdcBalance: usd(1050), pendingUsdc: usd(50), owedUsdc: usd(1000), looseStock: tok(100), value: v, m: M }), null);
  assert.equal(K.shortfallSale({ usdcBalance: 0n, pendingUsdc: 0n, owedUsdc: usd(1000), looseStock: tok(2), value: V100, m: M }).stock, tok(2), "at most what is loose");
});

test("NAV at a close: the program's formula (assets rounded down, pending rounded up)", () => {
  const n = K.navAtClose({ usdcBalance: usd(1000), stockBalance: tok(3), posTokens: tok(7), owedUsdc: usd(100), pendingUsdc: usd(200), pendingStock: tok(1), value: V100, m: M });
  assert.equal(n, usd(1000) + usd(1000) - usd(100) - usd(200) - usd(100));
});

test("forecast and exposure", () => {
  const f = K.forecast({ long: tok(320), short: tok(800), fundingBps: 10 });
  assert.deepEqual(f, { long: "32000000000", short: "80000000000", matchedLong: 1, matchedShort: 0.4, fundingBpsPerDay: 4.29, payer: "short" });
  assert.deepEqual(K.forecast({ long: 0n, short: 0n, fundingBps: 10 }), { long: "0", short: "0", matchedLong: 1, matchedShort: 1, fundingBpsPerDay: 0, payer: null });
  const one = K.forecast({ long: tok(10), short: 0n, fundingBps: 10 });
  assert.equal(one.matchedLong, 0); assert.equal(one.payer, "long"); assert.equal(one.fundingBpsPerDay, 10);
  // stable: all USDC → 0; fully hedged and matched → 0; half its NAV hedged, unmatched → 0.5
  assert.equal(K.exposureOf({ kind: K.STABLE, loose: 0n, inPool: 0n, matched: 1, value: V100, m: M, nav: usd(1000) }), 0);
  assert.equal(K.exposureOf({ kind: K.STABLE, loose: 0n, inPool: tok(10), matched: 1, value: V100, m: M, nav: usd(1000) }), 0);
  assert.equal(K.exposureOf({ kind: K.STABLE, loose: 0n, inPool: tok(5), matched: 0, value: V100, m: M, nav: usd(1000) }), 0.5);
  // stock: half in plain stock → 0.5; half in Long 2x, matched → 1.0
  assert.equal(K.exposureOf({ kind: K.STOCK, loose: tok(5), inPool: 0n, matched: 1, value: V100, m: M, nav: usd(1000) }), 0.5);
  assert.equal(K.exposureOf({ kind: K.STOCK, loose: 0n, inPool: tok(5), matched: 1, value: V100, m: M, nav: usd(1000) }), 1);
  assert.equal(K.exposureOf({ kind: K.STOCK, loose: 0n, inPool: tok(5), matched: 1, value: V100, m: M, nav: 0n }), 0);
});

test("close breakdown: the program's settlement replayed — price move, funding to the thin side, fees; a vault's part", () => {
  const S10 = 10_000_000_000n;
  // long 2x 100 tokens (c 1), hedge 27 (c 1 short), short 1x 20 (c 2): longs 100 vs shorts 67, longs pay funding
  const tiers = [tier(2, true, 0n, 0n), tier(1, true, tok(100), tok(100) * S10), tier(1, false, tok(27), tok(27) * S10), tier(2, false, tok(20), tok(20) * S10), tier(3, false, 0n, 0n)];
  const day = { cancelFee: 0n, redGen: [0, 0, 0, 0, 0], redQueued: [0, 1, 2, 3, 4].map(() => [0n, 0n]), batches: [0, 1, 2, 3, 4].map(() => [{ depIn: 0n }, { depIn: 0n }]) };
  day.batches[3][0].depIn = tok(60);                         // a fee-paying entry of 60 tokens: 0.06 in fees at 10 bps
  day.redQueued[1][0] = tok(10) * S10;                       // a fee-paying exit of 10 tokens' worth of long 2x shares
  const b = K.settleBreakdown({ tiers, prev: V100, value: 103n * T8, fundingBps: 10, feeBps: 10, day });
  assert.equal(b.longExp, tok(100)); assert.equal(b.shortExp, tok(67));
  // up 3 %: the matched shorts (67) lose 3/103 of their exposure, the longs get it
  assert.ok(b.price[2] < 0n && b.price[3] < 0n && b.price[1] > 0n);
  assert.ok(b.price[1] + b.price[2] + b.price[3] <= 0n && b.price[1] + b.price[2] + b.price[3] > -5n, "nothing created; dust only");
  const hedgeLoss = -b.price[2];
  assert.ok(hedgeLoss > (tok(27) * 3n) / 103n - 5n && hedgeLoss <= (tok(27) * 3n) / 103n, `the hedge pays c x fill x dV/V: ${hedgeLoss}`);
  // longs are crowded: they pay funding, the short tiers receive it by exposure
  assert.ok(b.funding[1] < 0n && b.funding[2] > 0n && b.funding[3] > 0n);
  assert.ok(b.funding[3] > b.funding[2], "short 1x (exposure 40) gets more than the hedge (27)");
  // fees: 0.1 % of the entry and of the exit's tokens
  const out = ((tok(100) + b.price[1] + b.funding[1]) * 10n) / 100n;            // the exit's tokens after the move
  assert.equal(b.fee, tok(0.06) + out / 1000n, `fee ${b.fee}`);
  // the stable vault holds 20 of the hedge's 27 shares-worth and is the treasury
  const share = K.vaultCloseShare({ breakdown: b, tier: 2, tierShares: tok(27) * S10, vaultShares: tok(20) * S10, treasury: true, value: 103n * T8, m: M });
  assert.equal(share.fundingTokens, (b.funding[2] * 20n) / 27n);
  assert.equal(share.feeTokens, b.fee);
  assert.ok(share.priceUsd < 0n && share.fundingUsd > 0n && share.feesUsd > 0n);
  // no price, no funding: nothing moves; a vault outside the tier earns nothing
  const flat = K.settleBreakdown({ tiers, prev: V100, value: V100, fundingBps: 0, feeBps: 0, day });
  assert.ok(flat.price.every((x) => x === 0n) && flat.funding.every((x) => x === 0n) && flat.fee === 0n);
  assert.deepEqual(K.vaultCloseShare({ breakdown: b, tier: 2, tierShares: 0n, vaultShares: 0n, treasury: false, value: V100, m: M }).fundingTokens, 0n);
});
