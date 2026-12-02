// SharePot vaults keeper on Solana: one idempotent tick, run from cron every 2 minutes under flock, for every pool of
// the network that has vaults (server/solana-perps.json `vaultProgramId` + `usdcMint`). Every decision is taken from the
// chain's state at that moment; the only thing kept on disk is each pool's streak counter (vault-streaks.json). A run
// that dies halfway leaves nothing half-done that the next run would not see and finish: what has to happen together
// is sent in one transaction (a close and its trade; a stable vault's purchase and its hedge entry).
// Each run, per pool and vault (rules: strategy.mjs, INTERFACE.md "Keeper rules"):
//   1. housekeeping — opens the vault's perp position (perp `credit`, the keeper pays the rent), books its filled
//      entries (`credit`), withdraws its filled exits into the vault (`perp_claim`), and if someone claimed one of them
//      outside the vault, sweeps the stray tokens back (`sweep`) and accounts for them (`resolve_exit`);
//   2. close — as soon as the latest settled close allows, prices the vault's open days (`close_day`) and, in the same
//      transaction, trades with the desk: the stable vault sells its loose stock; the stock vault turns the deposits
//      just priced into half USDC / half stock and sells the leavers' share of its stock;
//   3. pay — sells loose stock for anything members are owed beyond its USDC (a claim never waits for a keeper twice);
//   4. streaks — once per settled close; and what each close earned each vault (price move, funding, fees), replayed
//      from the pool as the keeper last saw it before that close (vault-history.json, served as /api/vault-history);
//   5. plan — writes <DATA_DIR>/perp/<chain>/<pool>/vault-plan.json (served by the site as /api/vault-plan); inside the
//      gap [cutoff − user_lead_secs, cutoff − VAULT_GAP_MARGIN_SECS) it reads the final queue, decides and sends the
//      perp requests (and the stable vault's purchase), then writes the plan with final: true.
// A run still going after VAULT_RUN_DEADLINE_SECS stops itself (log, Telegram, exit 3); failing runs alert after
// VAULT_FAIL_ALERT_SECS in a row (every 6 h at most), through server/notify.mjs like the perp job.
//   node server/solana-vault/keeper.mjs          one run (cron)
//   node server/solana-vault/keeper.mjs plan     computes and prints the plan; sends nothing, writes nothing
//   env: SOLANA_PERP_NET (devnet), CLUSTER_RPC, DATA_DIR, PERP_SYMBOL, VAULT_KEEPER_KEY_FILE (pays every fee),
//        VAULT_DESK_KEY_FILE, FAUCET_KEYPAIR (desk top-ups), VAULT_GAP_MARGIN_SECS (120), VAULT_RUN_DEADLINE_SECS (100),
//        VAULT_FAIL_ALERT_SECS (1800), VAULT_ENTER_BPS (2000), VAULT_EXIT_BPS (500), VAULT_STREAK (3),
//        VAULT_TOPUP_BPS (12500), VAULT_MIN_TOKENS (10000 raw units), VAULT_RESERVE_BPS (100: the stable vault's USDC),
//        VAULT_IN_BPS (100: a position under 1 % of the NAV — the treasury's fee shares — does not count as "in")
import fs from "node:fs";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";
import { CHAIN_KEY, NET, State, chainNow, conn, currentDay, dataDir, fillingDay, ix, keypairFrom, normPos, posPda, program, readDay, readDays, readPool, selectedPools, send } from "../solana-perp/chain.mjs";
import { guardProcess, firstLine, withRetry } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { KIND_NAMES, STABLE, STOCK, VAULTS_ON, authAddr, balanceOf, readVault, readVdays, vaultIxs } from "./vchain.mjs";
import { openDesk, restock, withinBound, deskPays } from "./desk.mjs";
import * as K from "./strategy.mjs";

