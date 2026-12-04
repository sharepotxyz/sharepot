// SharePot vaults on Solana: the keeper's rules as pure functions (no RPC, no keys), tested by strategy.test.mjs. The
// keeper (keeper.mjs) reads the chain, calls these, and sends what they say. Rules: server/solana-vault/INTERFACE.md
// "Keeper rules"; amounts are raw token units as BigInt (stock: the pool token, 8 decimals for SPYx; USDC: 6).
//
//  * "others" = every position in the pool except the two vaults' own. Their exposure after this close's queue:
//    per tier, held + entries queued (dep_in, both buckets) − exits queued (red_queued at the tier's share value),
//    minus the vaults' own tokens in that tier; L = Σ c × tokens on the long side, S on the short side, T = L + S,
//    r = (L − S) / T. Every threshold test is done in integers (D × 10 000 ≥ bps × T), never with a rounded r.
//  * Streaks: consecutive settled closes with r ≥ 0.20 (long) / r ≤ −0.20 (short), r taken from the pool as it stands
//    after that settlement. Skipped days are no close: they neither count nor break a streak. A keeper that missed a
//    settled close (it was down for a whole day) cannot know r at it and restarts the streak from the close it sees.
//  * Stable vault (fills the short side through the hedge tier) enters when r ≥ 0.20, the long streak ≥ 3 and the
//    stock vault is out; mirror image for the stock vault (long side, Long 2x) with shorts ahead. Target in tokens:
//    V* = T(√(1 + |r|) − 1) / c = (√(T² + T·|D|) − T) / c — the size that maximises the funding the vault collects,
//    H·(D − H)/(T + H) — capped by what it can afford (stable: its NAV after the withdrawals due at this close; stock:
//    its stock and, the 1x guard, its USDC after them). While in: top up only if V* > 1.25 × current; reduce to V* if
//    current > |L − S| (part would be unmatched); exit fully once |r| < 0.05 on its side; always reduce to the cap first
//    (withdrawals due at this close are freed before anything else).
//  * "In" means a position of at least VAULT_IN_BPS (1 %) of the vault's NAV: were the stable vault the pool's treasury
//    (the layout before 2026-12-04; the platform is now), every fee would land in its hedge as shares; dust alone does
//    not make it "in". A top-up is a further entry and
//    needs what an entry needs (its side ≥ 20 % ahead for 3 closes, the other vault out) besides V* > 1.25 × current.
//  * Withdrawals due at a close are paid right after it, so in its gap a vault frees at least the leavers' share of its
//    position, in shares (rounded up): a share of a tier is the same fraction of it whatever the close does to the
//    price, so what comes out covers the leavers' part of the NAV priced at that close (the stock vault always; the
//    stable vault unless its USDC alone covers them with its reserve to spare), and it never adds to its position at a
//    close where members leave. The stable vault keeps VAULT_RESERVE_BPS (1 %) of its NAV in USDC for what a close
//    adds to the NAV but not to its cash (fee shares, funding on what stays invested).
//  * Never both vaults in after one close: a vault enters only when the other holds nothing after this close.
//  * Trades are state-based, never tied to sending a close (anyone may send close_day; audit 2026-12-02 清單外 B):
//    outside the gap the stable vault sells any loose stock it has (it is 0x: USDC or hedged stock only), and the
//    stock vault keeps its own USDC and its own stock (loose + in the pool, at the last close) within VAULT_BAND_BPS
//    (5 %) of its NAV of each other by trading half the difference — that turns priced deposits into half/half and
//    pays leavers (their share of its stock is sold) whoever priced the close. It never sells stock to change state:
//    entering or leaving Long 2x moves stock between loose and the pool, which the band does not see.
//  * The desk quotes the live price: last close × (live price / last official close), from a live price at most
//    VAULT_LIVE_MAX_AGE_SECS old while the market is open (the last session's final price while it is closed), and
//    only inside the program's ±trade bound of the last close; without one the vault does not trade (and says why).
//  * The program (SPEC.md, Deviations 9–17) counts only the vault's books — min(ledger, balance), gifts are not in
//    them — and lets only its own part trade or enter (net of what it owes and of members' unpriced deposits): a
//    deposit is traded or entered after the close that prices it. The stable vault buys only with hedge_buy (straight
//    into its hedge) and its loose stock is sold by the desk alone (desk_sell). Desk trades are capped (turnoverRoom:
//    a daily part of its value now + an allowance carried from priced deposits); the keeper sizes every trade under
//    the cap (fitTurnover) and alerts when what it needed did not fit. Pricing has a virtual holder (VS, VA).

