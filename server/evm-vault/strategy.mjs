// SharePot vaults on Base: the keeper's rules as pure functions (no RPC, no keys), tested by strategy.test.mjs. The
// rules are the Solana keeper's, and so is most of the code: server/solana-vault/strategy.mjs (streaks, V*, the caps,
// the withdrawal floor, decide, gapOrders, the desk's value, the turnover cap's fitting, quotes and bounds, the stock
// vault's band, the forecast, the settlement replay). Re-exported from here, with what the EVM contracts change:
//   * holdings and the queue come from the pool's views (sharesOf, pendingEntries, batch, requests) instead of Day and
//     Position accounts (evmHoldings, queueOfEvm);
//   * the NAV of a close is the contracts' (evm/VAULT-SPEC.md §2): members' pending stock is netted out IN TOKENS before
//     it is converted (navAtCloseStock) — Solana's formula converts it separately and is worth −1 raw unit for a vault
//     holding only pending stock at an inexact value (Base test test_firstCloseOfPendingStockOnly_atAnInexactValue). The
//     Solana navAtClose is deliberately not re-exported;
//   * ONE stable vault for every pool: its per-pool targets share one NAV and one turnover room; when they do not all
//     fit, the pools with the largest r (longs' lead) are filled first (stableShared, stableOrder).
import * as S from "../solana-vault/strategy.mjs";

export const {
  BPS, VS, VA, DEFAULTS, inMinOf, minB, maxB, ceilDiv, isqrt, sharesToTokens, tokensToShares, usdOf, tokensOfUsd, othersAfterQueue, othersSettled, ratio, ahead,
  updateStreaks, vStar, stableCap, withdrawFloor, stockCap, decide, decideOrder, gapOrders, stockRebalance, deskValue, payoutOf, flowAfterClose, unitTolerance,
  countedOf, fitTurnover, boundNote, buyForUsdc, sellQuote, buyQuote, withinBound, shortfallSale, forecast, exposureOf, settleBreakdown, vaultCloseShare,
} = S;
// the strategy's vault kinds (decide, decideOrder, exposureOf): 0 = stable, 1 = stock
export const STABLE = S.STABLE, STOCK = S.STOCK;

// ---------------------------------------------------------------- holdings and the queue (EVM pool views)
/**
 * One vault's tokens in its tier. `tier` = { held, shares } now; `sharesOf` = the pool's sharesOf(vault, tier) (booked
 * shares and filled entries, its queued exits already out); `queuedOut` = shares of its exits no settlement has filled
 * yet (the vault's exits() records whose day does not resolve to a settled day, current generation); `outDay` = those
 * of the day being decided (this gap's own); `unfilled` = tokens of its entries no settlement has filled
 * (position().unfilled); `inDay` = its entry for the day being decided; `unclaimed` = tokens of filled exits not
 * brought home yet. Same fields as the Solana vaultHoldings:
 *   now   — tokens it has in the tier now (queued exits are still in the tier until their close)
 *   after — after the queue fills (queued exits gone, queued entries in)
 *   base  — like `after` but without this day's own requests: what the decision starts from
 */
export function evmHoldings({ tier, sharesOf, queuedOut = 0n, outDay = 0n, unfilled = 0n, inDay = 0n, unclaimed = 0n }) {
  return {
    heldShares: sharesOf, queuedOutShares: queuedOut, reqOutShares: outDay, queuedIn: unfilled, reqIn: inDay, unclaimed,
    now: sharesToTokens(sharesOf + queuedOut, tier),
    after: sharesToTokens(sharesOf, tier) + unfilled,
    base: sharesToTokens(sharesOf + outDay, tier) + unfilled - inDay,
  };
}
/**
 * Entries and exits waiting for the next close(s), per tier. `batches` = [{ i, depIn }] of every unsettled day and both
 * buckets (the pool moves a skipped day's entries forward, so the days after the last settled one hold them all);
 * `exits` = [{ tier, red, redGen }] of every pending exit request; only the tier's current generation counts (an older
 * one is void). Same shape as the Solana queueOf: { depIn: [per tier], redShares: [per tier] }.
 */