const env = (k, d) => process.env[k] ?? d;
export const CFG = Object.freeze({
  enterBps: BigInt(env("VAULT_ENTER_BPS", 2000)), exitBps: BigInt(env("VAULT_EXIT_BPS", 500)), streakCloses: Number(env("VAULT_STREAK", 3)),
  topUpBps: BigInt(env("VAULT_TOPUP_BPS", 12_500)), minTokens: BigInt(env("VAULT_MIN_TOKENS", 10_000)), reserveBps: BigInt(env("VAULT_RESERVE_BPS", 100)),
  inBps: BigInt(env("VAULT_IN_BPS", 100)),
});
const GAP_MARGIN = Number(env("VAULT_GAP_MARGIN_SECS", 120));
const RUN_DEADLINE_SECS = Number(env("VAULT_RUN_DEADLINE_SECS", 100));
const FAIL_ALERT_SECS = Number(env("VAULT_FAIL_ALERT_SECS", 1800));
const log = (pool, ...a) => console.log(new Date().toISOString(), `[vault ${CHAIN_KEY}${pool ? " " + pool.symbol : ""}]`, ...a);
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const title = (pool) => `Vaults ${CHAIN_KEY} ${pool.symbol}`;
const fmtTok = (raw) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 6 });
const fmtUsd = (raw) => "$" + (Number(raw) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const range = (a, b) => { const out = []; for (let d = a; d <= b; d++) out.push(d); return out; };

// ---------------------------------------------------------------- state
const positionOf = async (pool, owner, tier) => {
  const a = await withRetry(() => program.account.position.fetchNullable(posPda(pool.address, owner, tier), "confirmed"), 4, "position");
  return a ? normPos(a) : null;
};

/** Everything a step decides from, read fresh. One vault entry per kind (null if that vault does not exist). */
export async function snapshot(pool) {
  const [now, st] = await Promise.all([chainNow(), readPool(pool)]);
  const vaults = await Promise.all([STABLE, STOCK].map(async (kind) => {
    const v = await readVault(pool, kind);
    if (!v) return null;
    const auth = authAddr(v.address);
    const [pos, usdc, stock, vdays] = await Promise.all([positionOf(pool, auth, v.tier), balanceOf(v.usdcAccount), balanceOf(v.stockAccount), readVdays(v.address, v.openDays)]);
    return { kind, v, auth, pos, usdc, stock, vdays: Object.fromEntries(v.openDays.map((d, i) => [d, vdays[i]])) };
  }));
  return { now, st, vaults };
}

/** The settled day that filled `d`, cached per run. */
const filler = (pool, cache) => (d) => fillingDay(pool, d, cache);

/** Shares of filled entries not booked yet, and tokens of filled exits not withdrawn yet (both normally 0: step 1). */
async function pendingFills(pool, st, pos, tierIdx, fill) {
  let shares = 0n, tokens = 0n;
  if (!pos) return { shares, tokens };
  const t = st.tiers[tierIdx];
  for (const e of pos.entries) {
    if (e.day > st.lastSettled) continue;
    const s = await fill(e.day); if (!s) continue;
    const bt = s.batches[tierIdx][e.exempt ? 1 : 0];
    if (bt.depIn > 0n && bt.gen === t.gen) shares += (e.dep * bt.sharesOut) / bt.depIn;
  }
  for (const x of pos.exits) {
    if (x.day > st.lastSettled) continue;
    const s = await fill(x.day); if (!s) continue;
    const bt = s.batches[tierIdx][x.exempt ? 1 : 0];
    if (x.redGen === bt.gen && bt.redIn > 0n) tokens += (x.red * bt.tokensOut) / bt.redIn;
  }
  return { shares, tokens };
}
/** The pool's fee shares waiting for the treasury, when the treasury is this (stable) vault and they are current. */
const feeSharesOf = (st, V) => (V.v.tier === st.hedgeTier && st.treasury === V.auth.toBase58() && st.feeGen === st.tiers[st.hedgeTier].gen ? st.feeShares : 0n);

// ---------------------------------------------------------------- step 1: housekeeping
async function housekeep(pool, S, V, keeper, fill) {
  const { st } = S, { v, pos } = V, did = [];
  const vix = await vaultIxs(pool, v);
  if (!pos) {
    const sig = await send([await ix.credit(pool, V.auth, v.tier, keeper.publicKey)], [keeper]);
    did.push(`opened its perp position (${sig})`);
    return did;
  }
  // filled entries are booked
  const entryDays = new Set();
  for (const e of pos.entries) if (e.day <= st.lastSettled) { const s = await fill(e.day); if (s) entryDays.add(s.day); }
  if (entryDays.size) did.push(`booked its filled entries (${await send([await ix.credit(pool, V.auth, v.tier, keeper.publicKey, [...entryDays])], [keeper])})`);
  // exits someone claimed outside the vault: sweep the tokens back, then account for them
  const stray = v.pexits.filter((r) => !pos.exits.some((x) => x.day === r.day));
  if (stray.length) {
    for (const [mint, tp] of [[v.stockMint, vix.stockTp], [v.usdcMint, vix.usdcTp]]) {
      const accs = await withRetry(() => conn.getTokenAccountsByOwner(V.auth, { mint: new PublicKey(mint) }, "confirmed"), 4, "authority accounts");
      for (const a of accs.value) {
        if (a.pubkey.toBase58() === v.stockAccount || a.pubkey.toBase58() === v.usdcAccount) continue;
        if ((await balanceOf(a.pubkey)) === 0n) continue;
        did.push(`swept ${a.pubkey.toBase58()} back into the vault (${await send([await vix.sweep(mint, a.pubkey)], [keeper])})`);
      }
    }
    for (const r of stray) {
      const s = await fill(r.day);
      if (!s) { did.push(`exit of day ${r.day} left the position but its day is not settled?`); continue; }
      did.push(`resolved its exit of day ${r.day} claimed outside the vault (${await send([await vix.resolveExit(r.day, s.day)], [keeper])})`);
    }
    notify(`${title(pool)}: a ${KIND_NAMES[V.kind]} vault exit was claimed outside the vault`, `days ${stray.map((r) => r.day).join(", ")}: the keeper swept the tokens back and resolved it. Someone called the perp's claim for the vault's position directly; nothing is lost, but look at who.`, `vault-stray-${pool.label}-${V.kind}-${stray[0].day}`, 360);
  }
  // filled exits are withdrawn into the vault (its filled entries were booked just above)
  const book = [];
  for (const x of pos.exits) {
    if (x.day > st.lastSettled || !v.pexits.some((r) => r.day === x.day)) continue;
    const s = await fill(x.day); if (!s) continue;
    did.push(`withdrew its perp exit of day ${x.day} (${await send([await vix.perpClaim(x.day, s.day, book)], [keeper])})`);
  }
  return did;
}

// ---------------------------------------------------------------- step 2: close
/** Tokens of the vault's booked position (current generation) incl. the fee shares it is owed, rounded down. */
const posTokensOf = (st, V) => {
  const t = st.tiers[V.v.tier];
  const sh = (V.pos && V.pos.gen === t.gen ? V.pos.shares : 0n) + feeSharesOf(st, V);
  return K.sharesToTokens(sh, t);
};

async function sendTrade(pool, V, desk, keeper, q, extra = [], { before = [] } = {}) {
  const st = await readPool(pool);
  if (!withinBound(q, V.v, st.lastValue)) throw new Error(`desk quote out of the program's bound: ${JSON.stringify(q, (k, x) => (typeof x === "bigint" ? x.toString() : x))}`);
  const r = await restock(desk, keeper.publicKey, deskPays(q));
  if (r.ixs.length) log(pool, `desk restocked (${await send(r.ixs, [keeper, ...r.signers])})`);
  const vix = await vaultIxs(pool, V.v);
  const t = await vix.trade(keeper.publicKey, desk.publicKey, q.buy, q.buy ? q.usdc : q.stock, q.buy ? q.stock : q.usdc, desk.usdc, desk.stock);
  return send([...before, t, ...extra], [keeper, desk.kp]);
}

async function closeVault(pool, S, V, keeper, desk) {
  const { st } = S, { v, pos } = V;
  if (!pos || !st.lastSettled) return null;
  const due = v.openDays.filter((d) => d <= st.lastSettled);
  if (!due.length) return null;
  const sDay = await readDay(pool, st.lastSettled);
  if (sDay?.state !== State.Settled) return `${due.length} day(s) wait for the next settled close (day ${st.lastSettled} was skipped)`;
  if (pos.entries.length || pos.exits.length || v.pexits.length) return `close waits: the position still has ${pos.entries.length} entries / ${pos.exits.length} exits to book or claim`;
  const vds = due.map((d) => V.vdays[d]);
  if (vds.some((x) => !x)) throw new Error(`open vault day account missing among ${due.join(",")}`);
  const sum = (f) => vds.reduce((a, x) => a + x[f], 0n);
  const s = { usdcBalance: V.usdc, stockBalance: V.stock, pendingUsdc: v.pendingUsdc, pendingStock: v.pendingStock, owedUsdc: v.owedUsdc, posTokens: posTokensOf(st, V),
    totalShares: v.totalShares, redShares: sum("redShares"), depUsdc: sum("depUsdc"), depStock: sum("depStock"), value: st.lastValue };
  const nav = K.navAtClose({ ...s, m: v });
  if (nav < 0n || (v.totalShares > 0n && nav === 0n)) {
    notify(`${title(pool)}: the ${KIND_NAMES[V.kind]} vault is INSOLVENT at day ${st.lastSettled}`, `NAV ${nav} (USDC raw): close_day refuses; members' requests wait. The admin's way out is a USDC top-up into ${v.usdcAccount}.`, `vault-insolvent-${pool.label}-${V.kind}`, 360);
    return `insolvent (NAV ${nav}): close refused, alert sent`;
  }
  const vix = await vaultIxs(pool, v), close = await vix.closeDay(st.lastSettled, due);
  const q = K.closeTrade(V.kind, s, v, CFG.minTokens);
  const what = `priced day(s) ${due.join(",")} at day ${st.lastSettled}'s close (NAV ${fmtUsd(nav)}, ${fmtUsd(s.depUsdc)} + ${fmtTok(s.depStock)} in, ${s.redShares} shares out)`;
  if (!q) return `${what} (${await send([close], [keeper])})`;
  const tr = `${q.buy ? "bought" : "sold"} ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)}`;
  try { return `${what} and ${tr} in the same transaction (${await sendTrade(pool, V, desk, keeper, q, [], { before: [close] })})`; }
  catch (e) {
    // the trade, not the close, failed: price the members now; the pay step sells what they are owed
    if (!/Instruction [1-9]|desk|restock|faucet/i.test(String(e?.message ?? e))) throw e;
    notify(`${title(pool)}: the ${KIND_NAMES[V.kind]} vault closed without its trade`, `${what}; the trade (${tr}) failed: ${noUrl(e)}. The members are priced; a stock vault's deposits of that close stay as they came in (not half/half).`, `vault-closetrade-${pool.label}-${V.kind}`, 360);
    return `${what} alone (${await send([close], [keeper])}); its trade failed: ${noUrl(e)}`;
  }
}

// ---------------------------------------------------------------- step 3: pay
async function payVault(pool, S, V, keeper, desk) {
  const { st } = S, { v } = V;
  if (!st.lastValue) return null;
  const loose = V.stock - v.pendingStock;
  const q = V.kind === STABLE ? K.sellQuote(loose, st.lastValue, v, 1n) : K.shortfallSale({ usdcBalance: V.usdc, pendingUsdc: v.pendingUsdc, owedUsdc: v.owedUsdc, looseStock: loose, value: st.lastValue, m: v });
  if (!q) {
    const short = v.pendingUsdc + v.owedUsdc - V.usdc;
    return short > 0n ? `members are owed ${fmtUsd(short)} more than its USDC and it has no loose stock: the next gap frees it` : null;
  }
  return `sold ${fmtTok(q.stock)} loose stock for ${fmtUsd(q.usdc)}${V.kind === STABLE ? " (the stable vault holds no loose stock)" : " to pay members"} (${await sendTrade(pool, V, desk, keeper, q)})`;
}

// ---------------------------------------------------------------- step 4: streaks
const streakFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "vault-streaks.json");
export function loadStreaks(pool, dataRoot) {
  try { const s = JSON.parse(fs.readFileSync(streakFile(pool, dataRoot), "utf8")); if (s.pool === pool.address) return s; } catch {}
  return { pool: pool.address, day: 0, long: 0, short: 0 };
}