export const STABLE = 0, STOCK = 1;
export const BPS = 10_000n;
/** The program's virtual holder (state.rs VIRTUAL_SHARES / VIRTUAL_USD): VS shares and VA raw USDC in every price. */
export const VS = 1_000_000n, VA = 1n;
export const DEFAULTS = Object.freeze({ enterBps: 2000n, exitBps: 500n, streakCloses: 3, topUpBps: 12_500n, minTokens: 10_000n, reserveBps: 100n, inBps: 100n, bandBps: 500n });
/** The fewest tokens in its tier that make a vault "in": inBps of its NAV, and never below minTokens. */
export const inMinOf = (navUsd, value, m, cfg = DEFAULTS) => maxB(cfg.minTokens, navUsd > 0n ? tokensOfUsd((navUsd * cfg.inBps) / BPS, value, m, false) : 0n);

const big = (x) => (typeof x === "bigint" ? x : BigInt(x));
export const minB = (a, b) => (a < b ? a : b);
export const maxB = (a, b) => (a > b ? a : b);
export const ceilDiv = (a, b) => (a <= 0n ? 0n : (a + b - 1n) / b);

/** floor(√n) for n ≥ 0. */
export function isqrt(n) {
  n = big(n);
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);   // ≥ √n
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; }
}

// ---------------------------------------------------------------- units
/** Tokens a number of shares of `tier` ({held, shares}) is worth, rounded down. */
export const sharesToTokens = (sh, tier) => (tier.shares > 0n ? (big(sh) * tier.held) / tier.shares : 0n);
/** Shares of `tier` worth `tok` tokens (rounded up by default: an exit of these frees at least `tok`). */
export function tokensToShares(tok, tier, up = true) {
  if (tier.held === 0n || tier.shares === 0n) return 0n;
  const n = big(tok) * tier.shares;
  return up ? ceilDiv(n, tier.held) : n / tier.held;
}
/** USDC raw units of `x` raw stock units at perp value `value` (= the program's usd(): x × value × 10^usdcDec /
 *  (valueScale × 10^stockDec)), rounded down or up. `m` = { usdcDecimals, stockDecimals, valueScale }. */
export function usdOf(x, value, m, up = false) {
  const num = big(value) * 10n ** BigInt(m.usdcDecimals), den = big(m.valueScale) * 10n ** BigInt(m.stockDecimals);
  return up ? ceilDiv(big(x) * num, den) : (big(x) * num) / den;
}
/** Raw stock units worth `u` USDC raw units at `value`, rounded down or up. */
export function tokensOfUsd(u, value, m, up = false) {
  const num = big(value) * 10n ** BigInt(m.usdcDecimals), den = big(m.valueScale) * 10n ** BigInt(m.stockDecimals);
  if (num === 0n) return 0n;
  return up ? ceilDiv(big(u) * den, num) : (big(u) * den) / num;
}

// ---------------------------------------------------------------- the pool's queue and the vaults' share of it
/** Entries and exits waiting for the next close(s): every unsettled Day account in `days` (normDay, any order), summed
 *  per tier. `depIn` gross (both buckets), `redShares` only of the tier's current generation (an older one is void). */
export function queueOf(pool, days) {
  const n = pool.tiers.length, depIn = Array(n).fill(0n), redShares = Array(n).fill(0n);
  for (const d of days) {
    if (!d) continue;
    for (let i = 0; i < n; i++) {
      depIn[i] += d.batches[i][0].depIn + d.batches[i][1].depIn;
      if (d.redGen[i] === pool.tiers[i].gen) redShares[i] += d.redQueued[i][0] + d.redQueued[i][1];
    }
  }
  return { depIn, redShares };
}

/**
 * One vault's tokens in its tier. `pos` = normPos or null; `filledShares` = shares of its filled entries not booked yet
 * (the keeper credits them first, so normally 0); `feeShares` = the pool's waiting fee shares when the vault is the
 * treasury and its tier the hedge tier (they are its own); entries/exits of days after `lastSettled` are still queued;
 * those of `day` (the day being decided) are this gap's own requests.
 *   now   — tokens it has in the tier now (its queued exits are still in the tier until their close)
 *   after — after the queue fills (queued exits gone, queued entries in)
 *   base  — like `after` but without this day's own requests: what the decision starts from
 */
export function vaultHoldings({ tier, pos, filledShares = 0n, feeShares = 0n, lastSettled, day }) {
  let booked = 0n, outAll = 0n, outDay = 0n, inAll = 0n, inDay = 0n;
  if (pos) {
    if (pos.gen === tier.gen) booked = pos.shares;
    for (const x of pos.exits) if (x.day > lastSettled && x.redGen === tier.gen) { outAll += x.red; if (x.day === day) outDay += x.red; }
    for (const e of pos.entries) if (e.day > lastSettled) { inAll += e.dep; if (e.day === day) inDay += e.dep; }
  }
  const heldShares = booked + filledShares + feeShares;
  return {
    heldShares, queuedOutShares: outAll, reqOutShares: outDay, queuedIn: inAll, reqIn: inDay,
    now: sharesToTokens(heldShares + outAll, tier),
    after: sharesToTokens(heldShares, tier) + inAll,
    base: sharesToTokens(heldShares + outDay, tier) + inAll - inDay,
  };
}