export function queueOfEvm(tiers, batches, exits) {
  const n = tiers.length, depIn = Array(n).fill(0n), redShares = Array(n).fill(0n);
  for (const b of batches) if (b.i < n) depIn[b.i] += b.depIn;
  for (const x of exits) if (x.tier < n && x.red > 0n && x.redGen === tiers[x.tier].gen) redShares[x.tier] += x.red;
  return { depIn, redShares };
}

// ---------------------------------------------------------------- streaks across a change of threshold
/**
 * The record a pool's streaks go on from (run.mjs, once per settled close): the stored one when it was counted at the
 * entry threshold in force, else none — a count made at another threshold is no count at this one (at 20 % a pool 3 %
 * ahead counts 0; at 3 % it counts). Without one the keeper counts again from the latest settled close, as after a close
 * it missed: 1 if the side is ahead there (at the new threshold), else 0 — never more than the closes it has seen at it.
 * A record from before 2026-12-06 carries no threshold: it is counted again once, at the first run with this code.
 */
export const streakFrom = (stored, cfg) => (stored && stored.enterBps != null && String(stored.enterBps) === String(cfg.enterBps) ? stored : null);

// ---------------------------------------------------------------- the NAV of a close (the contracts' formula)
/** VaultMath.navOf: { nav, navHi } from assets/liabilities rounded both ways, or { insolvent: why }. */
export function navOf(aLo, aHi, lLo, lHi, ts) {
  if (aLo < lHi) return { insolvent: `liabilities ${lHi} exceed assets ${aLo}` };
  const nav = aLo - lHi;
  let navHi = aHi > lLo ? aHi - lLo : 0n;
  if (navHi < nav) navHi = nav;
  if (ts !== 0n && (nav === 0n || ts / nav > 10n ** 18n)) return { insolvent: `NAV ${nav} for ${ts} shares` };
  return { nav, navHi };
}
/**
 * StockVault.closeDay's NAV: USDC books + (stock books + position) at the pool's last value − owed − pending, with the
 * members' pending stock netted out in tokens first (a vault holding only pending stock is worth exactly 0). `tokLo` /
 * `tokHi` = position() (its tokens rounded down / up). `m` = { usdcDecimals, stockDecimals, valueScale }.
 */
export function navAtCloseStock({ usdcHeld, stockHeld, tokLo, tokHi, pendingUsdc, pendingStock, owedUsdc, value, m, totalShares }) {
  const l = pendingUsdc + owedUsdc;
  let aLo = usdcHeld, aHi = usdcHeld, lLo = l, lHi = l;
  if (stockHeld + tokLo >= pendingStock) aLo += usdOf(stockHeld + tokLo - pendingStock, value, m, false); else lHi += usdOf(pendingStock - stockHeld - tokLo, value, m, true);
  if (stockHeld + tokHi >= pendingStock) aHi += usdOf(stockHeld + tokHi - pendingStock, value, m, true); else lLo += usdOf(pendingStock - stockHeld - tokHi, value, m, false);
  return navOf(aLo, aHi, lLo, lHi, totalShares);
}
/** StableVault.closeSession's NAV: USDC books + Σ over its listed pools (not removed) of (loose stock + hedge) at that
 *  pool's last value − owed − pending. `pools` = [{ stockHeld, tokLo, tokHi, value, m, removed }]. */
export function navAtCloseStable({ usdcHeld, pools, pendingUsdc, owedUsdc, totalShares }) {
  let aLo = usdcHeld, aHi = usdcHeld;
  for (const p of pools) {
    if (p.removed) continue;
    aLo += usdOf(p.stockHeld + p.tokLo, p.value, p.m, false);
    aHi += usdOf(p.stockHeld + p.tokHi, p.value, p.m, true);
  }
  const l = pendingUsdc + owedUsdc;
  return navOf(aLo, aHi, l, l, totalShares);
}
/** A vault's value now for planning: own USDC (signed: below 0 when it owes more than it holds) + its own stock, loose
 *  and in the pool, netted against members' pending stock in tokens before the conversion (as the contracts do). */
