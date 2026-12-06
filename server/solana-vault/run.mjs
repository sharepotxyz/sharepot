// SharePot vaults keeper on Solana — the run itself (keeper.mjs is the entry: it checks the settings, arms the deadline
// and imports this). One idempotent tick, from cron every 2 minutes under flock on the Tokyo host, as the
// unprivileged user `vaultkeeper` (the keeper and desk keys live only there, audit 2026-12-02 清單外 D; not as root,
// fix review FR-5: scripts/solana-vault-keeper-cron.sh), for every pool of the network that has vaults (server/
// solana-perps.json `vaultProgramId` + `usdcMint`). Every decision is taken from the chain's state at that moment; on
// disk it keeps its streak counter (vault-streaks.json), its gap record (vault-gap.json, for the missed-gap alert),
// the sends that may still land (vault-inflight.json) and the files the site shows: vault-plan.json,
// vault-history.json and vault-status.json. On Tokyo the root wrapper copies those to the site after the run; with
// VAULT_PUSH_HOST set (a keeper that publishes itself: the e2e) it copies them itself, once at the end of the run
// (push.mjs). Its alerts go to NOTIFY_SPOOL there (never a wait on Telegram: fix review R-2).
//
// Each run, per pool and per vault — each vault and each step on its own time budget (VAULT_STEP_BUDGET_SECS), one
// vault's failure never stops the other (audit 清單外 A, reliability 清單外-4):
//   1. housekeeping — opens the vault's perp position (perp `credit`, the keeper pays the rent), books its filled
//      entries (`credit`), withdraws its filled exits into the vault (`perp_claim`); an exit someone claimed outside the
//      vault is accounted for (`resolve_exit`) once its tokens are back: the Authority's other accounts are listed with
//      their balances in one call, empty ones skipped, the largest swept first, at most VAULT_SWEEP_MAX a run;
//   2. close — prices the vault's open days (`close_day`) as soon as the latest settled close allows. Anyone may send
//      it; nothing the keeper does depends on having sent it itself (audit 清單外 B);
//   3. trades, outside the gap, from the vault's state alone (strategy.mjs): the stable vault's desk buys any loose stock
//      it has (desk_sell, the desk alone; its hedge exits are signed by the desk too); the
//      stock vault keeps its own USDC and its own stock within VAULT_BAND_BPS of its NAV (half/half: priced deposits,
//      leavers paid). The desk quotes the live price (last close × live / last official close; sources.mjs liveOf);
//      without a fresh one there is no trade, and the plan or the log says why;
//   4. streaks — once per settled close; and what each close earned each vault (vault-history.json);
//   5. plan — vault-plan.json (the site's /api/vault-plan). Inside the gap [cutoff − user_lead_secs, cutoff −
//      VAULT_GAP_MARGIN_SECS) the gap's own sends come right after the housekeeping they need (before the history and
//      anything slow): it reads the final queue, decides, sends the perp requests (and the stable vault's purchase, at
//      the live price, in the same transaction as its hedge entry), writes the plan with final: true and publishes it.
// Money is counted on the vault's books (vchain booksOf: min(ledger, balance), gifts ignored), and only its own part
// (net of what it owes and of unpriced deposits) trades or enters, as the program requires (SPEC.md, Deviations
// 9–17). Every desk trade is sized under the program's turnover cap; a trade that did not fit alerts once per perp
// day. The stable vault buys only with hedge_buy; the keeper never cancels an entry (the admin's only).
// Alerts (server/notify.mjs, keys per network): a run failing for VAULT_FAIL_ALERT_SECS (a run stopped at its deadline
// counts), a failure inside the gap (at once), a gap that ends with an intended request not sent (missed close), the
// keeper's SOL below VAULT_KEEPER_MIN_SOL, an empty gap (user lead ≤ margin), insolvency, a failed publish.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ComputeBudgetProgram, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { CHAIN_KEY, NET, State, chainNow, conn, currentDay, dataDir, fillingDay, ix, keypairFrom, normPos, posPda, program, readDay, readDays, readPool, selectedPools, send } from "../solana-perp/chain.mjs";
import { sourcesFor } from "../solana-perp/sources.mjs";
import { firstLine, withRetry } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { KIND_NAMES, STABLE, STOCK, VAULTS_ON, authAddr, balanceOf, booksOf, readVault, readVdays, vaultIxs } from "./vchain.mjs";
import { openDesk, restock, deskPays, watchNoPrice, clearNoPrice } from "./desk.mjs";
import { parseConfig } from "./config.mjs";
import { pushFiles, pushTarget } from "./push.mjs";
import * as K from "./strategy.mjs";

// the checked settings (keeper.mjs passes them in; the defaults when imported by a test)
let CFG = parseConfig({}).cfg;
export const configure = (cfg) => { CFG = cfg; };
/** Sends are made through here (a test swaps it): every keeper transaction carries a compute-unit price, and its
 *  signature is written down before it goes out until it is known to have landed or not (RUN.inflight): a send its
 *  step abandoned at the budget may still land after the run, and the next run must not send it again blindly
 *  (audit fix review R-13). `b.kind` = the vault it is for. */
export const io = { send: (ixs, signers, opts) => send(ixs, signers, opts) };
async function ksend(b, ixs, signers) {
  b?.check();
  RUN.sends++;
  const rec = RUN.inflight;
  let entry = null;
  const opts = rec ? { beforeSend: (sig) => { entry = { sig, at: wallNow(), kind: b?.kind ?? null }; rec.list.push(entry); saveInflight(rec); } } : undefined;
  const drop = () => { if (rec && entry) { rec.list = rec.list.filter((x) => x !== entry); saveInflight(rec); } };
  try { const sig = await io.send(CFG.cuPrice > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CFG.cuPrice }), ...ixs] : ixs, signers, opts); drop(); return sig; }
  catch (e) { if (!/still unconfirmed/.test(String(e?.message ?? e))) drop(); throw e; }   // "unconfirmed": may yet land, keep it
}