/**
 * Others' exposure after the queue. `queue` = queueOf(...); `vaults` = [{ tier: index, after: tokens }] (the vaults'
 * own tokens after the queue, from vaultHoldings). Returns per tier { i, c, isLong, tokens (held now), queueIn,
 * queueOut (exits at the share value), others } and the sums `long`, `short` (Σ c × others' tokens).
 */
export function othersAfterQueue(pool, queue, vaults) {
  let long = 0n, short = 0n;
  const tiers = pool.tiers.map((t, i) => {
    const queueOut = sharesToTokens(queue.redShares[i], t);
    let others = t.held + queue.depIn[i] - queueOut;
    for (const v of vaults) if (v.tier === i) others -= v.after;
    if (others < 0n) others = 0n;
    if (t.isLong) long += BigInt(t.c) * others; else short += BigInt(t.c) * others;
    return { i, c: t.c, isLong: t.isLong, tokens: t.held, queueIn: queue.depIn[i], queueOut, others };
  });
  return { tiers, long, short };
}

/** Others' exposure as the pool stands after its last settlement (no queue): `vaults` = [{ tier, now }]. */
export function othersSettled(pool, vaults) {
  let long = 0n, short = 0n;
  pool.tiers.forEach((t, i) => {
    let o = t.held;
    for (const v of vaults) if (v.tier === i) o -= v.now;
    if (o < 0n) o = 0n;
    if (t.isLong) long += BigInt(t.c) * o; else short += BigInt(t.c) * o;
  });
  return { long, short };
}

/** r as a plain number (display only; every rule compares in integers). */
export const ratio = (L, S) => (L + S > 0n ? Number(L - S) / Number(L + S) : 0);
/** |r| ≥ bps/10 000 with the crowded side `longs` (true) or shorts (false). */
export function ahead(L, S, longs, bps) {
  const T = L + S, D = longs ? L - S : S - L;
  return T > 0n && D > 0n && D * BPS >= big(bps) * T;
}

// ---------------------------------------------------------------- streaks
/**
 * `prev` = { day, long, short } (the last settled day counted, 0 at first); `lastSettled` = the pool's last settled or
 * skipped day; `settledDays` = the days in (prev.day, lastSettled] that SETTLED (skipped ones left out); L, S = others'
 * exposure after the last of them. Returns the new { day, long, short }.
 */
export function updateStreaks(prev, { lastSettled, settledDays, L, S }, cfg = DEFAULTS) {
  const p = { day: prev?.day ?? 0, long: prev?.long ?? 0, short: prev?.short ?? 0 };
  if (lastSettled <= p.day) return p;
  const n = settledDays.filter((d) => d > p.day && d <= lastSettled).length;
  if (n === 0) return { ...p, day: lastSettled };                       // only skipped days: no close happened
  const fresh = n === 1 && p.day > 0;                                      // exactly the next close: extend; else restart
  const lng = ahead(L, S, true, cfg.enterBps), sht = ahead(L, S, false, cfg.enterBps);
  return { day: lastSettled, long: lng ? (fresh ? p.long + 1 : 1) : 0, short: sht ? (fresh ? p.short + 1 : 1) : 0 };
}

// ---------------------------------------------------------------- targets and caps
/** V* in tokens of a tier with multiple c: (√(T² + T·D) − T) / c, D = the crowded side's lead (> 0). */
export function vStar(L, S, kind, c = 1) {
  const T = L + S, D = kind === STABLE ? L - S : S - L;
  if (T <= 0n || D <= 0n) return 0n;
  return (isqrt(T * T + T * D) - T) / BigInt(c);
}
/** Stable vault: the most hedge tokens it may hold after this close — the NAV kept by the members who stay
 *  ((1 − f) × NAV, f = shares leaving at this close / all shares) less its USDC reserve, in tokens at `value`. */
export function stableCap({ navUsd, redShares, totalShares, value, m, reserveBps = DEFAULTS.reserveBps }) {
  if (totalShares <= 0n || navUsd <= 0n) return 0n;
  const keep = (navUsd * (totalShares - redShares)) / totalShares - (navUsd * reserveBps) / BPS;
  return keep > 0n ? tokensOfUsd(keep, value, m, false) : 0n;
}
/** The fewest shares of its position a vault must exit in the gap before a close that pays `redShares` of its
 *  `totalShares`: the leavers' share of it, rounded up (0 when nobody leaves; for the stable vault also 0 when its own
 *  USDC covers them with its reserve to spare). */
export function withdrawFloor({ kind, usdcOwn, navUsd, redShares, totalShares, heldShares, reserveBps = DEFAULTS.reserveBps }) {
  if (redShares <= 0n || totalShares <= 0n || heldShares <= 0n) return 0n;
  if (kind === STABLE && usdcOwn >= (navUsd * redShares) / totalShares + (navUsd * reserveBps) / BPS) return 0n;
  return minB(heldShares, ceilDiv(heldShares * redShares, totalShares));
}
/** Stock vault: the most Long 2x tokens after this close — the stock the staying members keep (after any USDC it still
 *  owes is sold out of it) and, the 1x guard, no more than their USDC is worth. `usdcOwn` = USDC net of pending
 *  deposits and of what is owed (may be < 0); `stockOwn` = its own stock, loose and in the pool. */