async function holdingsOf(pool, st, V, day, fill) {
  if (!V) return null;
  const pf = await pendingFills(pool, st, V.pos, V.v.tier, fill);
  return { ...K.vaultHoldings({ tier: st.tiers[V.v.tier], pos: V.pos, filledShares: pf.shares, feeShares: feeSharesOf(st, V), lastSettled: st.lastSettled, day }), unclaimed: pf.tokens };
}

async function updateStreakFile(pool, S, dataRoot, fill) {
  const { st } = S, prev = loadStreaks(pool, dataRoot);
  if (st.lastSettled <= prev.day) return prev;
  const from = Math.max(prev.day + 1, st.lastSettled - 70);
  const days = await readDays(pool, range(from, st.lastSettled));
  const settledDays = days.filter((d) => d?.state === State.Settled).map((d) => d.day);
  const hs = await Promise.all(S.vaults.map((V) => holdingsOf(pool, st, V, 0, fill)));
  const { long, short } = K.othersSettled(st, S.vaults.map((V, i) => V && { tier: V.v.tier, now: hs[i].now }).filter(Boolean));
  const next = { pool: pool.address, ...K.updateStreaks(prev, { lastSettled: st.lastSettled, settledDays, L: long, S: short }, CFG), r: K.ratio(long, short), at: S.now };
  writeAtomic(streakFile(pool, dataRoot), JSON.stringify(next));
  log(pool, `streaks after day ${st.lastSettled}: longs ahead ${next.long}, shorts ahead ${next.short} (r ${(next.r * 100).toFixed(1)}%)`);
  return next;
}