const log = (pool, ...a) => console.log(new Date().toISOString(), `[vault ${CHAIN_KEY}${pool ? " " + pool.symbol : ""}]`, ...a);
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const title = (pool) => `Vaults ${CHAIN_KEY} ${pool.symbol}`;
const fmtTok = (raw) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 6 });
const fmtUsd = (raw) => "$" + (Number(raw) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const range = (a, b) => { const out = []; for (let d = a; d <= b; d++) out.push(d); return out; };
const ok = (V) => !!V && !V.error;
const wallNow = () => Math.floor(Date.now() / 1000);
const LOG_HINT = `(log: logs/vault-keeper-${CHAIN_KEY}.log in the operator folder on the keeper host)`;

// ---------------------------------------------------------------- time budgets
const RUN = { startedAt: Date.now(), deadlineSecs: 100, pools: [], dataRoot: null, gapDay: new Map(), step: "starting", inflight: null, sends: 0 };
/** The run's state and its send, for tests. */
export const runState = RUN;
export const __ksendForTest = (b, ixs, signers) => ksend(b, ixs, signers);
/** Runs `fn(b)` for at most `secs` (and never past the run's own deadline, less 5 s): a slow read is abandoned, and
 *  b.check() — called before every send — refuses to start a send once the budget is spent. RUN.step names what the
 *  run is doing (the deadline alert says where it was stuck). */
export async function within(label, secs, fn, kind = null) {
  const runLeft = RUN.startedAt + (RUN.deadlineSecs - 5) * 1000 - Date.now();
  const ms = Math.max(1000, Math.min(secs * 1000, runLeft));
  const until = Date.now() + ms;
  const b = { kind, left: () => until - Date.now(), check() { if (Date.now() >= until) throw new Error(`${label}: over its ${Math.round(ms / 1000)} s budget`); } };
  RUN.step = label;
  let t;
  const work = Promise.resolve().then(() => fn(b));
  work.catch(() => {});   // abandoned at its budget, it may still fail later: that must not end the run
  try { return await Promise.race([work, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}: over its ${Math.round(ms / 1000)} s budget`)), ms); })]); }
  finally { clearTimeout(t); }
}

// ---------------------------------------------------------------- sends that may still land (R-13)
const inflightFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "vault-inflight.json");
function saveInflight(rec) { try { writeAtomic(rec.file, JSON.stringify(rec.list)); } catch {} }
const INFLIGHT_SECS = 150;   // a blockhash lives ~60–90 s; a signature unseen after this long never lands
/** The vaults (kinds; null = any) with a send of an earlier run that may still land: it is looked up on the chain
 *  first — landed or failed is done with, unseen and older than INFLIGHT_SECS is void; anything else keeps that vault
 *  from sending this run. Read failures count as "may still land". */
export async function inflightCheck(pool, dataRoot) {
  const rec = { file: inflightFile(pool, dataRoot), list: [] };
  try { const l = JSON.parse(fs.readFileSync(rec.file, "utf8")); if (Array.isArray(l)) rec.list = l.filter((x) => x && typeof x.sig === "string" && Number.isFinite(x.at)); } catch {}
  const busy = new Set();
  if (rec.list.length) {
    let sts = null;
    try { sts = (await within("in-flight check", 10, () => conn.getSignatureStatuses(rec.list.map((x) => x.sig), { searchTransactionHistory: true }))).value; } catch {}
    const keep = [];
    rec.list.forEach((x, i) => {
      const s = sts?.[i];
      if (s && (s.err || s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
      if (!s && sts && wallNow() - x.at >= INFLIGHT_SECS) return;
      keep.push(x); busy.add(x.kind);
    });
    rec.list = keep; saveInflight(rec);
  }
  RUN.inflight = rec;
  return busy;
}

// ---------------------------------------------------------------- state
const positionOf = async (pool, owner, tier) => {
  const a = await withRetry(() => program.account.position.fetchNullable(posPda(pool.address, owner, tier), "confirmed"), 4, "position");
  return a ? normPos(a) : null;
};

/** Everything a step decides from, read fresh. One entry per kind: null if that vault does not exist, { kind, error }
 *  if it could not be read (the other vault goes on). */
export async function snapshot(pool) {
  const [now, st] = await Promise.all([chainNow(), readPool(pool)]);
  const vaults = await Promise.all([STABLE, STOCK].map(async (kind) => {
    try {
      const v = await readVault(pool, kind);
      if (!v) return null;
      const auth = authAddr(v.address);
      const [pos, usdc, stock, vdays] = await Promise.all([positionOf(pool, auth, v.tier), balanceOf(v.usdcAccount), balanceOf(v.stockAccount), readVdays(v.address, v.openDays)]);
      return { kind, v, auth, pos, usdc, stock, b: booksOf(v, usdc, stock), vdays: Object.fromEntries(v.openDays.map((d, i) => [d, vdays[i]])) };
    } catch (e) { return { kind, error: noUrl(e) }; }
  }));
  return { now, st, vaults, failed: vaults.filter((V) => V?.error).map((V) => `${KIND_NAMES[V.kind]} read: ${V.error}`) };
}

/** The settled day that filled `d`, cached per run. */
const filler = (pool, cache) => (d) => fillingDay(pool, d, cache);

/** Tokens an exit `x` of tier `tierIdx` got at the settled day `s` (the perp's own formula). */
const exitTokens = (x, s, tierIdx) => { const bt = s.batches[tierIdx][x.exempt ? 1 : 0]; return x.redGen === bt.gen && bt.redIn > 0n ? (x.red * bt.tokensOut) / bt.redIn : 0n; };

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
    tokens += exitTokens(x, s, tierIdx);
  }
  return { shares, tokens };
}
/** The pool's fee shares waiting for the treasury, when the treasury is this (stable) vault and they are current. */
const feeSharesOf = (st, V) => (V.v.tier === st.hedgeTier && st.treasury === V.auth.toBase58() && st.feeGen === st.tiers[st.hedgeTier].gen ? st.feeShares : 0n);

// ---------------------------------------------------------------- the desk's live price (one read per run)
/** The value the desk trades at now (strategy.deskValue) for the pool as `st` stands: { value, movePct } or
 *  { value: null, why }. Never throws: no price is an answer ("does not trade, because …"). */
async function priceNow(pool, st, now) {
  try {
    if (!st.lastValue) return { value: null, why: "the pool has no settled close yet" };
    // the day whose close is pool.last_value: the last settled one (a skipped day keeps the value before it)
    let sDay = null;
    for (let d = st.lastSettled; d > 0 && d > st.lastSettled - 15; d--) { const x = await readDay(pool, d); if (x?.state === State.Settled) { sDay = x; break; } }
    if (!sDay || sDay.value !== st.lastValue) return { value: null, why: `cannot tell which session the last close (day ${st.lastSettled}) is` };
    const src = sourcesFor();
    let t;
    const live = await Promise.race([src.liveOf(pool.symbol, src.dateOf(sDay.cutoff), now), new Promise((_, rej) => { t = setTimeout(() => rej(new Error("no answer within 15 s")), 15_000); })]).finally(() => clearTimeout(t));
    return K.deskValue({ lastValue: st.lastValue, live, wallNow: wallNow(), maxAgeSecs: CFG.liveMaxAgeSecs });
  } catch (e) { return { value: null, why: `no live price (${noUrl(e).slice(0, 140)})` }; }
}
const priceCache = (pool) => { const memo = new Map(); return (st, now) => { if (!memo.has(st.lastValue)) memo.set(st.lastValue, priceNow(pool, st, now)); return memo.get(st.lastValue); }; };

// ---------------------------------------------------------------- step 1: housekeeping
/** The other token accounts of `owner` for `mint`, with their balances, in one call (jsonParsed). */
async function authorityAccounts(owner, mint) {
  const r = await withRetry(() => conn.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) }, "confirmed"), 4, "authority accounts");
  return r.value.map((a) => ({ pubkey: a.pubkey.toBase58(), amount: String(a.account?.data?.parsed?.info?.tokenAmount?.amount ?? "0") }));
}

export async function housekeep(pool, S, V, keeper, fill, b) {
  const { st } = S, { v, pos } = V, did = [];
  const vix = await vaultIxs(pool, v);
  if (!pos) {
    did.push(`opened its perp position (${await ksend(b, [await ix.credit(pool, V.auth, v.tier, keeper.publicKey)], [keeper])})`);
    return did;
  }
  // filled entries are booked
  const entryDays = new Set();
  for (const e of pos.entries) if (e.day <= st.lastSettled) { const s = await fill(e.day); if (s) entryDays.add(s.day); }
  if (entryDays.size) did.push(`booked its filled entries (${await ksend(b, [await ix.credit(pool, V.auth, v.tier, keeper.publicKey, [...entryDays])], [keeper])})`);
  // exits someone claimed outside the vault: their tokens must be in the stock account beyond what the vault can
  // explain (a claim straight into it), else they are swept back from the Authority's other accounts first
  const stray = v.pexits.filter((r) => !pos.exits.some((x) => x.day === r.day));
  if (stray.length) {
    const fills = await Promise.all(stray.map((r) => fill(r.day)));
    const need = stray.reduce((a, r, i) => a + (fills[i] ? exitTokens(r, fills[i], v.tier) : 0n), 0n);
    let have = V.stock - K.minB(v.stockLedger, V.stock);
    if (have < need) {
      const accs = K.sweepPlan(await authorityAccounts(V.auth, v.stockMint), v.stockAccount, CFG.sweepMax);
      for (let i = 0; i < accs.length && have < need; i += 4) {
        const batch = accs.slice(i, i + 4);
        const sig = await ksend(b, await Promise.all(batch.map((a) => vix.sweep(v.stockMint, a.pubkey))), [keeper]);
        for (const a of batch) have += BigInt(a.amount);
        did.push(`swept ${batch.map((a) => a.pubkey).join(", ")} back into the vault (${sig})`);
      }
    }
    const due = stray.map((r, i) => [r, fills[i]]).filter(([, s]) => s);
    if (due.length < stray.length) did.push(`exit(s) of day ${stray.filter((r, i) => !fills[i]).map((r) => r.day).join(",")} left the position but their day is not settled?`);
    if (have < need) did.push(`exits of day ${stray.map((r) => r.day).join(",")} claimed outside the vault: ${fmtTok(need - have)} not back yet (swept the ${CFG.sweepMax} largest accounts; more next run)`);
    else if (due.length) {
      const sig = await ksend(b, await Promise.all(due.map(([r, s]) => vix.resolveExit(r.day, s.day))), [keeper]);
      did.push(`resolved its exit(s) of day ${due.map(([r]) => r.day).join(",")} claimed outside the vault (${sig})`);
    }
    notify(`${title(pool)}: a ${KIND_NAMES[V.kind]} vault exit was claimed outside the vault`, `days ${stray.map((r) => r.day).join(", ")}: the keeper sweeps the tokens back and resolves it. Someone called the perp's claim for the vault's position directly; nothing is lost, but look at who.`, `vault-stray-${CHAIN_KEY}-${pool.label}-${V.kind}-${stray[0].day}`, 360);
  }
  // filled exits are withdrawn into the vault (its filled entries were booked just above)
  for (const x of pos.exits) {
    if (x.day > st.lastSettled || !v.pexits.some((r) => r.day === x.day)) continue;
    const s = await fill(x.day); if (!s) continue;
    did.push(`withdrew its perp exit of day ${x.day} (${await ksend(b, [await vix.perpClaim(x.day, s.day, [])], [keeper])})`);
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

/** The trade a vault's state calls for (outside the gap): the stable vault sells its loose stock, the stock vault keeps
 *  half/half within its band. `s` = { usdcOwn, loose, inPool } (raw; usdcOwn net of pending and owed). null = none. */
function wantTrade(V, s, value) {
  if (V.kind === STABLE) return s.loose > 0n ? { buy: false, stock: s.loose } : null;
  return K.stockRebalance({ usdcOwn: s.usdcOwn, looseStock: s.loose, inPool: s.inPool, value, m: V.v, bandBps: CFG.bandBps, minTokens: CFG.minTokens });
}
/** A wanted trade quoted at the desk's live price: { q, pv } or { why } (no price, outside the program's bound). */
async function quote(want, V, st, S, price) {
  const pv = await price(st, S.now);
  if (!pv.value) return { why: pv.why, noPrice: true };
  const q = want.buy ? K.buyForUsdc(want.usdc, pv.value, V.v, CFG.minTokens) : K.sellQuote(want.stock, pv.value, V.v, 1n);
  if (!q) return { why: "dust" };
  const note = K.boundNote(q, V.v, st.lastValue, pv.movePct);
  return note ? { why: note } : { q, pv };
}
/** A quoted trade fitted under the day's turnover cap (`vv` = the vault's cap fields, as they will stand when it is
 *  sent; `short` = USDC it is short of for its members, exempt). A trade that does not fit whole alerts once per
 *  vault and perp day (no retry loop: what fits is traded, the rest waits for the next perp day). */
function fitCap(pool, V, t, vv, st, short, { alert = true, navNow } = {}) {
  const left = K.turnoverRoom(vv, navNow, st.lastSettled), tol = K.unitTolerance(st.lastValue, V.v, V.v.tradeBoundBps);
  const f = K.fitTurnover(t.q, left, K.maxB(short, 0n), t.pv.value, V.v, 1n, tol);
  if (!f.capped) return t;
  const why = `the desk-trade limit (turnover cap: ${Number(vv.turnoverBps) / 100}% of its value now a day + ${fmtUsd(vv.flowLeft ?? 0n)} carried from priced deposits net of withdrawals) leaves ${fmtUsd(left)}`;
  // what to do about it depends on why it is short: members waiting for USDC need a top_up, not a higher limit
  const fix = short > 0n && f.q && f.q.usdc < short ? `Members are owed ${fmtUsd(short)} more than its USDC and its loose stock does not cover it: the admin's top_up of the difference pays them now.`
    : "The program enforces the limit (audit ②); raise it with the vault's configure Turnover (admin) only if this is expected.";
  if (alert) notify(`${title(pool)}: the ${KIND_NAMES[V.kind]} vault's trade does not fit the day's limit`, `It needed to ${t.q.buy ? "buy" : "sell"} ${fmtTok(t.q.stock)} for ${fmtUsd(t.q.usdc)}; ${why}${f.q ? `: it trades ${fmtTok(f.q.stock)} for ${fmtUsd(f.q.usdc)} now and the rest after the next close` : ": it waits for the next close"}. ${fix} ${LOG_HINT}`, `vault-turnover-${CHAIN_KEY}-${pool.label}-${V.kind}-${st.lastSettled}`, 1440);
  return f.q ? { q: f.q, pv: t.pv, capped: why } : { why };
}
const tradeLine = (q, pv) => `${q.buy ? "bought" : "sold"} ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)} at the live price (${pv.movePct >= 0 ? "+" : ""}${pv.movePct}% on the last close)`;

export async function closeVault(pool, S, V, keeper, b, { desk = null, price = null } = {}) {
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
  const nav = K.navAtClose({ usdcBalance: V.b.usdcHeld, stockBalance: V.b.stockHeld, pendingUsdc: v.pendingUsdc, pendingStock: v.pendingStock, owedUsdc: v.owedUsdc, posTokens: posTokensOf(st, V), value: st.lastValue, m: v });
  if (nav < 0n || (v.totalShares > 0n && nav === 0n)) {
    notify(`${title(pool)}: the ${KIND_NAMES[V.kind]} vault is INSOLVENT at day ${st.lastSettled}`, `NAV ${nav} (USDC raw): close_day refuses; members' requests wait. The admin's way out is the vault's top_up instruction (admin key, Tokyo) for at least ${fmtUsd(-nav + 1n)}: USDC sent to ${v.usdcAccount} any other way is ignored by its books.`, `vault-insolvent-${CHAIN_KEY}-${pool.label}-${V.kind}`, 360);
    return `insolvent (NAV ${nav}): close refused, alert sent`;
  }
  const vix = await vaultIxs(pool, v), close = await vix.closeDay(st.lastSettled, due);
  const what = `priced day(s) ${due.join(",")} at day ${st.lastSettled}'s close (NAV ${fmtUsd(nav)}, ${fmtUsd(sum("depUsdc"))} + ${fmtTok(sum("depStock"))} in, ${sum("redShares")} shares out)`;
  // The trade the vault's state will call for once this close is priced (deposits priced, leavers owed) goes into the
  // same transaction when it can be quoted now, so a member can claim the moment the close lands. Nothing depends on
  // it: anyone may send close_day, and then step 3 makes the same trade from the state (audit 清單外 B).
  if (desk && price) {
    let t = null;
    try {
      const { depUsd, owedAdd } = K.closeSums(vds, nav, v.totalShares, st.lastValue, v), owedAfter = v.owedUsdc + owedAdd;
      const after = { usdcOwn: V.b.usdcHeld - owedAfter - (v.pendingUsdc - sum("depUsdc")), loose: K.maxB(V.b.stockHeld - (v.pendingStock - sum("depStock")), 0n), inPool: posTokensOf(st, V) };
      const want = wantTrade(V, after, st.lastValue);
      if (want) t = await quote(want, V, st, S, price);
      // the cap as it stands once this close is priced: its value after the close, and the allowance its net deposits
      // carry (engine.rs close_day, fix review R3-1: flow_left = min(max(flow_left + Σ dep_usd − Σ usdc_out, 0), NAV after))
      const navAfter = K.maxB(nav + depUsd - owedAdd, 0n);
      if (t?.q) t = fitCap(pool, V, t, { ...v, flowLeft: K.flowAfterClose(v.flowLeft, depUsd, owedAdd, navAfter) }, st, -after.usdcOwn, { navNow: navAfter });
    } catch (e) { log(pool, `${KIND_NAMES[V.kind]}: no trade with the close (${noUrl(e)})`); }
    if (t?.q) {
      try { return `${what} and ${tradeLine(t.q, t.pv)} in the same transaction (${await sendTrade(pool, V, desk, keeper, t.q, b, [], [close])})`; }
      catch (e) { log(pool, `${KIND_NAMES[V.kind]}: the close with its trade failed (${noUrl(e)}): sending the close alone; the trade follows from its state`); }
    }
  }
  return `${what} (${await ksend(b, [close], [keeper])})`;
}

// ---------------------------------------------------------------- step 3: trades (outside the gap)
/** A desk trade (the stock vault: trade, keeper + desk; the stable vault's sale: desk_sell, the desk alone, the keeper
 *  only paying the fee — it never buys outside hedge_buy). */
async function sendTrade(pool, V, desk, keeper, q, b, extra = [], before = []) {
  const st = await readPool(pool);
  if (!K.withinBound(q, V.v, st.lastValue)) throw new Error(`desk quote out of the program's bound: ${JSON.stringify(q, (k, x) => (typeof x === "bigint" ? x.toString() : x))}`);
  if (V.kind === STABLE && q.buy) throw new Error("the stable vault buys only with hedge_buy");
  const r = await restock(desk, keeper.publicKey, deskPays(q), { usdc: CFG.deskMinUsdc, stock: CFG.deskMinStock });
  if (r.ixs.length) log(pool, `desk restocked (${await ksend(b, r.ixs, [keeper, ...r.signers])})`);
  const vix = await vaultIxs(pool, V.v);
  const t = V.kind === STABLE ? await vix.deskSell(desk.publicKey, q.stock, q.usdc, desk.usdc, desk.stock)
    : await vix.trade(keeper.publicKey, desk.publicKey, q.buy, q.buy ? q.usdc : q.stock, q.buy ? q.stock : q.usdc, desk.usdc, desk.stock);
  return ksend(b, [...before, t, ...extra], [keeper, desk.kp]);
}

/** The vault's value now as the program's turnover cap counts it (engine.rs nav_now): its books + its perp position
 *  (booked tokens incl. the treasury's waiting fee shares, entries not filled yet) at the last close − owed − pending;
 *  exits in flight left out. */
function navNowOf(st, V) {
  const filled = st.lastSettled - (st.skipRun ?? 0), v = V.v, lv = st.lastValue;
  const unfilled = (V.pos?.entries ?? []).filter((e) => e.day > filled).reduce((a, e) => a + e.dep, 0n);
  const assets = V.b.usdcHeld + K.usdOf(V.b.stockHeld + posTokensOf(st, V) + unfilled, lv, v);
  return K.maxB(assets - v.owedUsdc - v.pendingUsdc - K.usdOf(v.pendingStock, lv, v, true), 0n);
}

/** Its own stock in the perp (held, queued in, filled but unclaimed) and its holdings view. */
async function holdingsOf(pool, st, V, day, fill) {
  if (!ok(V)) return null;
  const pf = await pendingFills(pool, st, V.pos, V.v.tier, fill);
  return { ...K.vaultHoldings({ tier: st.tiers[V.v.tier], pos: V.pos, filledShares: pf.shares, feeShares: feeSharesOf(st, V), lastSettled: st.lastSettled, day }), unclaimed: pf.tokens };
}

export async function tradeVault(pool, S, V, keeper, desk, fill, price, b) {
  const { st } = S, { v } = V;
  if (!st.lastValue) return null;
  const loose = V.b.stockOwn, usdcOwn = V.b.usdcOwn;
  const h = V.kind === STOCK ? await holdingsOf(pool, st, V, 0, fill) : null;
  const want = wantTrade(V, { usdcOwn, loose, inPool: h ? h.now + h.queuedIn + h.unclaimed : 0n }, st.lastValue);
  // members waiting on a sale the desk cannot price: one Telegram once it outlasts the expected wait (desk.mjs)
  const stallFile = RUN.dataRoot ? path.join(dataDir(pool, RUN.dataRoot), "desk-noprice.json") : null;
  if (!want) { if (stallFile) clearNoPrice(stallFile, KIND_NAMES[V.kind]); return usdcOwn < 0n ? `members are owed ${fmtUsd(-usdcOwn)} more than its USDC and it has no loose stock: the next gap frees it` : null; }
  const band = `${Number(CFG.bandBps) / 100}% of its NAV`;
  const what = V.kind === STABLE ? `sell its ${fmtTok(loose)} loose stock (the stable vault holds none)`
    : want.buy ? `buy stock with ${fmtUsd(want.usdc)} (half/half: its USDC is ahead of its stock by more than ${band})`
    : `sell ${fmtTok(want.stock)} loose stock (${usdcOwn < 0n ? `members are owed ${fmtUsd(-usdcOwn)} more than its USDC` : `half/half: its stock is ahead of its USDC by more than ${band}`})`;
  let t = await quote(want, V, st, S, price);
  if (stallFile && usdcOwn < 0n && t.noPrice) await watchNoPrice(stallFile, KIND_NAMES[V.kind], { now: wallNow(), title: `${title(pool)}: members who left wait on a desk sale with no confirmed price`, owed: fmtUsd(-usdcOwn), why: t.why, key: `vault-desk-noprice-${CHAIN_KEY}-${pool.label}-${V.kind}` });
  else if (stallFile) clearNoPrice(stallFile, KIND_NAMES[V.kind]);
  if (t.q) t = fitCap(pool, V, t, v, st, -usdcOwn, { navNow: navNowOf(st, V) });
  if (!t.q) {
    if (t.why === "dust") return null;
    // members waiting for their USDC make it a failure (alerts if it lasts); a band trade just waits
    if (usdcOwn < 0n) throw new Error(`would ${what} but cannot: ${t.why}`);
    return `would ${what}, but ${t.why}: not now`;
  }
  return `${tradeLine(t.q, t.pv)} to ${what} (${await sendTrade(pool, V, desk, keeper, t.q, b)})`;
}

// ---------------------------------------------------------------- step 4: streaks
const streakFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "vault-streaks.json");
export function loadStreaks(pool, dataRoot) {
  try { const s = JSON.parse(fs.readFileSync(streakFile(pool, dataRoot), "utf8")); if (s.pool === pool.address) return s; } catch {}
  return { pool: pool.address, day: 0, long: 0, short: 0 };
}

async function updateStreakFile(pool, S, dataRoot, fill) {
  const { st } = S, prev = loadStreaks(pool, dataRoot);
  if (st.lastSettled <= prev.day) return prev;
  if (S.vaults.some((V) => V?.error)) return prev;   // others need both vaults' holdings: next run
  const from = Math.max(prev.day + 1, st.lastSettled - 70);
  const days = await readDays(pool, range(from, st.lastSettled));
  const settledDays = days.filter((d) => d?.state === State.Settled).map((d) => d.day);
  const hs = await Promise.all(S.vaults.map((V) => holdingsOf(pool, st, V, 0, fill)));
  const { long, short } = K.othersSettled(st, S.vaults.map((V, i) => ok(V) && { tier: V.v.tier, now: hs[i].now }).filter(Boolean));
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
  if (S.vaults.some((V) => V?.error)) return;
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
    if (!ok(V)) continue;
    const hv = await holdingsOf(pool, st, V, 0, fill);
    vaults.push(strs({ kind: V.kind, tier: V.v.tier, shares: hv.heldShares + hv.queuedOutShares, treasury: V.v.tier === st.hedgeTier && st.treasury === V.auth.toBase58(),
      usdcDecimals: V.v.usdcDecimals, stockDecimals: V.v.stockDecimals, valueScale: V.v.valueScale }));
  }
  h.record = { lastSettled: st.lastSettled, lastValue: st.lastValue.toString(), fundingBps: st.fundingBps, feeBps: st.feeBps, tiers: st.tiers.map((t) => strs({ c: t.c, isLong: t.isLong, gen: t.gen, held: t.held, shares: t.shares })), vaults };
  writeAtomic(historyFile(pool, dataRoot), JSON.stringify(h));
}

// ---------------------------------------------------------------- step 5: plan and the gap
const ADDS = new Set(["enter", "top-up"]), MOVES = new Set(["enter", "top-up", "reduce", "exit"]);
/**
 * The plan for the current day `cur`: the queue, others, streaks and both vaults' decisions (pure given the reads).
 * `desk` (in the gap) = the desk's price now (priceNow): the stable vault's purchase is sized at it and, without one
 * (or beyond the program's bound), the stable vault does not buy in this gap — its decision says why.
 */
/** Why the program would refuse this vault's perp requests for `cur` (EarlierDayOpen): an open vault day before it that
 *  a settled perp day has filled (≤ last_settled − skip_run) and close_day has not priced yet; null when none (days
 *  rolled by a skip or not settled yet do not block: they are priced with the next settled close). */
const blockedBy = (v, st, cur) => {
  const filled = st.lastSettled - (st.skipRun ?? 0), ds = v.openDays.filter((d) => d < cur.day && d <= filled);
  return ds.length ? `day ${ds.join(",")} of the vault is not priced yet` : null;
};

export async function planFor(pool, S, streak, fill, cur, { desk = null } = {}) {
  const { st } = S;
  if (!cur) return null;
  const qdays = await readDays(pool, range(st.lastSettled + 1, cur.day));
  const queue = K.queueOf(st, qdays.filter((d) => d && (d.state === State.Scheduled || d.state === State.Proposed)));
  const hs = await Promise.all(S.vaults.map((V) => holdingsOf(pool, st, V, cur.day, fill)));
  const others = K.othersAfterQueue(st, queue, S.vaults.map((V, i) => ok(V) && { tier: V.v.tier, after: hs[i].after }).filter(Boolean));
  const L = others.long, Sx = others.short, value = st.lastValue;
  const fin = S.vaults.map((V, i) => {
    if (!ok(V)) return null;
    const { v } = V, h = hs[i];
    const usdcOwn = V.b.usdcOwn, loose = V.b.stockOwn;
    const inPool = h.now + h.queuedIn + h.unclaimed;                       // every token of its own in the perp
    const nav = usdcOwn + K.usdOf(loose + inPool, value, v);
    const due = v.openDays.filter((d) => d <= cur.day).map((d) => V.vdays[d]).filter(Boolean);
    const red = due.reduce((a, x) => a + x.redShares, 0n), depUsdc = due.reduce((a, x) => a + x.depUsdc, 0n), depStock = due.reduce((a, x) => a + x.depStock, 0n);
    // the stable vault buys its hedge from the desk at the live price: its cap is counted in tokens at that price
    const capValue = V.kind === STABLE && desk?.value ? desk.value : value;
    const cap = V.kind === STABLE ? K.stableCap({ navUsd: nav, redShares: red, totalShares: v.totalShares, value: capValue, m: v, reserveBps: CFG.reserveBps })
      : K.stockCap({ usdcOwn, stockOwn: loose + inPool, redShares: red, totalShares: v.totalShares, value, m: v });
    // the leavers' share of its position (in shares, booked + this day's exits already sent), freed in this gap
    const floor = K.withdrawFloor({ kind: V.kind, usdcOwn, navUsd: nav, redShares: red, totalShares: v.totalShares, heldShares: h.heldShares + h.reqOutShares, reserveBps: CFG.reserveBps });
    const t = st.tiers[v.tier];
    return { usdcOwn, loose, inPool, nav, red, depUsdc, depStock, cap, floor, free: K.sharesToTokens(floor, t), inMin: K.inMinOf(nav, value, v, CFG), blocked: blockedBy(v, st, cur) };
  });
  const base = (k) => hs[k]?.base ?? 0n;
  const isIn = (k, t) => !!fin[k] && t >= fin[k].inMin;
  const dec = [null, null];
  const order = K.decideOrder(isIn(STABLE, base(STABLE)) ? 1n : 0n, isIn(STOCK, base(STOCK)) ? 1n : 0n, 1n);
  for (const k of order) {
    const V = S.vaults[k]; if (!ok(V)) continue;
    const o = 1 - k, oV = S.vaults[o];
    const otherOut = !oV || !isIn(o, dec[o] ? dec[o].target : base(o));   // a vault that could not be read: see below
    let d = K.decide({ kind: k, L, S: Sx, streak, base: base(k), cap: fin[k].cap, otherOut, c: st.tiers[V.v.tier].c, leaving: fin[k].red > 0n, free: fin[k].free, inMin: fin[k].inMin, cfg: CFG });
    // what it may still do without buying: what this gap already requested and its loose stock
    const keepAdds = (why) => {
      const t = base(k) + K.minB(d.target - base(k), hs[k].reqIn + K.maxB(fin[k].loose, 0n));
      // `held`: what it meant to do and could not (the gap record counts it as missed unless a later run of the gap does it)
      return t - base(k) >= CFG.minTokens ? { ...d, target: t, amount: t - base(k), reason: `${d.reason} — but ${why}: only ${fmtTok(t - base(k))} (what it has)`, held: why }
        : { action: "wait", target: base(k), amount: 0n, reason: `${d.reason} — but ${why}: it does not enter at this close`, held: why };
    };
    if (oV?.error && ADDS.has(d.action)) d = keepAdds("the other vault could not be read");
    if (desk && k === STABLE && ADDS.has(d.action)) {
      const buy = d.target - base(k) - hs[k].reqIn - K.maxB(fin[k].loose, 0n);
      if (buy >= CFG.minTokens) {
        const why = !desk.value ? desk.why : K.boundNote(K.buyQuote(buy, desk.value, V.v, 1n), V.v, value, desk.movePct);
        if (why) d = keepAdds(`${why}, so it does not buy in this gap`);
        else {
          // the day's desk-trade cap: it buys what fits and says what did not (the gap record alerts it as missed)
          const left = K.turnoverRoom(V.v, navNowOf(st, V), st.lastSettled), q = K.buyQuote(buy, desk.value, V.v, 1n);
          if (q && q.usdc > left) {
            const fits = K.buyForUsdc(left, desk.value, V.v, 1n)?.stock ?? 0n, t = d.target - (buy - fits);
            const why2 = `the desk-trade limit (${V.v.turnoverBps / 100}% of its value a day + what deposits carry) leaves ${fmtUsd(left)} (it needs ${fmtUsd(q.usdc)})`;
            d = t - base(k) >= CFG.minTokens ? { ...d, target: t, amount: t - base(k), reason: `${d.reason} — but ${why2}: buys ${fmtTok(fits)} only`, held: why2 }
              : { action: "wait", target: base(k), amount: 0n, reason: `${d.reason} — but ${why2}: it does not enter at this close`, held: why2 };
          }
        }
      }
    }
    dec[k] = d;
  }
  return { cur, st, queue, hs, others, fin, dec, order, L, S: Sx, desk };
}

function planJson(pool, P, S, streak, final, done) {
  const { cur, st, others, fin, dec, hs } = P, value = st.lastValue;
  // a final plan shows what the vaults requested (on-chain); before that, what they will request
  const after = (k) => (!dec[k] ? 0n : final ? hs[k].after : dec[k].action === "stay-out" || dec[k].action === "wait" ? hs[k].base : dec[k].target);
  const c = (k) => BigInt(st.tiers[S.vaults[k]?.v?.tier ?? 0].c);
  const fc = K.forecast({ long: P.L + (ok(S.vaults[STOCK]) ? c(STOCK) * after(STOCK) : 0n), short: P.S + (ok(S.vaults[STABLE]) ? c(STABLE) * after(STABLE) : 0n), fundingBps: st.fundingBps });
  const vaultView = (k) => {
    const V = S.vaults[k]; if (!ok(V)) return null;
    const f = fin[k], d = dec[k], ts = V.v.totalShares;
    const keep = (x) => (ts > 0n ? (x * (ts - f.red)) / ts : 0n);
    let amount = d.amount;
    if (final && done?.[k] != null) amount = done[k];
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
/** What each vault still has to send for the plan's decisions (gapOrders after what it already sent). */
const ordersOf = (P, S, k) => {
  const V = S.vaults[k], d = P.dec[k];
  if (!ok(V) || !d) return null;
  const h = P.hs[k], target = d.action === "stay-out" || d.action === "wait" ? h.base : d.target;
  return K.gapOrders({ target, base: h.base, reqIn: h.reqIn, reqOutShares: h.reqOutShares, availShares: h.heldShares, tier: P.st.tiers[V.v.tier], minOutShares: P.fin[k].floor, minTokens: CFG.minTokens });
};
const leftToSend = (o) => !!o && (o.enter > 0n || o.exitShares > 0n);

/** Sends what each vault's decision needs at this close, after what it already sent for it — each vault on its own
 *  budget, the one that is in first (its exit may make room for the other). Returns { did, failed: Set(kind) }. */
export async function act(pool, S, P, keeper, desk) {
  const { st, cur } = P, did = [], failed = new Set();
  for (const k of P.order) {
    const V = S.vaults[k], d = P.dec[k], name = KIND_NAMES[k];
    if (!ok(V) || !d) continue;
    const o = 1 - k, oDec = P.dec[o];
    let target = d.action === "stay-out" || d.action === "wait" ? P.hs[k].base : d.target;
    if (failed.has(o) && ADDS.has(d.action) && oDec && (oDec.action === "exit" || oDec.action === "reduce")) {
      did.push(`${name}: does not add to its position: the ${KIND_NAMES[o]} vault's exit failed (never both in)`);
      target = P.hs[k].base + P.hs[k].reqIn;
    }
    try {
      if (P.busy?.has(k) || P.busy?.has(null)) { did.push(`${name}: cannot act: a transaction from the last run may still land (it waits rather than send twice)`); continue; }
      await within(`${name} gap action`, CFG.stepBudgetSecs, async (b) => {
        const h = P.hs[k], tier = st.tiers[V.v.tier];
        const ord = K.gapOrders({ target, base: h.base, reqIn: h.reqIn, reqOutShares: h.reqOutShares, availShares: h.heldShares, tier, minOutShares: P.fin[k].floor, minTokens: CFG.minTokens });
        const any = ord.enter || ord.cancel || ord.exitShares;
        if (any && P.fin[k].blocked) { did.push(`${name}: cannot act: ${P.fin[k].blocked}`); return; }
        if (any && !V.pos) { did.push(`${name}: no perp position yet`); return; }
        const vix = await vaultIxs(pool, V.v);
        // the keeper never takes an entry back (the program lets only the admin cancel: audit F-D)
        if (ord.cancel) did.push(`${name}: keeps ${fmtTok(ord.cancel)} more in its entry than it now wants (only the admin can take an entry back)`);
        if (ord.enter) {
          const loose = V.b.stockOwn;
          let enterAmt = ord.enter, buy = enterAmt > loose ? enterAmt - loose : 0n;
          if (k === STABLE && buy > 0n) {
            // hedge_buy: the desk's stock goes straight into the hedge, in one instruction (its own stock, if any, first)
            const pv = P.desk;
            if (!pv?.value) { did.push(`stable: does not buy in this gap: ${pv?.why ?? "no desk price"}`); return; }
            let q = K.buyQuote(buy, pv.value, V.v, 1n);
            const own = K.maxB(V.b.usdcOwn, 0n);
            if (q && q.usdc > own) q = K.buyForUsdc(own, pv.value, V.v, 1n);
            const note = q ? K.boundNote(q, V.v, st.lastValue, pv.movePct) : "it cannot afford any";
            if (note) { did.push(`stable: does not buy in this gap: ${note}`); return; }
            const f = fitCap(pool, V, { q, pv }, V.v, st, 0n, { alert: false, navNow: navNowOf(st, V) });   // the gap record's missed alert says it
            if (!f.q) { did.push(`stable: does not buy in this gap: ${f.why}`); return; }
            q = f.q;
            const own0 = enterAmt > buy ? enterAmt - buy : 0n;
            const r = await restock(desk, keeper.publicKey, deskPays(q), { usdc: CFG.deskMinUsdc, stock: CFG.deskMinStock });
            if (r.ixs.length) log(pool, `desk restocked (${await ksend(b, r.ixs, [keeper, ...r.signers])})`);
            const ixs = [...(own0 > 0n ? [await vix.perpEnter(keeper.publicKey, cur.day, own0, [])] : []), await vix.hedgeBuy(keeper.publicKey, desk.publicKey, cur.day, q.usdc, q.stock, desk.usdc, desk.stock, [])];
            did.push(`stable: hedge_buy ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)} at the live price (${pv.movePct >= 0 ? "+" : ""}${pv.movePct}% on the last close) straight into its hedge at day ${cur.day}'s close${own0 > 0n ? ` (and ${fmtTok(own0)} of its own)` : ""} (${await ksend(b, ixs, [keeper, desk.kp])})`);
          } else {
            if (enterAmt > loose) throw new Error(`${name}: wants to enter ${enterAmt} with ${loose} loose stock`);
            did.push(`${name}: asked to enter ${fmtTok(enterAmt)} at day ${cur.day}'s close (${await ksend(b, [await vix.perpEnter(keeper.publicKey, cur.day, enterAmt, [])], [keeper])})`);
          }
        }
        // the stable vault leaves its hedge only with the desk's signature too (the program: a keeper alone cannot unhedge it)
        const exitDesk = k === STABLE ? desk : null;
        if (ord.exitShares) did.push(`${name}: asked to exit ${ord.exitShares} shares (≈ ${fmtTok(K.sharesToTokens(ord.exitShares, tier))}) at day ${cur.day}'s close (${await ksend(b, [await vix.perpExit(keeper.publicKey, cur.day, ord.exitShares, [], exitDesk?.publicKey ?? null)], exitDesk ? [keeper, exitDesk.kp] : [keeper])})`);
      }, k);
    } catch (e) {
      failed.add(k);
      did.push(`${name}: gap action FAILED: ${noUrl(e)}`);
      S.failed.push(`${name} gap: ${noUrl(e)}`);
      notify(`${title(pool)}: the ${name} vault's action for day ${cur.day} failed`, `${noUrl(e)}\n${Math.max(0, Math.round((cur.cutoff - CFG.gapMarginSecs - S.now) / 60))} min left in the gap; the keeper retries every run. ${LOG_HINT}`, `vault-gapfail-${CHAIN_KEY}-${pool.label}-${cur.day}-${k}`, 30);
    }
  }
  return { did, failed };
}

// ---------------------------------------------------------------- the gap record (missed-gap alert, health)
const gapFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "vault-gap.json");
export function loadGap(pool, dataRoot) {
  try { const g = JSON.parse(fs.readFileSync(gapFile(pool, dataRoot), "utf8")); if (g.pool === pool.address) return g; } catch {}
  return { pool: pool.address, current: null, last: null };
}
const saveGap = (pool, dataRoot, g) => writeAtomic(gapFile(pool, dataRoot), JSON.stringify(g));
/** One vault's line of a gap record: what it decided, what it requested, whether anything is left to send. */
const gapLine = (P, S, k, done, notes) => {
  const d = P.dec[k]; if (!d) return null;
  const note = [...notes.filter((l) => l.startsWith(KIND_NAMES[k])), ...(d.held ? [`${KIND_NAMES[k]}: held back: ${d.held}`] : [])].join(" | ").slice(0, 400);
  return { action: d.action, amount: d.amount.toString(), done: (done?.[k] ?? 0n).toString(), left: leftToSend(ordersOf(P, S, k)) || !!d.held, note: note || null };
};
/** Closes the record of a gap that is over: done / missed / none, and alerts on a missed one. */
export function concludeGap(pool, dataRoot, g, now) {
  const c = g.current;
  if (!c || c.concluded || now < c.cutoff - CFG.gapMarginSecs) return g;
  const vs = Object.entries(c.vaults ?? {}).filter(([, x]) => x);
  const missed = vs.filter(([, x]) => x.left);
  c.result = missed.length ? "missed" : vs.some(([, x]) => MOVES.has(x.action)) ? "done" : "none";
  c.concluded = true;
  if (missed.length) notify(`${title(pool)}: the vaults missed day ${c.day}'s close`, `${missed.map(([n, x]) => `${n}: ${x.action} ${fmtTok(x.amount)}, requested ${fmtTok(x.done)}${x.note ? ` — ${x.note}` : ""}`).join("\n")}\nThe gap is over: what was not sent waits for the next close (members leaving stay invested one more day). ${LOG_HINT}`, `vault-missed-${CHAIN_KEY}-${pool.label}-${c.day}`, 1440);
  return { ...g, current: null, last: c };
}

// ---------------------------------------------------------------- one pool
/** One pool's run. Returns { failed: [lines], written: [file names] } for main (status, publish). Every chain read and
 *  send is on a time budget (inside the gap, every read too: audit fix review R-14); nothing is published from here
 *  (main publishes once, after every pool's gap work: R-1). */
export async function runPool(pool, keeper, dataRoot, { dry = false } = {}) {
  const R = { failed: [], written: [] };
  const fill = filler(pool, new Map()), price = priceCache(pool);
  let S = await within("snapshot", 20, () => snapshot(pool));
  R.failed.push(...S.failed);
  if (!S.vaults.some(Boolean)) { log(pool, "no vaults on this pool yet"); return R; }
  for (const V of S.vaults) if (ok(V) && !dry && keeper.publicKey.toBase58() !== V.v.keeper && keeper.publicKey.toBase58() !== V.v.admin) throw new Error(`the keeper key ${keeper.publicKey.toBase58()} is neither the ${KIND_NAMES[V.kind]} vault's keeper ${V.v.keeper} nor its admin`);
  const any = S.vaults.find(ok);
  const desk = dry || !any ? null : await within("desk", 10, () => openDesk({ usdcMint: any.v.usdcMint, stockMint: any.v.stockMint }));
  if (desk) for (const V of S.vaults) if (ok(V) && V.v.desk !== desk.publicKey.toBase58()) throw new Error(`the desk key ${desk.publicKey.toBase58()} is not the ${KIND_NAMES[V.kind]} vault's desk ${V.v.desk}`);
  const lead = S.st.userLeadSecs;
  if (lead <= CFG.gapMarginSecs) notify(`${title(pool)}: the vaults' gap is empty`, `The pool's user lead is ${lead} s and the keeper stops ${CFG.gapMarginSecs} s before each cutoff (VAULT_GAP_MARGIN_SECS): the vaults never act. Set the perp's UserLead (1200) or lower the margin.`, `vault-nogap-${CHAIN_KEY}-${pool.label}`, 1440);
  const curOf = (S) => within("current day", 10, () => currentDay(pool, S.st, S.now));
  let cur = await curOf(S);
  const inGap = !!cur && lead > CFG.gapMarginSecs && S.now >= cur.cutoff - lead && S.now < cur.cutoff - CFG.gapMarginSecs;
  RUN.gapDay.set(pool.address, inGap ? cur.day : null);
  // a send of an earlier run that may still land keeps its vault from sending again (R-13)
  const busy = dry ? new Set() : await inflightCheck(pool, dataRoot);
  const isBusy = (k) => busy.has(k) || busy.has(null);
  for (const k of [STABLE, STOCK]) if (isBusy(k) && ok(S.vaults[k])) log(pool, `${KIND_NAMES[k]}: a transaction from the last run may still land: it sends nothing this run`);

  // 1 – 3: each vault on its own budget, each step on fresh state; trades only outside the gap, and inside it the
  // housekeeping the gap's requests need gets a shorter budget (it is normally done hours before)
  const stepSecs = inGap ? Math.min(10, CFG.stepBudgetSecs) : CFG.stepBudgetSecs;
  if (!dry) {
    const steps = [["housekeeping", (V, b) => housekeep(pool, S, V, keeper, fill, b)], ["close", (V, b) => closeVault(pool, S, V, keeper, b, inGap ? {} : { desk, price })]];
    if (!inGap) steps.push(["trade", (V, b) => tradeVault(pool, S, V, keeper, desk, fill, price, b)]);
    for (const [name, step] of steps) {
      let changed = false;
      for (const V of S.vaults) {
        if (!ok(V) || isBusy(V.kind)) continue;
        try {
          const r = await within(`${KIND_NAMES[V.kind]} ${name}`, stepSecs, (b) => step(V, b), V.kind);
          const lines = Array.isArray(r) ? r : r ? [r] : [];
          for (const l of lines) log(pool, `${KIND_NAMES[V.kind]}: ${l}`);
          if (lines.length) changed = true;
        } catch (e) { log(pool, `${KIND_NAMES[V.kind]}: ${name} FAILED: ${noUrl(e)}`); R.failed.push(`${KIND_NAMES[V.kind]} ${name}: ${noUrl(e)}`); }
      }
      if (changed) { S = await within("snapshot", inGap ? 10 : 20, () => snapshot(pool)); R.failed.push(...S.failed); }
    }
  }
  S.failed = R.failed;
  const streak = dry ? loadStreaks(pool, dataRoot) : await within("streaks", 15, () => updateStreakFile(pool, S, dataRoot, fill));
  let g = dry ? null : loadGap(pool, dataRoot);
  const planPath = path.join(dataDir(pool, dataRoot), "vault-plan.json");
  const writePlan = (plan) => { if (dry) console.log(JSON.stringify(plan, null, 1)); else { writeAtomic(planPath, JSON.stringify(plan)); R.written.push("vault-plan.json"); } };
  const summary = (P, plan, inGap, final) => log(pool, `day ${plan.day}${inGap ? " (gap)" : ""}${final ? " final" : ""}: others L ${fmtTok(plan.others.long)} S ${fmtTok(plan.others.short)} (r ${(K.ratio(P.L, P.S) * 100).toFixed(1)}%), streak ${streak.long}/${streak.short}; ${["stable", "stock"].map((n) => plan.vaults[n] && `${n} ${plan.vaults[n].action} ${fmtTok(plan.vaults[n].amount)}`).filter(Boolean).join(", ")}${P.desk ? `; desk ${P.desk.value ? `${P.desk.movePct >= 0 ? "+" : ""}${P.desk.movePct}%` : `no price: ${P.desk.why}`}` : ""}`);

  if (inGap && !dry) {
    // the gap's own sends first: the final queue is read, both decisions taken, the requests sent — every read on a
    // budget; the history and the publishing come after
    const deskNow = await within("live price", 15, () => price(S.st, S.now)).catch((e) => ({ value: null, why: `no live price (${noUrl(e)})` }));
    let P = await within("gap plan", 20, () => planFor(pool, S, streak, fill, cur, { desk: deskNow }));
    P.busy = new Set([STABLE, STOCK].filter(isBusy));
    const sends0 = RUN.sends;
    const { did, failed } = await act(pool, S, P, keeper, desk);
    for (const l of did) log(pool, l);
    let fresh = RUN.sends === sends0;   // nothing sent: the state read before is current
    if (!fresh) {
      // the plan as it now stands on-chain: the queue with this run's requests in it (the decisions do not change)
      try {
        const [S2, P2] = await within("gap re-read", 15, async () => { const s2 = await snapshot(pool); return [s2, await planFor(pool, s2, streak, filler(pool, new Map()), cur, { desk: P.desk })]; });
        R.failed.push(...S2.failed); S2.failed = R.failed; S = S2; if (P2) { P2.busy = P.busy; P = P2; }
        fresh = true;
      } catch (e) { log(pool, `gap re-read failed (${noUrl(e)}): the plan shows the decisions, the next run the requests`); }
    }
    const done = fresh ? movedOf(P, S) : null;
    const final = fresh && !failed.size && !did.some((l) => /cannot act|no perp position|does not buy|does not add/.test(l)) && ![STABLE, STOCK].some((k) => leftToSend(ordersOf(P, S, k)) || P.dec[k]?.held);
    const plan = planJson(pool, P, S, streak, final, done);
    writePlan(plan); summary(P, plan, true, final);
    // the gap record (a missed close alerts once when the gap is over, with each vault's reasons: R-6); a run that
    // could not re-read what it sent leaves the record of the run before
    if (fresh) {
      const prev = g.current && g.current.day !== cur.day ? concludeGap(pool, dataRoot, g, S.now) : g;
      g = { ...prev, current: { day: cur.day, cutoff: cur.cutoff, at: S.now, concluded: false, vaults: { stable: gapLine(P, S, STABLE, done, did), stock: gapLine(P, S, STOCK, done, did) } } };
      saveGap(pool, dataRoot, g);
    }
    try { await within("history", 10, () => updateHistory(pool, S, dataRoot, fill)); R.written.push("vault-history.json"); } catch (e) { log(pool, `history not updated: ${noUrl(e)}`); }
    return R;
  }

  if (!dry) { try { await within("history", 20, () => updateHistory(pool, S, dataRoot, fill)); R.written.push("vault-history.json"); } catch (e) { log(pool, `history not updated: ${noUrl(e)}`); } }
  cur = await curOf(S);
  const P = await within("plan", 20, () => planFor(pool, S, streak, fill, cur));
  if (!dry) {
    // a gap that is over: in its margin (before the cutoff) the plan is final as it stands and the record is closed
    if (P && g.current?.day !== P.cur.day && g.last?.day !== P.cur.day && lead > CFG.gapMarginSecs && S.now >= P.cur.cutoff - CFG.gapMarginSecs) {
      // no run inside the gap at all: what it should have sent is still to send
      const why = ["stable: no keeper run inside the gap", "stock: no keeper run inside the gap"];
      g = { ...concludeGap(pool, dataRoot, g, S.now), current: { day: P.cur.day, cutoff: P.cur.cutoff, at: S.now, concluded: false, noRun: true,
        vaults: { stable: gapLine(P, S, STABLE, movedOf(P, S), why), stock: gapLine(P, S, STOCK, movedOf(P, S), why) } } };
    }
    g = concludeGap(pool, dataRoot, g, S.now);
    saveGap(pool, dataRoot, g);
  }
  if (!P) { log(pool, "no trading day open: no plan"); return R; }
  let final = false, done = null;
  if (lead > CFG.gapMarginSecs && S.now >= P.cur.cutoff - lead) {
    // past the gap's margin, before the cutoff: nothing more is sent for this day, so the plan is final as it stands —
    // the amounts are what the vaults requested; a decision left unsent says so
    final = true;
    done = movedOf(P, S);
    for (const k of [STABLE, STOCK]) {
      const d = P.dec[k]; if (!d || !MOVES.has(d.action)) continue;
      if (leftToSend(ordersOf(P, S, k))) d.reason += " — not sent before the cutoff (see the keeper's log)";
    }
  }
  const plan = planJson(pool, P, S, streak, final, done);
  writePlan(plan); summary(P, plan, false, final);
  return R;
}

// ---------------------------------------------------------------- alerts, status, publish, deadline, main
function failStreak(pool, dataRoot, err) {
  const f = path.join(dataDir(pool, dataRoot), "failing-vault.json");
  if (!err) { try { fs.unlinkSync(f); } catch {} return null; }
  let st = null; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const now = wallNow();
  if (!st?.since) st = { since: now };
  st.last = String(err).slice(0, 300);
  writeAtomic(f, JSON.stringify(st));
  if (now - st.since >= CFG.failAlertSecs) notify(`${title(pool)}: keeper failing for ${Math.round((now - st.since) / 60)} min`, `${st.last}\n${LOG_HINT}`, `vault-failing-${CHAIN_KEY}-${pool.label}`, 360);
  return st;
}

/** vault-status.json: what /api/health tells about the keeper (its last run, failing since, the gaps, its SOL). */
function writeStatus(pool, dataRoot, { error, failing, sol, keeper }) {
  const g = loadGap(pool, dataRoot);
  const s = { at: wallNow(), pool: pool.address, chain: CHAIN_KEY, ok: !error, error: error ? String(error).slice(0, 300) : null, failingSince: failing?.since ?? null,
    keeper: keeper ? { address: keeper, sol, low: sol != null && sol < CFG.keeperMinSol } : null, gap: g.current, lastGap: g.last };
  writeAtomic(path.join(dataDir(pool, dataRoot), "vault-status.json"), JSON.stringify(s));
}

/** Copies the files a run wrote to the site's host (VAULT_PUSH_HOST); vault-history.json only when it changed (or an
 *  hour went by). A failure alerts and never stops the keeper. */
export function publisher(pool, dataRoot) {
  const t = pushTarget(CFG);
  return async (names) => {
    if (!t || !names.length) return true;
    const dir = dataDir(pool, dataRoot), stateF = path.join(dir, ".push", "pushed.json");
    let state = {}; try { state = JSON.parse(fs.readFileSync(stateF, "utf8")); } catch {}
    const now = wallNow(), sha = (n) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, n))).digest("hex").slice(0, 16);
    const go = [...new Set(names)].filter((n) => fs.existsSync(path.join(dir, n)) && (n !== "vault-history.json" || state[n]?.sha !== sha(n) || now - (state[n]?.at ?? 0) > 3600));
    if (!go.length) return true;
    try {
      await pushFiles(t, dir, `perp/${CHAIN_KEY}/${pool.address}`, go);
      for (const n of go) state[n] = { sha: sha(n), at: now };
      if (state.failingSince) { notify(`${title(pool)}: the keeper publishes to the site again`, `After failing since ${new Date(state.failingSince * 1000).toISOString()}.`, `vault-push-ok-${CHAIN_KEY}-${pool.label}`, 1); delete state.failingSince; }
      writeAtomic(stateF, JSON.stringify(state));
      return true;
    } catch (e) {
      log(pool, `publish FAILED (${go.join(", ")}): ${noUrl(e)}`);
      // once when it starts, then every 6 h, and once when it recovers (above)
      if (!state.failingSince) { state.failingSince = now; try { writeAtomic(stateF, JSON.stringify(state)); } catch {} }
      notify(`${title(pool)}: the keeper cannot publish to the site`, `${noUrl(e)}\nFailing since ${new Date(state.failingSince * 1000).toISOString()}. The site's plan goes stale after 15 min and /api/health reports the keeper as stale; the vaults themselves keep running. Check ssh from the keeper host to ${t.host} (${t.key}).`, `vault-push-${CHAIN_KEY}-${pool.label}`, 360);
      return false;
    }
  };
}