export function stockCap({ usdcOwn, stockOwn, redShares, totalShares, value, m }) {
  if (totalShares <= 0n) return 0n;
  const keep = (x) => (x * (totalShares - redShares)) / totalShares;
  let stock = keep(stockOwn), usdc = 0n;
  if (usdcOwn < 0n) stock -= tokensOfUsd(-usdcOwn, value, m, true); else usdc = keep(usdcOwn);
  return maxB(0n, minB(stock, tokensOfUsd(usdc, value, m, false)));
}

const pct = (L, S) => `${Math.round(Math.abs(ratio(L, S)) * 100)}%`;
const fmt = (raw, dec = 8) => (Number(raw) / 10 ** dec).toLocaleString("en-US", { maximumFractionDigits: 4 });

/**
 * The decision for one vault at this close. kind STABLE / STOCK; L, S = others' exposure after the queue; streak =
 * { long, short }; base = its tokens after this close if it does nothing now; cap = stableCap / stockCap; otherOut = the
 * other vault holds nothing after this close; c = its tier's multiple; leaving = members withdraw at this close (then
 * it does not add to its position); free = tokens it must free at least for them (withdrawFloor, in tokens). Returns
 * { action, target, amount, reason }: action ∈ stay-out | wait | enter | top-up | hold | reduce | exit, target = its
 * tokens after this close, amount = tokens it moves (|target − base|).
 */
export function decide({ kind, L, S, streak, base, cap, otherOut, c = 1, leaving = false, free = 0n, inMin = 0n, cfg = DEFAULTS }) {
  const stable = kind === STABLE, side = stable ? "longs" : "shorts", other = stable ? "the stock vault" : "the stable vault";
  const fills = stable ? "the short side" : "the long side", n = stable ? streak.long : streak.short;
  const lead = pct(L, S), crowded = ahead(L, S, stable, cfg.enterBps), stay = ahead(L, S, stable, cfg.exitBps);
  const D = stable ? L - S : S - L, v = vStar(L, S, kind, c), capped = maxB(cap, 0n), min = cfg.minTokens;
  const out = (action, reason) => ({ action, target: base, amount: 0n, reason });
  const move = (action, target, reason) => ({ action, target, amount: target > base ? target - base : base - target, reason });
  const capNote = (t) => (t < v ? `, capped at ${fmt(t)} by ${stable ? "its NAV after the withdrawals due and its USDC reserve" : "its stock and, 1x, its USDC after the withdrawals due"}` : "");
  if (base < maxB(min, inMin)) {
    if (!crowded) {
      if (L + S === 0n) return out("stay-out", "the pool is empty");
      if (D <= 0n) return out("stay-out", `${stable ? "shorts" : "longs"} ahead ${lead}: the ${stable ? "stable" : "stock"} vault only fills ${fills} when ${side} are ahead`);
      return out("stay-out", `${side} ahead ${lead}: enters only when ${side} are ${Number(cfg.enterBps) / 100}% ahead`);
    }
    if (n < cfg.streakCloses) return out("wait", `${side} ahead ${lead} for ${n} close${n === 1 ? "" : "s"}; enters after ${cfg.streakCloses}`);
    if (!otherOut) return out("wait", `${side} ahead ${lead}, but ${other} is in: the two vaults are never in at once`);
    if (leaving) return out("wait", `${side} ahead ${lead} for ${n} closes, but members leave at this close: enters at a later one`);
    const t = minB(v, capped);
    if (t < min) return out("stay-out", `${side} ahead ${lead} for ${n} closes, but the vault has nothing to put in${cap < v ? " after the withdrawals due" : ""}`);
    return move("enter", t, `${side} ahead ${lead} for ${n} closes: fills ${fills} with ${fmt(t)} tokens (T(√(1+r)−1) = ${fmt(v)}${capNote(t)})`);
  }
  if (!stay) return move("exit", 0n, `${side} ahead only ${D > 0n ? lead : "0%"} (below ${Number(cfg.exitBps) / 100}%): exits fully`);
  let want = base, why = "hold";
  if (BigInt(c) * base > D) { want = v; why = "unmatched"; }
  else if (v * BPS > cfg.topUpBps * base && otherOut && crowded && n >= cfg.streakCloses) { want = v; why = "top-up"; }
  if (want > capped) { want = capped; why = want < base ? "cap" : why; }
  if (leaving && want > base) { want = base; why = "hold"; }                       // no top-up while members leave
  if (free > 0n && want > base - minB(free, base)) { want = base - minB(free, base); why = "cap"; }
  if (want < min) return move("exit", 0n, why === "cap" ? "the withdrawals due take all it holds: exits fully" : `${side} ahead ${lead}: its target is below the smallest move, exits fully`);
  const d = want > base ? want - base : base - want;
  if (d < min && free === 0n) return out("hold", `${side} ahead ${lead}${crowded ? ` for ${n} close${n === 1 ? "" : "s"}` : ""}: holds ${fmt(base)} (target ${fmt(v)}; tops up when it is over ${Number(cfg.topUpBps) / 100}% of that, ${side} ${Number(cfg.enterBps) / 100}% ahead for ${cfg.streakCloses} closes)`);
  if (want > base) return move("top-up", want, `${side} ahead ${lead}: target ${fmt(v)} is more than ${Number(cfg.topUpBps) / 100}% of its ${fmt(base)}: tops up${capNote(want)}`);
  if (why === "cap") return move("reduce", want, `withdrawals due at this close: frees ${fmt(base - want)} tokens first`);
  return move("reduce", want, `${side} ahead ${lead}: ${fmt(base)} would be partly unmatched (lead ${fmt(D)}): reduces to the target ${fmt(want)}`);
}