// ---------------------------------------------------------------- step 4b: what each close earned the vaults
// The chain keeps no per-close record of a vault's funding and fees (a settlement moves whole tiers), so the keeper
// writes down the pool as it stands before each close (every run overwrites it: tiers do not change between closes)
// and, once that close has settled, replays it (strategy.settleBreakdown, a port of the program's arithmetic) and
// keeps the vaults' parts. A close the keeper did not see the pool before (it was down for a whole day) is listed
// without numbers. Not decision state: nothing the keeper decides reads it.
const historyFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "vault-history.json");
const HISTORY_MAX = 400;
const toBig = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : v]));
const strs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
export function loadHistory(pool, dataRoot) {
  try { const h = JSON.parse(fs.readFileSync(historyFile(pool, dataRoot), "utf8")); if (h.pool === pool.address && Array.isArray(h.closes)) return h; } catch {}
  return { pool: pool.address, closes: [], record: null };
}
async function updateHistory(pool, S, dataRoot, fill) {
  const { st } = S, h = loadHistory(pool, dataRoot), rec = h.record;
  if (rec && st.lastSettled > rec.lastSettled) {
    const days = (await readDays(pool, range(rec.lastSettled + 1, st.lastSettled))).filter((d) => d?.state === State.Settled);
    for (const d of days) {
      const row = { day: d.day, value: d.value.toString(), prevValue: null, vaults: { stable: null, stock: null } };
      if (days.length === 1) {
        const tiers = rec.tiers.map(toBig);
        const b = K.settleBreakdown({ tiers, prev: BigInt(rec.lastValue), value: d.value, fundingBps: rec.fundingBps, feeBps: rec.feeBps, day: d });
        row.prevValue = rec.lastValue;
        for (const rv of rec.vaults.map(toBig)) {
          const t = tiers[rv.tier], share = K.vaultCloseShare({ breakdown: b, tier: rv.tier, tierShares: t.shares, vaultShares: rv.shares, treasury: rv.treasury, value: d.value, m: rv });
          row.vaults[KIND_NAMES[rv.kind]] = strs({ inPool: K.sharesToTokens(rv.shares, t), ...share });
        }
      } else row.note = "the keeper did not see the pool before this close";
      h.closes.push(row);
      log(pool, `history: day ${d.day} ${["stable", "stock"].map((n) => row.vaults[n] && `${n} funding ${fmtTok(row.vaults[n].fundingTokens)} fees ${fmtTok(row.vaults[n].feeTokens)} price ${fmtTok(row.vaults[n].priceTokens)}`).filter(Boolean).join(", ") || row.note || "no vault in the pool"}`);
    }
    if (h.closes.length > HISTORY_MAX) h.closes.splice(0, h.closes.length - HISTORY_MAX);
  }
  // the pool as it stands now is the "before" of the next close
  const vaults = [];
  for (const V of S.vaults) {
    if (!V) continue;
    const hv = await holdingsOf(pool, st, V, 0, fill);
    vaults.push(strs({ kind: V.kind, tier: V.v.tier, shares: hv.heldShares + hv.queuedOutShares, treasury: V.v.tier === st.hedgeTier && st.treasury === V.auth.toBase58(),
      usdcDecimals: V.v.usdcDecimals, stockDecimals: V.v.stockDecimals, valueScale: V.v.valueScale }));
  }
  h.record = { lastSettled: st.lastSettled, lastValue: st.lastValue.toString(), fundingBps: st.fundingBps, feeBps: st.feeBps, tiers: st.tiers.map((t) => strs({ c: t.c, isLong: t.isLong, gen: t.gen, held: t.held, shares: t.shares })), vaults };
  writeAtomic(historyFile(pool, dataRoot), JSON.stringify(h));
}