/** The keeper's SOL (it pays every fee): alerts below VAULT_KEEPER_MIN_SOL. null when it could not be read. */
async function keeperSol(keeper) {
  try {
    const sol = (await withRetry(() => conn.getBalance(keeper.publicKey, "confirmed"), 3, "keeper balance")) / LAMPORTS_PER_SOL;
    if (sol < CFG.keeperMinSol) notify(`Vaults ${CHAIN_KEY}: the keeper is low on SOL`, `${keeper.publicKey.toBase58()} has ${sol.toFixed(4)} SOL (alert below ${CFG.keeperMinSol}). It pays every vault transaction: without SOL the vaults stop acting.`, `vault-keeper-sol-${CHAIN_KEY}`, 360);
    return sol;
  } catch { return null; }
}

/** Stops a run that is still going after its deadline: logged, counted as a failure of every pool it was working on
 *  (failing-vault.json, so the 30-min alert sees it), an alert (at once when a gap is open), exit 3. */
export function armDeadline(secs) {
  RUN.deadlineSecs = secs;
  if (!(secs > 0)) return null;
  return setTimeout(async () => {
    log(null, `FAILED: still running after its ${secs} s deadline (VAULT_RUN_DEADLINE_SECS), at "${RUN.step}" — stopping; the next tick starts over from the chain`);
    try {
      for (const pool of RUN.pools) {
        try { if (RUN.dataRoot) failStreak(pool, RUN.dataRoot, `stopped at its ${secs} s deadline`); } catch {}
        const d = RUN.gapDay.get(pool.address);
        if (d) notify(`${title(pool)}: the keeper stopped at its deadline inside day ${d}'s gap`, `A run inside the gap was still going after ${secs} s, at "${RUN.step}"; cron starts the next one in 2 minutes. ${LOG_HINT}`, `vault-deadline-gap-${CHAIN_KEY}-${pool.label}-${d}`, 30);
      }
      if (![...RUN.gapDay.values()].some(Boolean)) notify(`Vaults ${CHAIN_KEY}: keeper stopped at its ${secs} s deadline`, `A keeper run was still going after ${secs} s, at "${RUN.step}", and stopped itself (exit 3); cron starts the next one. This alert repeats every 6 h at most.\n${LOG_HINT}`, `vault-deadline-${CHAIN_KEY}`, 360);
      await notifyFlush();
    } finally { process.exit(3); }
  }, secs * 1000);
}