/** Which vault decides first: the one that is in (its exit can free the way for the other), else the stable one. */
export const decideOrder = (stableBase, stockBase, min = DEFAULTS.minTokens) => (stockBase >= min && stableBase < min ? [STOCK, STABLE] : [STABLE, STOCK]);

// ---------------------------------------------------------------- what to send in the gap
/**
 * Requests that move the vault from `base` to `target` tokens after this close, given what it already requested for
 * this day (`reqIn` entry tokens, `reqOutShares` exit shares) — so a second run in the same gap sends nothing more.
 * `availShares` = shares it can still exit. Returns { enter, cancel, exitShares } (0n = nothing).
 */
export function gapOrders({ target, base, reqIn, reqOutShares, availShares, tier, minOutShares = 0n, minTokens = DEFAULTS.minTokens }) {
  let wantIn = 0n, wantOut = 0n;
  if (target > base) wantIn = target - base;
  else if (target < base) wantOut = target === 0n ? availShares + reqOutShares : minB(availShares + reqOutShares, tokensToShares(base - target, tier, true));
  if (minOutShares > wantOut) wantOut = minB(availShares + reqOutShares, minOutShares);   // the leavers' share, in shares
  const r = { enter: 0n, cancel: 0n, exitShares: 0n };
  if (wantIn >= reqIn + minTokens) r.enter = wantIn - reqIn;
  else if (reqIn >= wantIn + minTokens) r.cancel = reqIn - wantIn;
  if (wantOut > reqOutShares) {
    const sh = minB(wantOut - reqOutShares, availShares);
    if (target === 0n || minOutShares > reqOutShares || sharesToTokens(sh, tier) >= minTokens) r.exitShares = sh;
  }
  return r;
}

// ---------------------------------------------------------------- after a close
/** The program's close_day NAV (port of engine.rs close_day): value of the current total_shares, rounded down. */
export function navAtClose({ usdcBalance, stockBalance, posTokens, owedUsdc, pendingUsdc, pendingStock, value, m }) {
  const a = usdcBalance + usdOf(stockBalance + posTokens, value, m, false);
  const l = owedUsdc + pendingUsdc + usdOf(pendingStock, value, m, true);
  return a - l;
}

/**
 * The stock vault's half/half, from its state alone (whoever sent the close; outside the gap). `usdcOwn` = USDC net of
 * pending deposits and of what is owed (may be < 0 right after a close that priced withdrawals), `looseStock` = its
 * stock not pending, `inPool` = its tokens in the perp (held, queued, unclaimed), all valued at the last close
 * (`value`). When the two halves differ by more than `bandBps` of its NAV it trades half the difference: { buy: true,
 * usdc } spends that much USDC on stock, { buy: false, stock } sells that many loose tokens (never more than are loose:
 * what is in the pool moves only in the gap). Whatever it owes beyond its USDC is always covered first, as far as its
 * loose stock goes. null = inside the band (or dust).
 */
export function stockRebalance({ usdcOwn, looseStock, inPool, value, m, bandBps = DEFAULTS.bandBps, minTokens = DEFAULTS.minTokens }) {
  if (!value) return null;
  const stockUsd = usdOf(maxB(looseStock, 0n) + inPool, value, m), nav = usdcOwn + stockUsd;
  const sell = (usd) => { const stock = minB(maxB(looseStock, 0n), tokensOfUsd(usd, value, m, true)); return stock > 0n && (stock >= minTokens || usdcOwn < 0n) ? { buy: false, stock } : null; };
  if (nav <= 0n) return usdcOwn < 0n ? sell(-usdcOwn) : null;                // insolvent at the last close: only pay what is owed
  const diff = usdcOwn - stockUsd, band = (nav * big(bandBps)) / BPS;
  if (diff > band) {
    const usdc = diff / 2n;
    return tokensOfUsd(usdc, value, m) >= minTokens ? { buy: true, usdc } : null;
  }
  if (-diff > band || usdcOwn < 0n) return sell(maxB(-diff / 2n, -usdcOwn));
  return null;
}