// ---------------------------------------------------------------- step 5: plan and the gap
/** The plan for the current day: the queue, others, streaks and both vaults' decisions (pure given the reads). */
async function planFor(pool, S, streak, fill) {
  const { st, now } = S;
  const cur = await currentDay(pool, st, now);
  if (!cur) return null;
  const qdays = await readDays(pool, range(st.lastSettled + 1, cur.day));
  const queue = K.queueOf(st, qdays.filter((d) => d && (d.state === State.Scheduled || d.state === State.Proposed)));
  const hs = await Promise.all(S.vaults.map((V) => holdingsOf(pool, st, V, cur.day, fill)));
  const others = K.othersAfterQueue(st, queue, S.vaults.map((V, i) => V && { tier: V.v.tier, after: hs[i].after }).filter(Boolean));
  const L = others.long, Sx = others.short, value = st.lastValue;
  const fin = S.vaults.map((V, i) => {
    if (!V) return null;
    const { v } = V, h = hs[i];
    const usdcOwn = V.usdc - v.pendingUsdc - v.owedUsdc, loose = V.stock - v.pendingStock;
    const inPool = h.now + h.queuedIn + h.unclaimed;                       // every token of its own in the perp
    const nav = usdcOwn + K.usdOf(loose + inPool, value, v);
    const due = v.openDays.filter((d) => d <= cur.day).map((d) => V.vdays[d]).filter(Boolean);
    const red = due.reduce((a, x) => a + x.redShares, 0n), depUsdc = due.reduce((a, x) => a + x.depUsdc, 0n), depStock = due.reduce((a, x) => a + x.depStock, 0n);
    const cap = V.kind === STABLE ? K.stableCap({ navUsd: nav, redShares: red, totalShares: v.totalShares, value, m: v, reserveBps: CFG.reserveBps })
      : K.stockCap({ usdcOwn, stockOwn: loose + inPool, redShares: red, totalShares: v.totalShares, value, m: v });
    // the leavers' share of its position (in shares, booked + this day's exits already sent), freed in this gap
    const floor = K.withdrawFloor({ kind: V.kind, usdcOwn, navUsd: nav, redShares: red, totalShares: v.totalShares, heldShares: h.heldShares + h.reqOutShares, reserveBps: CFG.reserveBps });
    const t = st.tiers[v.tier];
    return { usdcOwn, loose, inPool, nav, red, depUsdc, depStock, cap, floor, free: K.sharesToTokens(floor, t), inMin: K.inMinOf(nav, value, v, CFG), blocked: v.openDays.some((d) => d < cur.day) ? `day ${v.openDays.filter((d) => d < cur.day).join(",")} of the vault is not priced yet` : null };
  });
  const base = (k) => hs[k]?.base ?? 0n;
  const isIn = (k, t) => !!fin[k] && t >= fin[k].inMin;
  const dec = [null, null];
  for (const k of K.decideOrder(isIn(STABLE, base(STABLE)) ? 1n : 0n, isIn(STOCK, base(STOCK)) ? 1n : 0n, 1n)) {
    const V = S.vaults[k]; if (!V) continue;
    const o = 1 - k, oV = S.vaults[o];
    const otherOut = !oV || !isIn(o, dec[o] ? dec[o].target : base(o));
    dec[k] = K.decide({ kind: k, L, S: Sx, streak, base: base(k), cap: fin[k].cap, otherOut, c: st.tiers[V.v.tier].c, leaving: fin[k].red > 0n, free: fin[k].free, inMin: fin[k].inMin, cfg: CFG });
  }
  return { cur, st, queue, hs, others, fin, dec, L, S: Sx };
}