export function navNowOf({ usdcOwn, stockHeld = 0n, pendingStock = 0n, inPool = 0n, value, m }) {
  const tok = stockHeld + inPool;
  return tok >= pendingStock ? usdcOwn + usdOf(tok - pendingStock, value, m, false) : usdcOwn - usdOf(pendingStock - tok, value, m, true);
}

// ---------------------------------------------------------------- the stable vault across pools
/** The order the stable vault's pools are decided in: the largest longs' lead r = (L − S) / T first (compared in
 *  integers: (L − S) × T' against (L' − S') × T), a pool with nothing in it last; ties keep the config order. */
export function stableOrder(pools) {
  const key = (p) => ({ d: p.L - p.S, t: p.L + p.S });
  return pools.map((p, i) => ({ p, i })).sort((a, b) => {
    const x = key(a.p), y = key(b.p);
    if (x.t === 0n || y.t === 0n) return x.t === 0n && y.t === 0n ? a.i - b.i : x.t === 0n ? 1 : -1;
    const l = x.d * y.t, r = y.d * x.t;
    return l > r ? -1 : l < r ? 1 : a.i - b.i;
  }).map((x) => x.p);
}
/**
 * What the stable vault may hold in all its hedges after this close, in USDC: the NAV the members who stay keep
 * ((1 − f) × NAV, f = shares leaving at this close / all shares) less its USDC reserve (reserveBps of the NAV); 0 when
 * it has no shares or no NAV. `holdUsd` = what every pool's hedge still holds after this close if it adds nothing (its
 * base less the leavers' share freed there, at that pool's price). Returns { keepUsd, room } with room = keepUsd − Σ
 * holdUsd (what adds may still use; below 0 when the hedges must shrink, which stableCapOf spreads pro rata).
 */
export function stableShared({ navUsd, redShares, totalShares, reserveBps = DEFAULTS.reserveBps, holdUsd = [] }) {
  const keepUsd = totalShares > 0n && navUsd > 0n ? maxB(0n, (navUsd * (totalShares - redShares)) / totalShares - (navUsd * BigInt(reserveBps)) / BPS) : 0n;
  const held = holdUsd.reduce((a, x) => a + x, 0n);
  return { keepUsd, held, room: keepUsd - held };
}
/** One pool's cap (tokens after this close) out of the shared room: its hold plus what the room still has, at
 *  `value`; when the hedges together are over what the staying members keep, each pool keeps its pro-rata part. */
export function stableCapOf({ hold, keepUsd, heldUsd, room, value, m }) {
  if (room >= 0n) return hold + tokensOfUsd(room, value, m, false);
  return heldUsd > 0n ? (hold * keepUsd) / heldUsd : 0n;
}

// ---------------------------------------------------------------- the close guard (evm/VAULT-SPEC.md §3b)
export const HELD_REASONS = Object.freeze({ 1: "too soon", 2: "moved", 3: "rejected", 4: "window" });
const SETTLED = 3, SKIPPED = 4, MAX_BACK = 8;
/** VaultPools._trusted: a settled close the vault may take as its reference — acked, or after the latest rejected day
 *  (a rejection covers every day up to it: fix review round 3, R3-1) and at least max(closeDelaySecs, minDisputeSecs)
 *  old under a dispute window of at least minDisputeSecs (`windowOk`). */
const trusted = (e, ep, g, windowOk, now, delay, minDispute) =>
  !!ep && ep.state === SETTLED && (g.acked === e || (e > Number(g.rejected ?? 0) && windowOk && now >= ep.proposedAt + Math.max(delay, minDispute)));
/** VaultPools._ref: the reference for the close of day `day` — the pool's previous settled close (over at most 8
 *  skipped days) when it is newer than the stored one and trusted, else the stored one. Returns { ref, refDay }. */