/**
 * The value (pool units, like pool.last_value) the desk trades at now: the last close moved by the stock's move since
 * it, `lastValue × price / lastClose` (lastValue is the pool's value — a total-return value since 2026-12-04 — and
 * the move comes from the live price alone, prices in dollars with 4 decimals; on an ex-dividend day the quote is
 * therefore that dividend below where the close will settle, as on Base's desk). `live` = sources.liveOf(): { ok, price, lastClose, at (unix, wall clock), open } or
 * { ok: false, reason }. While the market is open the price must be at most `maxAgeSecs` old; while it is closed it is
 * the last session's final price (liveOf checks that) and stands. Returns { value, movePct } or { value: null, why }.
 * Whether a quote at this value fits the program's bound is withinBound()'s call (the keeper checks every quote).
 */
export function deskValue({ lastValue, live, wallNow, maxAgeSecs = 120 }) {
  if (!lastValue) return { value: null, why: "the pool has no settled close yet" };
  if (!live?.ok) return { value: null, why: `no live price (${String(live?.reason ?? "not read").slice(0, 160)})` };
  if (live.open && wallNow - live.at > maxAgeSecs) return { value: null, why: `the live price is ${Math.round(wallNow - live.at)} s old (at most ${maxAgeSecs} s while the market is open)` };
  const p = BigInt(Math.round(live.price * 10_000)), c = BigInt(Math.round(live.lastClose * 10_000));
  if (!(p > 0n && c > 0n)) return { value: null, why: `not a price: ${live.price} / ${live.lastClose}` };
  const value = (big(lastValue) * p) / c;
  return { value, movePct: Math.round((Number(p - c) / Number(c)) * 10_000) / 100 };
}
/** What `redShares` of `totalShares` are paid at a close with NAV `nav` (engine.rs close_day, the virtual holder). */
export const payoutOf = (redShares, nav, totalShares) => (redShares > 0n && totalShares > 0n && nav >= 0n ? (redShares * (nav + VA)) / (totalShares + VS) : 0n);

/**
 * What counted desk trades may still move (USDC raw; engine.rs turnover_room): the daily part — the vault's value now
 * × turnover_bps / 10 000, less what it gave since the pool's last settled (or skipped) day — plus `flow_left`, the
 * allowance carried from priced deposits net of priced withdrawals (flowAfterClose). `v` = normVault (turnoverBps, turnoverDay, turnoverUsed, flowLeft),
 * `navNow` = the vault's value now (navNowOf: books + perp position at the last close − owed − pending; exits in
 * flight left out), `lastSettled` = pool.last_settled.
 */
export function turnoverRoom(v, navNow, lastSettled) {
  const used = v.turnoverDay === lastSettled ? big(v.turnoverUsed) : 0n;
  const day = (maxB(big(navNow), 0n) * BigInt(v.turnoverBps)) / BPS;
  return maxB(day - used, 0n) + big(v.flowLeft ?? 0n);
}
/** The allowance a close leaves (engine.rs close_day, fix review R3-1): what deposits brought less what withdrawals
 *  took, never below 0 and never above the NAV after the close — a deposit that leaves again leaves no allowance. */
export const flowAfterClose = (flowLeft, depUsd, usdcOut, navAfter) => minB(maxB(big(flowLeft) + big(depUsd) - big(usdcOut), 0n), maxB(big(navAfter), 0n));
/** What a close brings in and pays out (USDC raw) for the vault days it prices (normVaultDay: depUsdc, depStock,
 *  redShares), each day rounded on its own as engine.rs close_day does (Σ of floors, not the floor of the Σ). */
export function closeSums(vdays, nav, totalShares, value, m) {
  let depUsd = 0n, owedAdd = 0n;
  for (const d of vdays) {
    depUsd += big(d.depUsdc) + usdOf(d.depStock, value, m);
    owedAdd += payoutOf(big(d.redShares), big(nav), big(totalShares));
  }
  return { depUsd, owedAdd };
}
/** engine.rs unit_tolerance: one raw stock unit's worth at the top of the price bound, rounded up — the rounding a sale
 *  covering exactly what is owed may carry without counting. */
export const unitTolerance = (value, m, boundBps) => ceilDiv(usdOf(1n, value, m, true) * (BPS + BigInt(boundBps)), BPS);
/** The USDC a quote counts against the cap: a purchase all of it; a sale what it brings beyond the USDC the vault is
 *  short of for its members (`short` = owed + pending − held) and one unit's tolerance — when it is short at all. */