function planJson(pool, P, S, streak, final, done) {
  const { cur, st, others, fin, dec, hs } = P, value = st.lastValue;
  const after = (k) => (dec[k] ? (dec[k].action === "stay-out" || dec[k].action === "wait" ? hs[k].base : dec[k].target) : 0n);
  const c = (k) => BigInt(st.tiers[S.vaults[k]?.v.tier ?? 0].c);
  const fc = K.forecast({ long: P.L + (S.vaults[STOCK] ? c(STOCK) * after(STOCK) : 0n), short: P.S + (S.vaults[STABLE] ? c(STABLE) * after(STABLE) : 0n), fundingBps: st.fundingBps });
  const vaultView = (k) => {
    const V = S.vaults[k]; if (!V) return null;
    const f = fin[k], d = dec[k], ts = V.v.totalShares;
    const keep = (x) => (ts > 0n ? (x * (ts - f.red)) / ts : 0n);
    let amount = d.amount;
    if (final && done?.[k]) amount = done[k];
    // its NAV and holdings after this close (members leaving paid, deposits priced; the stock vault's deposits half/half)
    const depUsd = f.depUsdc + K.usdOf(f.depStock, value, V.v);
    const navAfter = keep(f.nav) + depUsd;
    const stockAfter = k === STABLE ? 0n : keep(f.loose + f.inPool) + K.tokensOfUsd(depUsd / 2n, value, V.v);
    const inPoolAfter = after(k), loose = stockAfter > inPoolAfter ? stockAfter - inPoolAfter : 0n;
    return { vault: V.v.address, kind: k, inPool: hs[k].base.toString(), action: d.action, amount: amount.toString(), reason: f.blocked && (d.action !== "stay-out" && d.action !== "wait" && d.action !== "hold") ? `${d.reason} — but ${f.blocked}: it cannot act this close` : d.reason,
      navUsd: f.nav.toString(), exposure: K.exposureOf({ kind: k, loose, inPool: inPoolAfter, matched: k === STABLE ? fc.matchedShort : fc.matchedLong, value, m: V.v, nav: navAfter }) };
  };
  return {
    at: S.now, pool: pool.address, day: cur.day, userCutoff: cur.cutoff - st.userLeadSecs, cutoff: cur.cutoff, final, value: value.toString(),
    tiers: others.tiers.map((t) => ({ i: t.i, c: t.c, isLong: t.isLong, tokens: t.tokens.toString(), queueIn: t.queueIn.toString(), queueOut: t.queueOut.toString() })),
    others: { long: others.long.toString(), short: others.short.toString() },
    streak: { long: streak.long, short: streak.short },
    vaults: { stable: vaultView(STABLE), stock: vaultView(STOCK) },
    forecast: fc,
  };
}

/** Tokens each vault has requested to move at the plan's day (its entry, or its exit at the share value). */
const movedOf = (P, S) => [STABLE, STOCK].map((k) => (P.hs[k] ? (P.hs[k].reqIn > 0n ? P.hs[k].reqIn : K.sharesToTokens(P.hs[k].reqOutShares, P.st.tiers[S.vaults[k].v.tier])) : 0n));