/** One run over the network's pools. `mode` = "run" (sends) | "plan" (computes and prints the plan; sends and writes
 *  nothing). */
export async function main(mode, cfg, { dataRoot }) {
  configure(cfg);
  RUN.startedAt = Date.now();
  if (!VAULTS_ON) { log(null, `no vaults on ${NET} (solana-perps.json vaultProgramId / usdcMint): nothing to do`); return; }
  const dry = mode === "plan";
  const keeper = dry ? { publicKey: PublicKey.default } : keypairFrom(cfg.keeperKeyFile);
  const pools = selectedPools();
  RUN.pools = pools; RUN.dataRoot = dry ? null : dataRoot;
  // every pool's own work first (from a rotating start, so one slow pool does not always delay the next one's gap)
  let failed = 0;
  const results = [];
  const start = pools.length > 1 ? Math.floor(Date.now() / 120_000) % pools.length : 0;
  for (const pool of [...pools.slice(start), ...pools.slice(0, start)]) {
    let R = null, err = null;
    try { R = await runPool(pool, keeper, dataRoot, { dry }); if (R.failed.length) err = R.failed.join(" | "); }
    catch (e) { err = noUrl(e); }
    if (err) { failed++; log(pool, `FAILED: ${err}`); }
    results.push({ pool, R, err });
  }
  if (!dry) {
    const sol = await within("keeper balance", 10, () => keeperSol(keeper)).catch(() => null);
    for (const { pool, R, err } of results) {
      // a failure inside the gap alerts at once (the 30-min streak would come after the cutoff): the gap is known from
      // this run, or — when it failed before it could tell — from the last plan written
      if (err) {
        let day = RUN.gapDay.get(pool.address) ?? null;
        if (!RUN.gapDay.has(pool.address)) try { const p = JSON.parse(fs.readFileSync(path.join(dataDir(pool, dataRoot), "vault-plan.json"), "utf8")); if (wallNow() >= p.userCutoff && wallNow() < p.cutoff) day = p.day; } catch {}
        if (day != null) notify(`${title(pool)}: the keeper run failed inside day ${day}'s gap`, `${String(err).slice(0, 600)}\nThe keeper retries every 2 minutes until the cutoff. ${LOG_HINT}`, `vault-gaprun-${CHAIN_KEY}-${pool.label}-${day}`, 30);
      }
      let failing = null;
      try { failing = failStreak(pool, dataRoot, err); } catch {}
      try { writeStatus(pool, dataRoot, { error: err, failing, sol, keeper: keeper.publicKey.toBase58() }); } catch (e) { log(pool, `status not written: ${noUrl(e)}`); }
    }
    // then, once per run, the copies to the site (when this process publishes at all: VAULT_PUSH_HOST; on Tokyo the
    // root wrapper does it after the run), never before a gap's sends (R-1)
    for (const { pool, R } of results) {
      RUN.step = `publish ${pool.symbol}`;
      await publisher(pool, dataRoot)([...(R?.written ?? []), "vault-status.json"]);
    }
  }
  if (failed) throw new Error(`${failed} pool(s) failed`);
}