export const countedOf = (q, short = 0n, tol = 0n) => (q.buy ? q.usdc : maxB(0n, q.usdc - (short > 0n ? short + tol : 0n)));
/** `q` made to fit what the cap leaves (`left`), at the desk's `value`: { q } unchanged, { q: smaller, capped } or
 *  { q: null, capped } when nothing (above dust) fits. A sale while members are owed (`short` > 0) always covers ALL
 *  they are owed, rounded UP to a whole raw stock unit (the program exempts that unit, `tol`): never a few raw units
 *  short, which would leave the last claimer at NotYetLiquid (audit fix review R-4). */
export function fitTurnover(q, left, short, value, m, minTokens = DEFAULTS.minTokens, tol = 0n) {
  const s = maxB(short, 0n);
  if (countedOf(q, s, tol) <= left) return { q, capped: false };
  if (q.buy) { const smaller = buyForUsdc(left, value, m, minTokens); return { q: smaller && smaller.usdc <= left ? smaller : null, capped: true }; }
  // what the cap leaves (a sale is paid ceil(usd): one raw unit less keeps it inside) or, if more, all that is owed
  const ex = s > 0n ? s + tol : 0n;
  const forLeft = tokensOfUsd(maxB(left + ex - 1n, 0n), value, m, false), forShort = s > 0n ? tokensOfUsd(s, value, m, true) : 0n;
  const smaller = sellQuote(minB(q.stock, maxB(forLeft, forShort)), value, m, s > 0n ? 1n : minTokens);
  return { q: smaller, capped: true };
}

/** Why a quote at the desk's value is refused by the program's bound, for the plan (null when it fits). */
export function boundNote(q, v, lastValue, movePct) {
  if (!q || withinBound(q, v, lastValue)) return null;
  return `the stock moved ${movePct >= 0 ? "+" : ""}${movePct}% since the last close: a trade at the live price is outside the program's ±${Number(v.tradeBoundBps) / 100}% bound`;
}
/** A purchase spending at most `usdc` at `value` (as many whole raw tokens as it buys; the vault pays floor(usd)). */
export function buyForUsdc(usdc, value, m, minTokens = DEFAULTS.minTokens) {
  return buyQuote(tokensOfUsd(maxB(usdc, 0n), value, m, false), value, m, minTokens);
}

/**
 * Which other token accounts of a vault's Authority to sweep this run (audit 清單外 A: anyone can open hundreds of
 * empty ones). `accounts` = [{ pubkey, amount }] as one getTokenAccountsByOwner (jsonParsed) call lists them, with
 * their balances; the vault's own account is left out, empty ones are skipped, the largest go first (an exit claimed
 * elsewhere is one big account; dust gifts are many small ones) and at most `max` are taken.
 */
export function sweepPlan(accounts, own, max) {
  return accounts.filter((a) => a.pubkey !== own && big(a.amount) > 0n).sort((a, b) => (big(b.amount) > big(a.amount) ? 1 : big(b.amount) < big(a.amount) ? -1 : 0)).slice(0, max);
}

/** A sale of `stock` loose tokens at `value`: the desk pays ceil(usd) (the vault's favour). */
export function sellQuote(stock, value, m, minTokens = DEFAULTS.minTokens) {
  if (stock < minTokens) return null;
  const usdc = usdOf(stock, value, m, true);
  return usdc > 0n ? { buy: false, stock, usdc } : null;
}
/** A purchase of `stock` tokens at `value`: the vault pays floor(usd) (its favour). */
export function buyQuote(stock, value, m, minTokens = DEFAULTS.minTokens) {
  if (stock < minTokens) return null;
  const usdc = usdOf(stock, value, m, false);
  return usdc > 0n ? { buy: true, stock, usdc } : null;
}

/** The program's price bound for a trade (vault engine check_buy_price / check_sell_price), checked before sending so a
 *  wrong quote is our bug report, not a failed transaction. `v` = { tradeBoundBps, usdcDecimals, stockDecimals,
 *  valueScale }, `value` = pool.last_value. */
export function withinBound(q, v, value) {
  const b = BigInt(v.tradeBoundBps);
  if (q.buy) return q.usdc <= (usdOf(q.stock, value, v, false) * (BPS + b)) / BPS;
  return q.usdc >= ceilDiv(usdOf(q.stock, value, v, true) * (BPS - b), BPS);
}

/** Whatever members are owed beyond the vault's USDC (net of pending deposits, which a claim never uses): the loose
 *  stock to sell for it, rounded up so the USDC received covers it, at most what is loose. */
export function shortfallSale({ usdcBalance, pendingUsdc, owedUsdc, looseStock, value, m, minTokens = 1n }) {
  const need = pendingUsdc + owedUsdc - usdcBalance;
  if (need <= 0n || looseStock <= 0n) return null;
  return sellQuote(minB(tokensOfUsd(need, value, m, true), looseStock), value, m, minTokens);
}