/** Sends what the decision needs at this close, after what was already sent for it. Returns the lines to log. */
async function act(pool, S, P, keeper, desk) {
  const { st, cur } = P, did = [];
  for (const k of [STABLE, STOCK]) {
    const V = S.vaults[k], d = P.dec[k];
    if (!V || !d) continue;
    const h = P.hs[k], tier = st.tiers[V.v.tier];
    const target = d.action === "stay-out" || d.action === "wait" ? h.base : d.target;
    const o = K.gapOrders({ target, base: h.base, reqIn: h.reqIn, reqOutShares: h.reqOutShares, availShares: h.heldShares, tier, minOutShares: P.fin[k].floor, minTokens: CFG.minTokens });
    const any = o.enter || o.cancel || o.exitShares;
    if (any && P.fin[k].blocked) { did.push(`${KIND_NAMES[k]}: cannot act: ${P.fin[k].blocked}`); continue; }
    if (any && !V.pos) { did.push(`${KIND_NAMES[k]}: no perp position yet`); continue; }
    const vix = await vaultIxs(pool, V.v), book = [];   // its filled entries were booked by step 1
    if (o.cancel) did.push(`${KIND_NAMES[k]}: took back ${fmtTok(o.cancel)} of its entry (${await send([await vix.perpCancel(keeper.publicKey, cur.day, o.cancel)], [keeper])})`);
    if (o.enter) {
      const enter = await vix.perpEnter(keeper.publicKey, cur.day, o.enter, book);
      const loose = V.stock - V.v.pendingStock, buy = o.enter > loose ? o.enter - loose : 0n;
      if (k === STABLE && buy > 0n) {
        const q = K.buyQuote(buy, st.lastValue, V.v, 1n);
        if (!q) throw new Error(`cannot quote a purchase of ${buy}`);
        did.push(`stable: bought ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)} and asked to enter the hedge with ${fmtTok(o.enter)} at day ${cur.day}'s close, in one transaction (${await sendTrade(pool, V, desk, keeper, q, [enter])})`);
      } else {
        if (o.enter > loose) throw new Error(`${KIND_NAMES[k]}: wants to enter ${o.enter} with ${loose} loose stock`);
        did.push(`${KIND_NAMES[k]}: asked to enter ${fmtTok(o.enter)} at day ${cur.day}'s close (${await send([enter], [keeper])})`);
      }
    }
    if (o.exitShares) did.push(`${KIND_NAMES[k]}: asked to exit ${o.exitShares} shares (≈ ${fmtTok(K.sharesToTokens(o.exitShares, tier))}) at day ${cur.day}'s close (${await send([await vix.perpExit(keeper.publicKey, cur.day, o.exitShares, book)], [keeper])})`);
  }
  return did;
}

// ---------------------------------------------------------------- one pool
async function runPool(pool, keeper, dataRoot, { dry = false } = {}) {
  const fill = filler(pool, new Map());
  let S = await snapshot(pool);
  if (!S.vaults.some(Boolean)) return log(pool, "no vaults on this pool yet");
  for (const V of S.vaults) if (V && !dry && keeper.publicKey.toBase58() !== V.v.keeper && keeper.publicKey.toBase58() !== V.v.admin) throw new Error(`the keeper key ${keeper.publicKey.toBase58()} is neither the ${KIND_NAMES[V.kind]} vault's keeper ${V.v.keeper} nor its admin`);
  const desk = dry ? null : await openDesk({ usdcMint: S.vaults.find(Boolean).v.usdcMint, stockMint: S.vaults.find(Boolean).v.stockMint });
  if (desk) for (const V of S.vaults) if (V && V.v.desk !== desk.publicKey.toBase58()) throw new Error(`the desk key ${desk.publicKey.toBase58()} is not the ${KIND_NAMES[V.kind]} vault's desk ${V.v.desk}`);
  if (!dry) {
    // 1 – 3, each on fresh state; one vault failing does not stop the other
    for (const step of [housekeep, closeVault, payVault]) {
      let changed = false;
      for (const V of S.vaults) {
        if (!V) continue;
        try {
          const r = step === housekeep ? await housekeep(pool, S, V, keeper, fill) : await step(pool, S, V, keeper, desk);
          const lines = Array.isArray(r) ? r : r ? [r] : [];
          for (const l of lines) log(pool, `${KIND_NAMES[V.kind]}: ${l}`);
          if (lines.length) changed = true;
        } catch (e) { log(pool, `${KIND_NAMES[V.kind]}: ${step.name} FAILED: ${noUrl(e)}`); S.failed = (S.failed ?? []).concat(`${KIND_NAMES[V.kind]} ${step.name}: ${noUrl(e)}`); }
      }
      if (changed) { const f = S.failed; S = await snapshot(pool); S.failed = f; }
    }
  }
  const streak = dry ? loadStreaks(pool, dataRoot) : await updateStreakFile(pool, S, dataRoot, fill);
  if (!dry) { try { await updateHistory(pool, S, dataRoot, fill); } catch (e) { log(pool, `history not updated: ${noUrl(e)}`); } }   // display only
  let P = await planFor(pool, S, streak, fill);
  if (!P) { log(pool, "no trading day open: no plan"); return S.failed; }
  const userCutoff = P.cur.cutoff - P.st.userLeadSecs;
  const inGap = P.st.userLeadSecs > 0 && S.now >= userCutoff && S.now < P.cur.cutoff - GAP_MARGIN;
  let final = false, done = null;
  if (inGap && !dry) {
    try {
      const did = await act(pool, S, P, keeper, desk);
      for (const l of did) log(pool, l);
      final = !did.some((l) => /cannot act|no perp position/.test(l));
      if (!final) notify(`${title(pool)}: a vault could not act at day ${P.cur.day}`, did.join("\n"), `vault-blocked-${pool.label}-${P.cur.day}`, 360);
      if (did.length) {
        // the plan as it now stands on-chain: the queue with this run's requests in it (the decisions do not change)
        const f = S.failed; S = await snapshot(pool); S.failed = f;
        const P2 = await planFor(pool, S, streak, filler(pool, new Map()));
        if (P2 && P2.cur.day === P.cur.day) P = P2;
      }
      done = movedOf(P, S);
    } catch (e) {
      log(pool, `gap action FAILED: ${noUrl(e)}`);
      S.failed = (S.failed ?? []).concat(`gap: ${noUrl(e)}`);
      if (S.now >= P.cur.cutoff - GAP_MARGIN - 300) notify(`${title(pool)}: the vaults' action for day ${P.cur.day} keeps failing`, `${noUrl(e)}\n${Math.round((P.cur.cutoff - GAP_MARGIN - S.now) / 60)} min left in the gap`, `vault-gapfail-${pool.label}-${P.cur.day}`, 60);
    }
  } else if (P.st.userLeadSecs > 0 && S.now >= userCutoff) {
    // past the gap's margin, before the cutoff: nothing more is sent for this day, so the plan is final as it stands —
    // the amounts are what the vaults requested; a decision left unsent says so
    final = true;
    done = movedOf(P, S);
    for (const k of [STABLE, STOCK]) {
      const d = P.dec[k]; if (!d || d.action === "stay-out" || d.action === "wait" || d.action === "hold") continue;
      if (done[k] === 0n) d.reason += " — not sent before the cutoff (see the keeper's log)";
    }
  }
  const plan = planJson(pool, P, S, streak, final, done);
  const line = ["stable", "stock"].map((n) => plan.vaults[n] && `${n} ${plan.vaults[n].action} ${fmtTok(plan.vaults[n].amount)}`).filter(Boolean).join(", ");
  log(pool, `day ${plan.day}${inGap ? " (gap)" : ""}${final ? " final" : ""}: others L ${fmtTok(plan.others.long)} S ${fmtTok(plan.others.short)} (r ${(K.ratio(P.L, P.S) * 100).toFixed(1)}%), streak ${streak.long}/${streak.short}; ${line}`);
  if (dry) console.log(JSON.stringify(plan, null, 1));
  else writeAtomic(path.join(dataDir(pool, dataRoot), "vault-plan.json"), JSON.stringify(plan));
  return S.failed;
}