function refFor({ guard, day, epochs, windowOk, now, closeDelaySecs, minDisputeSecs }) {
  const refDay = Number(guard.refDay ?? 0);
  let e = day;
  for (let i = 0; i < MAX_BACK && e > refDay + 1; i++) {
    e--;
    const ep = epochs.get(e);
    if (ep?.state === SKIPPED) continue;
    if (trusted(e, ep, guard, windowOk, now, closeDelaySecs, minDisputeSecs)) return { ref: BigInt(ep.value), refDay: e };
    break;
  }
  return { ref: BigInt(guard.ref), refDay };
}
/** The days whose epochs closeHold / guardSync read for day `day` (the day and up to 8 before it, after refDay). */
export const guardDays = (guard, day) => { const out = [day]; for (let e = day - 1; e >= 1 && e > Number(guard.refDay ?? 0) && out.length <= MAX_BACK; e--) out.push(e); return out; };
/**
 * VaultPools.closeHold, mirrored (fix review round 2): why a vault may not price (or trade, or size an entry at) the
 * pool's settled day `day` now — 0: it may; 3 rejected (by the admin or the pool's guardian: the vault waits for the
 * next close; an ack lifts it); 1 too soon (the proposal is younger than `minDisputeSecs`); 4 window (the pool's
 * dispute window is below `minDisputeSecs`: time never releases it, an ack does); 2 moved (more than `maxMoveBps`
 * from the reference — the previous close once trusted, else the stored one — not acked, less than `closeDelaySecs`
 * after the proposal). `epochs` = Map day → { state, proposedAt, value } (`guardDays`), `now` = the chain's time.
 * Returns { why, value, until } (until: when it is released by itself; 0 when time does not release it).
 */
export function closeHold({ guard, day, epoch = null, epochs = new Map(), disputeWindowSecs, now, maxMoveBps, closeDelaySecs, minDisputeSecs }) {
  const ep = epochs.get(day) ?? epoch;
  const v = BigInt(ep.value);
  if (guard.rejected === day) return { why: 3, value: v, until: 0 };
  const soon = ep.proposedAt + minDisputeSecs;
  if (now < soon) return { why: 1, value: v, until: soon };
  if (guard.acked === day) return { why: 0, value: v, until: 0 };
  if (disputeWindowSecs < minDisputeSecs) return { why: 4, value: v, until: 0 };
  const { ref, refDay } = refFor({ guard, day, epochs, windowOk: true, now, closeDelaySecs, minDisputeSecs });
  if (ref !== 0n && (v > ref ? v - ref : ref - v) * BPS > ref * BigInt(maxMoveBps)) {
    const until = ep.proposedAt + closeDelaySecs;
    if (now < until) return { why: 2, value: v, until, ref, refDay };   // the reference it was compared with (R3-7)
  }
  return { why: 0, value: v, until: 0 };
}
/** What VaultPools.guard (syncGuard) would store as the reference at day `day`: { ref, refDay } — the day itself once
 *  trusted and newer than the stored one, else the previous trusted close (refFor). A syncGuard is worth sending when
 *  refDay is past the stored one (FR-C1/C2: a reference that never moves holds every later close). */
export function guardSync({ guard, day, epochs, disputeWindowSecs, now, closeDelaySecs, minDisputeSecs }) {
  const windowOk = disputeWindowSecs >= minDisputeSecs, refDay = Number(guard.refDay ?? 0);
  const ep = epochs.get(day);
  if (day > refDay && trusted(day, ep, guard, windowOk, now, closeDelaySecs, minDisputeSecs)) return { ref: BigInt(ep.value), refDay: day };
  return refFor({ guard, day, epochs, windowOk, now, closeDelaySecs, minDisputeSecs });
}
/** The close a key is priced at no earlier than: its own, or the later key a request that joined it would have had. */
export const dueOf = (key, day) => Math.max(key, Number(day?.notBefore ?? 0));