// ---------------------------------------------------------------- the plan's forecast
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
/** Both sides after this close incl. the vaults' actions; fill ratios; funding per day and who pays it. */
export function forecast({ long, short, fundingBps }) {
  const T = long + short;
  const matched = (a, b) => (a > 0n ? round(Math.min(1, Number(b) / Number(a)), 4) : 1);
  return {
    long: long.toString(), short: short.toString(), matchedLong: matched(long, short), matchedShort: matched(short, long),
    fundingBpsPerDay: T > 0n ? round((fundingBps * Number(long > short ? long - short : short - long)) / Number(T), 2) : 0,
    payer: long > short ? "long" : short > long ? "short" : null,
  };
}
/** A vault's exposure to the stock as a multiple of its NAV after this close: loose stock counts 1x; stable: its hedge
 *  tokens count 1x on the unmatched part; stock: Long 2x tokens count 1x + 1x on the matched part. */
export function exposureOf({ kind, loose, inPool, matched, value, m, nav }) {
  if (nav <= 0n) return 0;
  const lo = Number(usdOf(loose, value, m)), p = Number(usdOf(inPool, value, m));
  const x = kind === STABLE ? lo + p * (1 - matched) : lo + p * (1 + matched);
  return round(x / Number(nav), 4);
}

// ---------------------------------------------------------------- what a close earned a vault (history)
/**
 * Port of the perp program's settlement (engine.rs process: the price shift, then funding on the same exposures, then
 * the fills) on the pool as it stood before a close. `tiers` = [{ c, isLong, gen, held, shares }] before the close,
 * `prev` / `value` = the last settled value and this close's, `day` = the settled Day account (normDay: its queue and
 * cancel fees). Returns per tier the tokens the price move and the funding moved (signed), and the fees this close
 * took (they become the treasury's hedge shares). Wiped tiers are not modelled (their crumbs go to dust).
 */
export function settleBreakdown({ tiers, prev, value, fundingBps, feeBps, day }) {
  const n = tiers.length, x = tiers.map((t) => BigInt(t.c) * t.held), held = tiers.map((t) => t.held);
  let el = 0n, es = 0n;
  tiers.forEach((t, i) => { if (t.isLong) el += x[i]; else es += x[i]; });
  const m = minB(el, es), price = Array(n).fill(0n), funding = Array(n).fill(0n);
  const shift = (payersLong, a, b, c, d, eRecv) => {
    let paid = 0n;
    tiers.forEach((t, i) => { if (t.isLong !== payersLong || x[i] === 0n) return; let p = (((x[i] * a) / b) * c) / d; if (p > held[i]) p = held[i]; held[i] -= p; paid += p; });
    if (paid === 0n) return;
    tiers.forEach((t, i) => { if (t.isLong === payersLong || x[i] === 0n) return; held[i] += (paid * x[i]) / eRecv; });
  };
  if (m !== 0n && prev !== 0n) {
    const h0 = [...held];
    if (value > prev) shift(false, m, es, value - prev, value, el); else if (value < prev) shift(true, m, el, prev - value, value, es);
    held.forEach((h, i) => { price[i] = h - h0[i]; });
    if (fundingBps && el !== es) {
      const h1 = [...held], longsPay = el > es, imb = longsPay ? el - es : es - el;
      let total = (((BigInt(fundingBps) * imb * m) / (BPS * (el + es))) * prev) / value;
      if (total > m) total = m;
      if (total !== 0n) { if (longsPay) shift(true, total, el, 1n, 1n, es); else shift(false, total, es, 1n, 1n, el); }
      held.forEach((h, i) => { funding[i] = h - h1[i]; });
    }
  }
  let fee = day.cancelFee ?? 0n;
  tiers.forEach((t, i) => {
    let h = held[i], sh = t.shares;
    for (const b of [0, 1]) {
      const r = day.redGen[i] === t.gen ? day.redQueued[i][b] : 0n;
      if (r === 0n || sh === 0n) continue;
      const out = (r * h) / sh;
      h -= out; sh -= r;
      if (b === 0) fee += (out * BigInt(feeBps)) / BPS;
    }
    fee += (day.batches[i][0].depIn * BigInt(feeBps)) / BPS;
  });
  return { price, funding, fee, longExp: el, shortExp: es };
}

/** One vault's part of a close: its shares' part of its tier's price and funding moves, and (the stable vault as the
 *  treasury) the close's fees; tokens signed, and in USDC at the close's value (rounded toward zero). */
export function vaultCloseShare({ breakdown, tier, tierShares, vaultShares, treasury, value, m }) {
  const part = (x) => (tierShares > 0n ? (x * vaultShares) / tierShares : 0n);
  const priceTokens = part(breakdown.price[tier]), fundingTokens = part(breakdown.funding[tier]), feeTokens = treasury ? breakdown.fee : 0n;
  const usd = (t) => (t < 0n ? -usdOf(-t, value, m) : usdOf(t, value, m));
  return { priceTokens, fundingTokens, feeTokens, priceUsd: usd(priceTokens), fundingUsd: usd(fundingTokens), feesUsd: usd(feeTokens) };
}