// ---------------------------------------------------------------- alerts, deadline, main
function failStreak(pool, dataRoot, err) {
  const f = path.join(dataDir(pool, dataRoot), "failing-vault.json");
  if (!err) { try { fs.unlinkSync(f); } catch {} return; }
  let st = null; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const now = Math.floor(Date.now() / 1000);
  if (!st?.since) st = { since: now };
  st.last = String(err).slice(0, 300);
  writeAtomic(f, JSON.stringify(st));
  if (now - st.since >= FAIL_ALERT_SECS) notify(`${title(pool)}: keeper failing for ${Math.round((now - st.since) / 60)} min`, `${st.last}\n(看 log:VPS ~/logs/vault-keeper-${CHAIN_KEY}.log)`, `vault-failing-${pool.label}`, 360);
}

export function armDeadline(secs = RUN_DEADLINE_SECS) {
  if (!(secs > 0)) return null;
  return setTimeout(async () => {
    log(null, `FAILED: still running after its ${secs} s deadline (VAULT_RUN_DEADLINE_SECS) — stopping; the next tick starts over from the chain`);
    try {
      notify(`Vaults ${CHAIN_KEY}: keeper stopped at its ${secs} s deadline`, `A keeper run was still going after ${secs} s and stopped itself (exit 3); cron starts the next one. Usually the RPC is not answering. This alert repeats every 6 h at most.\n(看 log:VPS ~/logs/vault-keeper-${CHAIN_KEY}.log)`, `vault-deadline-${CHAIN_KEY}`, 360);
      await notifyFlush();
    } finally { process.exit(3); }
  }, secs * 1000);
}

async function main() {
  guardProcess((...a) => log(null, ...a));
  const mode = process.argv[2] ?? "run";
  if (mode !== "run" && mode !== "plan") throw new Error("usage: keeper.mjs [run|plan]");
  armDeadline();
  if (!VAULTS_ON) { log(null, `no vaults on ${NET} (solana-perps.json vaultProgramId / usdcMint): nothing to do`); return; }
  const dataRoot = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
  const dry = mode === "plan";
  const keeper = dry ? { publicKey: PublicKey.default } : keypairFrom(process.env.VAULT_KEEPER_KEY_FILE);
  let failed = 0;
  for (const pool of selectedPools()) {
    try {
      const f = await runPool(pool, keeper, dataRoot, { dry });
      if (f?.length) throw new Error(f.join(" | "));
      if (!dry) failStreak(pool, dataRoot, null);
    } catch (e) { failed++; log(pool, `FAILED: ${noUrl(e)}`); if (!dry) try { failStreak(pool, dataRoot, noUrl(e)); } catch {} }
  }
  if (failed) throw new Error(`${failed} pool(s) failed`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => { log(null, `FAILED: ${noUrl(e)}`); await notifyFlush(); process.exit(1); });
}
