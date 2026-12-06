// SharePot vaults keeper on Base — the run itself (keeper.mjs is the entry: it checks the settings, arms the deadline and
// imports this). One idempotent tick, from cron every 2 minutes under flock on the Tokyo host, as the unprivileged user
// `vaultkeeper` (scripts/base-vault-keeper-cron.sh; the keeper and desk keys live only there), for the chain's vaults:
// ONE StableVault for every version 2 pool and one StockVault per pool (server/evm/chains.json `stableVault`, `usdc`,
// each pool's `stockVault`). The rules are the Solana keeper's (server/solana-vault/run.mjs and INTERFACE.md "Keeper
// rules"; server/evm/VAULT-INTERFACE.md), with what the EVM contracts change (evm/VAULT-SPEC.md):
//   * one sender per transaction: the keeper sends its own requests (perpEnter, perpExit, closeDay, closeSession,
//     perpClaim); every desk trade is SENT BY THE DESK with the keeper's EIP-712 authorization of exactly its parameters
//     (Trade, HedgeBuy, HedgeExit: a fresh random nonce, a deadline VAULT_AUTH_SECS ahead), and the stable vault's sale
//     of loose stock (deskSell) is the desk's alone. A close and the trade it calls for are two transactions here, the
//     trade sent right after the close in the same run (owed USDC is covered within seconds of the close);
//   * a filled entry needs no booking (the pool's sharesOf counts it); a filled exit is brought home by perpClaim, which
//     also books one somebody claimed directly in the pool (its tokens always land in the vault);
//   * the stable vault spans the pools: its sessions are keyed by cutoff time and priced at a common close
//     (closeSession, once every listed pool's last processed day is settled at the same cutoff); its per-pool hedge
//     targets share one NAV, one USDC balance and one turnover room — the pools with the largest r are filled first.
// On disk (DATA_DIR/perp/<chain>/<stable vault>/): its streaks (vault-streaks.json), its gap record (vault-gap.json), the
// sends that may still land (vault-inflight.json), the pools' exit queue index (vault-exit-index.json, queue.mjs) and
// the files the site shows: vault-plan.json, vault-history.json, vault-status.json. On Tokyo the root wrapper copies
// those to the site after the run; with VAULT_PUSH_HOST set the keeper copies them itself (the e2e). Alerts go to
// NOTIFY_SPOOL there (never a wait on Telegram).
//
// Each run — each vault and each step on its own time budget (VAULT_STEP_BUDGET_SECS); one vault's failure never stops
// another's:
//   1. housekeeping — brings each vault's filled perp exits home (perpClaim; one claimed behind its back alerts);
//   2. close — prices each vault's open days as soon as the latest settled close allows (closeDay per stock vault,
//      closeSession for the stable vault); anyone may, nothing depends on the keeper having sent it;
//   3. trades, outside the gap, from each vault's state alone: the stock vault keeps its own USDC and its own stock within
//      VAULT_BAND_BPS of its NAV (half/half: priced deposits, leavers paid); the stable vault's loose stock is sold by
//      the desk. At the live price (live.mjs); without a fresh one there is no trade and the log or the plan says why;
//      every trade sized under the vault's turnover cap; a sale that pays members always covers all they are owed,
//      rounded up to a whole stock unit;
//   4. streaks per pool, once per settled close; what each close earned each vault (vault-history.json);
//   5. the plan (vault-plan.json, the site's /api/vault-plan). Inside a pool's gap [cutoff − userLeadSecs, cutoff −
//      VAULT_GAP_MARGIN_SECS) the gap's own sends come right after the housekeeping they need: the final queue is read
//      (with the exits index), both vaults decide (never both newly in on one pool; withdrawals freed first; the stable
//      vault's pools by r), the requests go out (the stable vault's purchase straight into its hedge at the live price,
//      hedgeBuy), the plan is written final and published. The keeper never cancels an entry (the admin's only).
// Alerts (server/notify.mjs, keys per network): failing for VAULT_FAIL_ALERT_SECS (a run stopped at its deadline
// counts), a failure inside a gap (at once), a gap ended with an intended request not sent (missed), the keeper's or the
// desk's ETH below VAULT_KEEPER_MIN_ETH, an empty gap, insolvency, a trade that did not fit the turnover cap, an exit
// claimed behind a vault's back, a transaction stuck unmined, a failed publish.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { publicClient, CHAIN_KEY, chainCfg } from "../evm/chain.mjs";
import { State, CAL, perpAbi, POOLS } from "../evm/perp.mjs";
import { firstLine, withRetry } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import * as V from "./vchain.mjs";
import { STABLE_VAULT, USDC, VAULT_POOLS, VAULTS_ON, stockVaultAbi, stableVaultAbi } from "./vchain.mjs";
import { openDesk, authorize, allowanceOf, deskPays, deskCan, watchNoPrice, clearNoPrice } from "./desk.mjs";
import { liveOf } from "./live.mjs";
import { updateIndex, lastIndex } from "./queue.mjs";
import { parseConfig } from "./config.mjs";
import * as ST from "./status.mjs";
import { pushFiles, pushTarget } from "../solana-vault/push.mjs";
import * as K from "./strategy.mjs";

let CFG = parseConfig({ CLUSTER: CHAIN_KEY, EVM_CHAIN: CHAIN_KEY }).cfg;
export const configure = (cfg) => { CFG = cfg; };
/** Sends go through here (a test swaps it). */
export const io = { send: (...a) => V.send(...a) };

const STABLE = K.STABLE, STOCK = K.STOCK, NAMES = ["stable", "stock"];
const log = (sym, ...a) => console.log(new Date().toISOString(), `[vault ${CHAIN_KEY}${sym ? " " + sym : ""}]`, ...a);
const noUrl = (e) => (e?.reason ? String(e.message) : firstLine(e)).replace(/https?:\/\/\S+/g, "<url>").slice(0, 240);
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const title = (sym) => `Vaults ${CHAIN_KEY}${sym ? " " + sym : ""}`;
const fmtTok = (raw) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 6 });
const fmtUsd = (raw) => (raw < 0n ? "−$" : "$") + (Number(raw < 0n ? -raw : raw) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const range = (a, b) => { const out = []; for (let d = a; d <= b; d++) out.push(d); return out; };
const ok = (x) => !!x && !x.error;
const wallNow = () => Math.floor(Date.now() / 1000);
const low = (a) => String(a).toLowerCase();
const strs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
const LOG_HINT = `(log: logs/vault-keeper-${CHAIN_KEY}.log in the operator folder on the keeper host)`;
const chainNow = async () => Number((await withRetry(() => publicClient.getBlock({ blockTag: "latest" }), 4, "getBlock")).timestamp);
export const dataDir = (dataRoot) => { const d = path.join(dataRoot, "perp", CHAIN_KEY, low(STABLE_VAULT)); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------------------------------------------------------------- time budgets (as the Solana keeper's)
const RUN = { startedAt: Date.now(), deadlineSecs: 100, dataRoot: null, gap: false, gapPools: [], step: "starting", inflight: null, sends: 0, stuck: [], inflightError: null, insolvent: new Set(), sessions: null, statusWritten: false, held: [], recovery: null, recovered: [] };
export const runState = RUN;
/** Runs `fn(b)` for at most `secs` (and never past the run's own deadline, less 5 s); b.check() — called before every
 *  send — refuses to start a send once the budget is spent. */
export async function within(label, secs, fn) {
  const runLeft = RUN.startedAt + (RUN.deadlineSecs - 5) * 1000 - Date.now();
  const ms = Math.max(1000, Math.min(secs * 1000, runLeft));
  const until = Date.now() + ms;
  const b = { left: () => until - Date.now(), check() { if (Date.now() >= until) throw new Error(`${label}: over its ${Math.round(ms / 1000)} s budget`); } };
  RUN.step = label;
  let t;
  const work = Promise.resolve().then(() => fn(b));
  work.catch(() => {});
  try { return await Promise.race([work, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}: over its ${Math.round(ms / 1000)} s budget`)), ms); })]); }
  finally { clearTimeout(t); }
}

// ---------------------------------------------------------------- sends that may still land (R-13; audit 2026-12-03 R16)
// Every transaction is written down (hash, sender, nonce, fees) after it is signed and BEFORE it is broadcast (a record
// that cannot be written stops the send). Each run looks the records up, per sender and nonce: one of them mined, or the
// sender's mined nonce past it → done with; else it may still land and that SENDER sends nothing more this run — until
// it has been unmined for VAULT_INFLIGHT_SECS: then it is replaced at the same nonce by a cancel (a 0-ETH transfer to
// itself, fees 30 % over the highest the node took at that nonce and 25 % over what the chain asks now, capped at
// VAULT_MAX_FEE_GWEI and at VAULT_MAX_FEE_BALANCE_BPS of the key's ETH), with an alert; the next run recomputes from
// the chain and sends again what is still needed. A cancel stuck as long is bumped again, up to the cap; at the cap a
// human is asked (the alert gives the steps: more ETH, or base-vault-init.mjs unstick). A replacement the node refuses
// is dropped at once: it never went out, so it is never the base of the next (fix review K2/S1). A node that drops a
// transaction (mempool eviction, a restart, fees that rose) therefore costs one expiry, never the keeper for good.
const inflightFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-inflight.json");
/** Writes the records (atomic); throws when it cannot (the send that needed it does not go out). */
function saveInflight(rec) { writeAtomic(rec.file, JSON.stringify(rec.list)); }
const isRec = (x) => x && /^0x[0-9a-f]{64}$/i.test(x.hash) && /^0x[0-9a-fA-F]{40}$/.test(x.from) && Number.isInteger(x.nonce) && Number.isFinite(x.at);
/** The records' state at the start of a run (see above). `wallets` = the keeper's and the desk's (they replace their
 *  own stuck transactions). Returns the busy senders (lower-case); RUN.stuck lists what was replaced or is stuck.
 *  Per nonce at most 3 records are kept (the first, the last one the node took, the newest); a replacement outbids
 *  only one the node TOOK (`sent`), never a refused one, and never past VAULT_MAX_FEE_GWEI or VAULT_MAX_FEE_BALANCE_BPS
 *  of the key's balance (fix review K2/S1: the fee used to compound 30 % a bump without end, on refused ones too, until
 *  the key could never send again). At the cap it stops and asks a human, with the steps. */
export async function inflightCheck(dataRoot, wallets = []) {
  const rec = { file: inflightFile(dataRoot), list: [] };
  try { const l = JSON.parse(fs.readFileSync(rec.file, "utf8")); if (Array.isArray(l)) rec.list = l.filter(isRec); } catch {}
  const mine = new Map(wallets.filter((w) => w?.account).map((w) => [low(w.address), w]));
  const roleOf = new Map(wallets.filter((w) => w?.address).map((w, i) => [low(w.address), i === 0 ? "keeper" : "desk"]));
  const groups = new Map();
  for (const x of rec.list) { const k = `${low(x.from)}:${x.nonce}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
  const busy = new Set(), keep = [], stuck = [];
  const capWei = BigInt(Math.round(CFG.maxFeeGwei * 1e9));
  for (const xs of groups.values()) {
    const x0 = xs[0], from = low(x0.from);
    let done = false, known = true;
    try {
      for (const x of xs) if (await publicClient.getTransactionReceipt({ hash: x.hash }).catch(() => null)) done = true;
      if (!done && (await publicClient.getTransactionCount({ address: x0.from, blockTag: "latest" })) > x0.nonce) done = true;
    } catch { known = false; }   // the chain could not be read: it may still land
    if (done) continue;
    busy.add(from);
    // every record found here went out or may have (a refused one is dropped the moment it is refused): the one with
    // the highest fee is what a replacement must outbid
    const newest = xs.reduce((a, x) => (x.at > a.at ? x : a));
    const base = xs.reduce((a, x) => (BigInt(x.maxFeePerGas ?? 0) > BigInt(a.maxFeePerGas ?? 0) ? x : a));
    const root = x0.label && !String(x0.label).startsWith("cancel") ? x0.label : x0.of ?? "a transaction";
    // at most three records a nonce: the first, the highest fee, the newest
    const kept = [...new Set([x0, base, newest])];
    keep.push(...kept);
    const age = wallNow() - newest.at, since = wallNow() - Math.min(...xs.map((x) => x.at));
    // stuck from its first record on, until its nonce is used (a replacement just sent does not make it look cleared)
    if (since >= CFG.inflightSecs) stuck.push({ from: x0.from, nonce: x0.nonce, ageSecs: since, label: root });
    if (!known || age < CFG.inflightSecs) continue;
    const w = mine.get(from), what = `${root} from ${x0.from} (nonce ${x0.nonce})`;
    const human = (why) => notify(`${title()}: a stuck transaction needs a human`, `${what} has been unmined for ${Math.round(age / 60)} min and the keeper will not outbid it further: ${why}. Nothing more is sent from that key until that nonce is used. Steps: (1) if the key's ETH is low, send Base ETH to ${x0.from}; the keeper's cap then rises with it (${CFG.maxFeeBalanceBps / 100} % of the balance, at most VAULT_MAX_FEE_GWEI ${CFG.maxFeeGwei}) and it tries again by itself. (2) Or, on Tokyo as root, cancel it at a fee you choose ($OPS, $SECRETS: the operator env, deploy/ops-env.md): cd $OPS/repo && EVM_CHAIN=${CHAIN_KEY} EVM_RPC_FILE=$SECRETS/${CHAIN_KEY}-rpc node scripts/base-vault-init.mjs unstick --key $SECRETS/evm/base-vault-${roleOf.get(from) ?? "<keeper|desk>"}.key --nonce ${x0.nonce} --max-fee-gwei <gwei> (prints what it would send; add --yes to send). ${LOG_HINT}`, `vault-stuck-human-${CHAIN_KEY}-${from.slice(0, 10)}-${x0.nonce}`, 360);
    if (!w) { notify(`${title()}: a transaction of an unknown sender has been unmined for ${Math.round(age / 60)} min`, `${what}: not the keeper's or the desk's key now, so it is not replaced. ${LOG_HINT}`, `vault-stuck-${CHAIN_KEY}-${x0.from.slice(0, 10)}-${x0.nonce}`, 360); continue; }
    let n = null;
    try {
      const r = await V.replaceStuck(w, { nonce: x0.nonce, base, capWei, balanceBps: CFG.maxFeeBalanceBps }, {
        onSigned: (e) => { n = { ...e, from: w.address, at: wallNow(), of: root, sent: false }; rec.list = [...keep, n]; saveInflight(rec); },
        onSent: () => { n.sent = true; rec.list = [...keep, n]; saveInflight(rec); },
      });
      // the node took it: it is the new base; the older ones but the first go
      keep.length = 0; keep.push(...rec.list.filter((x) => !(low(x.from) === from && x.nonce === x0.nonce)), ...[...new Set([x0, n])]);
      log(null, `replaced the stuck ${what} with a cancel at the same nonce (${r.hash}, ${r.fees.fee} wei a gas${r.fees.capped ? ", at the cap" : ""})`);
      notify(`${title()}: a transaction was unmined for ${Math.round(age / 60)} min: replaced`, `${what} was not mined within ${CFG.inflightSecs} s (dropped by the node, or its fee too low). It was replaced at the same nonce by a cancel (${r.hash}, max ${r.fees.fee} wei a gas${r.fees.capped ? `: the cap, ${r.fees.wanted} wanted` : ""}); the next run sends again what is still needed. ${LOG_HINT}`, `vault-stuck-${CHAIN_KEY}-${from.slice(0, 10)}-${x0.nonce}`, 30);
      if (r.fees.capped) human(`its replacement is at the cap (${r.fees.fee} wei a gas; ${r.fees.wanted} wanted)`);
    } catch (e) {
      // a refused replacement never went out: it is not kept, nor a base for the next; one whose broadcast is
      // unconfirmed (e.unknown) may be in the node: kept, the next bids over it (R3-8)
      rec.list = e.unknown && n ? [...keep, n] : keep;
      try { saveInflight(rec); } catch (err) { RUN.inflightError = noUrl(err); }
      if (e.capped) human(noUrl(e));
      else notify(`${title()}: a stuck transaction could not be replaced`, `${what}, unmined for ${Math.round(age / 60)} min: the cancel at the same nonce failed (${noUrl(e)}); the keeper tries again next run within its cap. ${LOG_HINT}`, `vault-stuck-${CHAIN_KEY}-${from.slice(0, 10)}-${x0.nonce}-fail`, 60);
      if (e.rejected && e.fees?.capped) human(`even at the cap the node refused it (${noUrl(e)})`);
    }
  }
  rec.list = keep;
  try { saveInflight(rec); } catch (e) { RUN.inflightError = noUrl(e); }
  RUN.inflight = rec; RUN.stuck = stuck;
  return busy;
}
async function ksend(b, wallet, address, abi, fn, args) {
  b?.check();
  if (RUN.busy?.has(low(wallet.address))) throw new Error(`${fn}: a transaction of ${wallet.address} from the last run may still land (it waits rather than send twice)`);
  if (RUN.inflightError) throw new Error(`${fn}: the in-flight record cannot be written (${RUN.inflightError}): nothing is sent unrecorded`);
  const rec = RUN.inflight;
  if (!rec) throw new Error(`${fn}: no in-flight record open: nothing is sent unrecorded`);
  RUN.sends++;
  let entry = null;
  const drop = () => { if (rec && entry) { rec.list = rec.list.filter((x) => x !== entry); try { saveInflight(rec); } catch (e) { RUN.inflightError = noUrl(e); } } };
  const onSigned = (e) => {
    entry = { ...e, from: wallet.address, at: wallNow(), sent: false };
    rec.list.push(entry);
    try { saveInflight(rec); } catch (err) { rec.list = rec.list.filter((x) => x !== entry); entry = null; RUN.inflightError = noUrl(err); throw err; }
  };
  const onSent = () => { if (entry) { entry.sent = true; try { saveInflight(rec); } catch {} } };
  try { const h = await io.send(wallet, address, abi, fn, args, { onSigned, onSent, beforeSend: () => b?.check() }); drop(); return h; }
  catch (e) { if (!entry || e.refused || e.rejected || e.mined) drop(); throw e; }
}
/** The desk allows `spender` exactly `need` of `token` before a trade that pulls it (never an open-ended approval:
 *  audit 2026-12-03 AU12), through ksend like any send. */
async function approveExact(b, desk, token, spender, need) {
  if ((await allowanceOf(token, desk.address, spender)) === need) return null;
  return ksend(b, desk, token, V.tokenAbi, "approve", [spender, need]);
}

// ---------------------------------------------------------------- state
/** Epochs of one pool, read once per run (Map day → epoch). */
function epochCache(pool) {
  const m = new Map();
  const one = async (d) => { if (!m.has(d)) for (const [k, v] of await V.readEpochs(pool, [d])) m.set(k, v); return m.get(d); };
  one.many = async (ds) => { const miss = ds.filter((d) => d > 0 && !m.has(d)); if (miss.length) for (const [k, v] of await V.readEpochs(pool, miss)) m.set(k, v); return ds.map((d) => m.get(d)); };
  one.peek = (d) => m.get(d);
  return one;
}
/** Everything a step decides from, read fresh: per pool its state and its stock vault, the stable vault (each { error }
 *  if it could not be read: the others go on). */
export async function snapshot() {
  const now = await chainNow();
  const failed = [];
  const pools = await Promise.all(VAULT_POOLS.map(async (pool) => {
    const P = { pool, ep: epochCache(pool) };
    try { P.st = await V.readPool(pool); } catch (e) { P.error = noUrl(e); failed.push(`${pool.symbol} pool read: ${P.error}`); return P; }
    try { P.stock = await V.readStockVault(pool.stockVault, pool); } catch (e) { P.stock = { error: noUrl(e) }; failed.push(`${pool.symbol} stock vault read: ${P.stock.error}`); }
    // one pool's days that cannot be read stop that pool only, never the others (audit 2026-12-03 R22)
    try { await P.ep.many(range(Math.max(1, P.st.lastSettled - 3), Math.min(P.st.lastScheduled, P.st.lastSettled + 6))); }
    catch (e) { P.error = noUrl(e); failed.push(`${pool.symbol} days read: ${P.error}`); }
    return P;
  }));
  let stable;
  try { stable = await V.readStableVault(STABLE_VAULT); } catch (e) { stable = { error: noUrl(e) }; failed.push(`stable vault read: ${stable.error}`); }
  if (ok(stable)) {
    const known = new Set(VAULT_POOLS.map((p) => low(p.address)));
    const strange = stable.pools.filter((p) => !p.removed && !known.has(low(p.perp)));
    if (strange.length) throw new Error(`the stable vault lists pool(s) ${strange.map((p) => p.perp).join(", ")} that chains.json does not have as a live pool with a stock vault: fix the config (its sessions wait on every listed pool)`);
  }
  // the pools the admin removed from the stable vault and has not abandoned: the keeper recovers what is left there
  const removed = [];
  if (ok(stable)) for (const sp of stable.pools.filter((x) => x.removed && !x.abandoned)) {
    const cfgPool = POOLS.find((p) => low(p.address) === low(sp.perp));
    const pool = cfgPool ?? { address: sp.perp, symbol: `pool ${sp.perp.slice(0, 8)}`, label: `pool-${sp.perp.slice(2, 8)}`, token: sp.stock, deployBlock: 0, noPrice: true };
    const P = { pool, ep: epochCache(pool), removed: true };
    try { P.st = await V.readPool(pool); await P.ep.many(range(Math.max(1, P.st.lastSettled - 3), Math.min(P.st.lastScheduled, P.st.lastSettled + 6))); }
    catch (e) { P.error = noUrl(e); failed.push(`removed ${pool.symbol} read: ${P.error}`); }
    removed.push(P);
  }
  return { now, pools, stable, failed, removed };
}
// ---------------------------------------------------------------- the close guard (evm/VAULT-SPEC.md §3b)
const guardOf = (v, P) => (v.kind === V.STOCK ? v.guard : v.pools.find((sp) => low(sp.perp) === low(P.pool.address))?.guard) ?? { ref: 0n, refDay: 0, acked: 0, rejected: 0, enterDay: 0 };
/** Whether vault `v` may use pool P's settled day `day` (strategy.closeHold, the contract's rule): { why, value, until }. */
async function holdOf(S, v, P, day) {
  if (!day || !P.st) return { why: 0 };
  const e = await P.ep(day);
  if (!e || e.state !== State.Settled) return { why: 0 };
  const g = guardOf(v, P), ds = K.guardDays(g, day), es = await P.ep.many(ds);
  return K.closeHold({ guard: g, day, epoch: e, epochs: new Map(ds.map((d, i) => [d, es[i]]).filter(([, x]) => x)), disputeWindowSecs: P.st.disputeWindowSecs, now: S.now, maxMoveBps: v.maxMoveBps, closeDelaySecs: v.closeDelaySecs, minDisputeSecs: v.minDisputeSecs });
}
/** The guard's reference of vault `v` in pool P (removed pools too), synced (syncGuard, permissionless, the keeper's
 *  key) when the mirror (strategy.guardSync) says it is behind the pool's newest trusted close, and in any case once
 *  per settled day and pair (should the mirror ever miss one) — fix review round 2, FR-C1/C2: a reference that never
 *  moved held every close after a lasting move, and a quiet vault's trades. Not every run: that would be a transaction
 *  per vault and pool every 2 minutes for nothing. */
const syncFile = () => (RUN.dataRoot ? path.join(dataDir(RUN.dataRoot), "vault-guardsync.json") : null);
async function syncGuardOf(S, v, P, keeper, b) {
  const day = tradeDayOf(P);
  if (!day) return null;
  const g = guardOf(v, P), ds = K.guardDays(g, day), es = await P.ep.many(ds);
  const want = K.guardSync({ guard: g, day, epochs: new Map(ds.map((d, i) => [d, es[i]]).filter(([, x]) => x)), disputeWindowSecs: P.st.disputeWindowSecs, now: S.now, closeDelaySecs: v.closeDelaySecs, minDisputeSecs: v.minDisputeSecs });
  const f = syncFile(), key = `${low(v.address)}|${low(P.pool.address)}`;
  let done = {}; try { done = JSON.parse(fs.readFileSync(f, "utf8")) ?? {}; } catch {}
  const moves = want.refDay > g.refDay;
  if (!moves && Number(done[key] ?? 0) >= day) return null;
  const stock = v.kind === V.STOCK;
  const h = await ksend(b, keeper, v.address, stock ? stockVaultAbi : stableVaultAbi, "syncGuard", stock ? [] : [P.pool.address]);
  done[key] = day;
  try { if (f) writeAtomic(f, JSON.stringify(done)); } catch {}
  return moves ? `close guard: the reference follows the pool to day ${want.refDay}'s close ${fmtTok(want.ref)} (was day ${g.refDay}, ${fmtTok(g.ref)}) (${h})`
    : `close guard: synced at day ${day} (reference day ${g.refDay}) (${h})`;
}
/** The day whose value a desk trade or the 1x guard uses: the pool's last settled day (skips do not count). */
const tradeDayOf = (P) => P.st.lastSettled - P.st.skipRun;
const holdText = (h) => `${K.HELD_REASONS[h.why] ?? "held"}${h.until ? `, released by itself at ${new Date(h.until * 1000).toISOString()}` : ""}`;
/** The pool's dispute window is below the vault's floor (minDisputeSecs): no close of it is ever priced by itself. */
const windowShort = (v, P) => P.st != null && Number(P.st.disputeWindowSecs) < Number(v.minDisputeSecs);
/** A held close: recorded for the status and alerted once (per vault, pool, day and reason) with what a human can do —
 *  the admin's ackClose (price it anyway) or rejectClose (never at this close), base-vault-init.mjs close …. */
/** The held close's record and alert (pure; null alert: none needed). Fix review K4: a pool's dispute window below the
 *  floor is never released by time — it says what to do, never a release time (past or not). */
export function heldNote(v, P, day, h) {
  const vault = v.kind === V.STOCK ? "stock" : "stable", sym = P.pool.symbol;
  const short = h.why === 4 || (h.why === 1 && !h.until && windowShort(v, P));
  const rec = { vault, symbol: sym, pool: P.pool.address, day, why: h.why, reason: short ? "window" : K.HELD_REASONS[h.why] ?? "held", value: String(h.value), until: !short && h.until ? h.until : null };
  if (h.why === 1 && !short) return { rec, alert: null };   // young: priced by itself within the hour, no human needed (status only)
  const why = short ? `the pool's dispute window (${P.st.disputeWindowSecs} s) is below the vaults' floor (${v.minDisputeSecs} s, configure 11): none of its closes is priced by itself, now or later. Fix it at the source: the pool's admin raises the window to at least ${v.minDisputeSecs} s (setDisputeWindow(${v.minDisputeSecs}) on ${P.pool.address}); the closes after that are priced as usual. This close (and any other until then) is priced once the vault's admin acks it (below)`
    : h.why === 3 ? `the admin or the pool's guardian rejected it: the vault waits for the pool's next close` : h.why === 2 ? `it moved more than ${v.maxMoveBps / 100} % from the vault's reference, day ${h.refDay ?? guardOf(v, P).refDay}'s close (${fmtTok(h.ref ?? guardOf(v, P).ref)} → ${fmtTok(h.value)}): it is priced by itself at ${new Date(h.until * 1000).toISOString()} (${Math.round(v.closeDelaySecs / 3600)} h after the proposal) unless rejected before`
    : `held (reason ${h.why})`;
  const cmd = (a) => `EVM_CHAIN=${CHAIN_KEY} node scripts/base-vault-init.mjs close ${a} ${sym} --vault ${vault} --admin-key <the admin's key file> --yes`;
  return { rec, alert: { title: `${title(sym)}: the ${vault} vault's close of day ${day} is held (${short ? "the pool's dispute window is below the floor" : rec.reason})`, body: `Value ${fmtTok(h.value)}: ${why}. Until then the vault neither prices its members' requests at it nor trades or enters there. If the close is real: ${cmd("ack")}. If it is wrong: ${cmd("reject")} (the pool's guardian may reject too). ${LOG_HINT}`, key: `vault-held-${CHAIN_KEY}-${vault}-${sym}-${day}-${short ? "window" : h.why}` } };
}
function heldAlert(v, P, day, h) {
  const { rec, alert } = heldNote(v, P, day, h);
  if (RUN.held.some((x) => x.vault === rec.vault && x.symbol === rec.symbol && x.day === day)) return;
  RUN.held.push(rec);
  if (alert) notify(alert.title, alert.body, alert.key, 360);
}

/** The (vault, pool) pairs: a stock vault's one pool, and each pool the stable vault lists. */
function slotsOf(S, P) {
  const out = [null, null];
  if (P.error) return out;
  const st = S.stable, sp = ok(st) ? st.pools.find((x) => low(x.perp) === low(P.pool.address)) : null;
  if (sp && !sp.removed) out[STABLE] = { kind: STABLE, V: st, P, tierIdx: sp.tier, pos: sp.position, exits: sp.exits, stockHeld: sp.stockHeld, loose: sp.stockHeld, pendingStock: 0n,
    m: { usdcDecimals: st.usdcDecimals, stockDecimals: sp.stockDecimals, valueScale: sp.valueScale, tradeBoundBps: st.tradeBoundBps }, name: `stable ${P.pool.symbol}` };
  else if (ok(st) === false && st) out[STABLE] = { kind: STABLE, error: st.error, P, name: `stable ${P.pool.symbol}` };
  const sv = P.stock;
  if (ok(sv)) out[STOCK] = { kind: STOCK, V: sv, P, tierIdx: sv.tier, pos: sv.position, exits: sv.exits, stockHeld: sv.stockHeld, loose: sv.ownStock, pendingStock: sv.pendingStock,
    m: { usdcDecimals: sv.usdcDecimals, stockDecimals: sv.stockDecimals, valueScale: sv.valueScale, tradeBoundBps: sv.tradeBoundBps }, name: `stock ${P.pool.symbol}` };
  else if (sv) out[STOCK] = { kind: STOCK, error: sv.error, P, name: `stock ${P.pool.symbol}` };
  return out;
}
/** The stable vault's slots in the pools the admin removed and did not abandon: what is left there is recovered. */
function removedSlots(S) {
  const st = S.stable;
  if (!ok(st)) return [];
  return (S.removed ?? []).filter((P) => !P.error).map((P) => {
    const sp = st.pools.find((x) => low(x.perp) === low(P.pool.address));
    return { kind: STABLE, V: st, P, sp, removed: true, tierIdx: sp.tier, pos: sp.position, exits: sp.exits, stockHeld: sp.stockHeld, loose: sp.stockHeld, pendingStock: 0n,
      m: { usdcDecimals: st.usdcDecimals, stockDecimals: sp.stockDecimals, valueScale: sp.valueScale, tradeBoundBps: st.tradeBoundBps }, name: `stable ${P.pool.symbol} (removed)` };
  });
}
const usdcOwnOf = (v) => v.usdcHeld - v.owedUsdc - v.pendingUsdc;   // signed

/** The pool's current day: the first scheduled day after the last processed one whose cutoff is still ahead. */
async function curDayOf(P, now) {
  const { st } = P;
  for (let d = Math.max(st.openEpoch, st.lastSettled + 1); d <= st.lastScheduled; d++) {
    const e = await P.ep(d);
    if (e.cutoff > now) return { day: d, cutoff: e.cutoff };
  }
  return null;
}
/** The pool's last day that settled with a value (skipped days carry none), and its cutoff. */
async function lastRealOf(P) {
  for (let d = P.st.lastSettled; d > 0 && d > P.st.lastSettled - 64; d--) { const e = await P.ep(d); if (e.state === State.Settled) return { day: d, cutoff: e.cutoff }; }
  return { day: 0, cutoff: 0 };
}

/** One vault's holdings in its pool's tier: the pool's own count of its shares and requests, its exits (queued, or
 *  filled and not brought home yet) and entries (position().unfilled). */
async function holdingsOf(slot, cur) {
  const { P } = slot, st = P.st, t = st.tiers[slot.tierIdx], vault = slot.V.address;
  const reads = [() => publicClient.readContract({ address: st.address, abi: perpAbi, functionName: "sharesOf", args: [vault, slot.tierIdx] })];
  if (cur) reads.push(() => publicClient.readContract({ address: st.address, abi: perpAbi, functionName: "requests", args: [vault, BigInt(cur.day), slot.tierIdx] }));
  const [sharesOf, req] = await withRetry(() => Promise.all(reads.map((f) => f())), 4, `${slot.name} holdings`);
  let queuedOut = 0n, unclaimed = 0n;
  for (const x of slot.exits) {
    const sd = await V.filledOn(x.day, P.ep);
    if (sd == null) { if (x.redGen === t.gen) queuedOut += x.red; continue; }
    const bt = (await V.readBatches(st.address, [[sd, slot.tierIdx, x.exempt ? 1 : 0]])).values().next().value;
    if (x.redGen === bt.gen && bt.redIn > 0n) unclaimed += (x.red * bt.tokensOut) / bt.redIn;
  }
  const outDay = req && Number(req[2]) === t.gen ? req[1] : 0n, inDay = req ? req[0] : 0n;
  return K.evmHoldings({ tier: t, sharesOf, queuedOut, outDay, unfilled: slot.pos.unfilled, inDay, unclaimed });
}

// ---------------------------------------------------------------- the desk's live price (one read per pool and run)
async function priceNow(P, now) {
  try {
    const { st } = P;
    if (!st.lastValue) return { value: null, why: "the pool has no settled close yet" };
    const lr = await lastRealOf(P);
    if (!lr.day) return { value: null, why: "the pool has no settled close yet" };
    const e = await P.ep(lr.day);
    if (e.value !== st.lastValue) return { value: null, why: `cannot tell which session the last close (day ${st.lastSettled}) is` };
    let t;
    const live = await Promise.race([liveOf(P.pool.symbol, CAL.dateOf(e.cutoff), now, CFG.liveMaxAgeSecs), new Promise((_, rej) => { t = setTimeout(() => rej(new Error("no answer within 15 s")), 15_000); })]).finally(() => clearTimeout(t));
    return K.deskValue({ lastValue: st.lastValue, live, wallNow: wallNow(), maxAgeSecs: CFG.liveMaxAgeSecs });
  } catch (e) { return { value: null, why: `no live price (${noUrl(e).slice(0, 140)})` }; }
}
const priceCache = () => { const memo = new Map(); return (P, now) => { const k = `${P.pool.address}:${P.st.lastValue}`; if (!memo.has(k)) memo.set(k, priceNow(P, now)); return memo.get(k); }; };

// ---------------------------------------------------------------- step 1: housekeeping
export async function housekeep(S, slot, keeper, b) {
  const { P } = slot, did = [];
  for (const x of slot.exits) {
    const sd = await V.filledOn(x.day, P.ep);
    if (sd == null) continue;
    const [r] = await V.readRequests(P.st.address, [[slot.V.address, x.day, slot.tierIdx]]);
    if (r.red === 0n) notify(`${title(P.pool.symbol)}: a ${NAMES[slot.kind]} vault exit was claimed outside the vault`, `Day ${x.day}: someone called the pool's claim for the vault's exit directly. Its tokens landed in the vault; perpClaim books them (nothing is lost), but look at who.`, `vault-stray-${CHAIN_KEY}-${P.pool.symbol}-${slot.kind}-${x.day}`, 360);
    const h = slot.kind === STOCK ? await ksend(b, keeper, slot.V.address, stockVaultAbi, "perpClaim", [BigInt(x.day)])
      : await ksend(b, keeper, STABLE_VAULT, stableVaultAbi, "perpClaim", [P.pool.address, BigInt(x.day)]);
    did.push(`brought its perp exit of day ${x.day} home${r.red === 0n ? " (claimed outside the vault: booked)" : ""} (${h})`);
  }
  return did;
}

// ---------------------------------------------------------------- step 2: close
export async function closeStock(S, slot, keeper, b) {
  const { P, V: v } = slot, st = P.st;
  if (!st.lastSettled) return null;
  // a key a later request joined (the vault had 4 open) is priced no earlier than that request's own day
  const due = v.openKeys.filter((k) => K.dueOf(k, v.days[k]) <= st.lastSettled).slice(0, MAX_PRICE);   // a close prices at most 32 keys
  if (!due.length) return null;
  const e = await P.ep(st.lastSettled);
  if (e.state !== State.Settled) return `${due.length} day(s) wait for the next settled close (day ${st.lastSettled} was skipped)`;
  const h = await holdOf(S, v, P, st.lastSettled);
  if (h.why) { heldAlert(v, P, st.lastSettled, h); return `close held: day ${st.lastSettled}'s close is ${holdText(h)}`; }
  if (v.position.unfilled !== 0n) return "close waits: an entry is not filled yet";
  if (v.exits.length) return `close waits: ${v.exits.length} exit(s) to bring home`;
  const n = K.navAtCloseStock({ usdcHeld: v.usdcHeld, stockHeld: v.stockHeld, tokLo: v.position.tokLo, tokHi: v.position.tokHi, pendingUsdc: v.pendingUsdc, pendingStock: v.pendingStock, owedUsdc: v.owedUsdc, value: st.lastValue, m: slot.m, totalShares: v.totalShares });
  if (n.insolvent) {
    RUN.insolvent.add(`stock ${P.pool.symbol}`);
    notify(`${title(P.pool.symbol)}: the stock vault is INSOLVENT at day ${st.lastSettled}`, `${n.insolvent}: closeDay refuses; members' requests wait. The admin's way out is the vault's topUp (admin key, Tokyo): USDC sent to ${v.address} any other way is ignored by its books.`, `vault-insolvent-${CHAIN_KEY}-${P.pool.symbol}-stock`, 360);
    return `insolvent (${n.insolvent}): close refused, alert sent`;
  }
  const sum = (f) => due.reduce((a, k) => a + (v.days[k]?.[f] ?? 0n), 0n);
  return `priced day(s) ${due.join(",")} at day ${st.lastSettled}'s close (NAV ${fmtUsd(n.nav)}, ${fmtUsd(sum("depUsdc"))} + ${fmtTok(sum("depStock"))} in, ${sum("redShares")} shares out) (${await closeSend(b, keeper, v, P, stockVaultAbi, "closeDay", [], st.lastSettled)})`;
}
/** A close sent; a CloseHeld the chain answers (the guard's state moved since the snapshot) is a held close, not a
 *  failure: alerted the same way. */
async function closeSend(b, keeper, v, P, abi, fn, args, day) {
  try { return await ksend(b, keeper, v.kind === V.STOCK ? v.address : STABLE_VAULT, abi, fn, args); }
  catch (e) {
    const m = String(e?.reason ?? "").match(/^CloseHeld\((0x[0-9a-fA-F]{40}), (\d+), (\d+), (\d+)\)/);
    if (!m) throw e;
    const HP = P ?? S_POOL(m[1]);
    if (HP) heldAlert(v, HP, day ?? HP.st?.lastSettled, { why: Number(m[2]), value: BigInt(m[3]), until: Number(m[4]) });
    return `not sent: the close is held (${K.HELD_REASONS[Number(m[2])] ?? m[2]})`;
  }
}
let S_POOL = () => null;
const MAX_PRICE = 32;   // the vaults' MAX_PRICE: the open keys one close prices at most
export async function closeStable(S, keeper, b) {
  const v = S.stable, cc = v.commonClose;
  if (!cc.ok || v.waiting.pool) return v.openKeys.length ? `sessions wait: ${waitText(S)}` : null;
  const due = v.openKeys.filter((k) => K.dueOf(k, v.days[k]) <= cc.S).slice(0, MAX_PRICE);   // the rest at the next run
  if (!due.length) return null;
  const parts = [];
  for (const sp of v.pools) {
    if (sp.removed) continue;
    if (sp.position.unfilled !== 0n) return "close waits: an entry is not filled yet";
    if (sp.exits.length) return `close waits: ${sp.exits.length} exit(s) to bring home`;
    const P = S.pools.find((x) => low(x.pool.address) === low(sp.perp));
    if (!P?.st) return "close waits: a pool could not be read";
    parts.push({ stockHeld: sp.stockHeld, tokLo: sp.position.tokLo, tokHi: sp.position.tokHi, value: P.st.lastValue, m: { usdcDecimals: v.usdcDecimals, stockDecimals: sp.stockDecimals, valueScale: sp.valueScale }, removed: false });
  }
  const n = K.navAtCloseStable({ usdcHeld: v.usdcHeld, pools: parts, pendingUsdc: v.pendingUsdc, owedUsdc: v.owedUsdc, totalShares: v.totalShares });
  if (n.insolvent) {
    RUN.insolvent.add("stable");
    notify(`${title()}: the stable vault is INSOLVENT at the ${new Date(cc.S * 1000).toISOString()} close`, `${n.insolvent}: closeSession refuses; members' requests wait. The admin's way out is the vault's topUp (admin key, Tokyo).`, `vault-insolvent-${CHAIN_KEY}-stable`, 360);
    return `insolvent (${n.insolvent}): close refused, alert sent`;
  }
  S_POOL = (addr) => S.pools.find((x) => low(x.pool.address) === low(addr)) ?? null;
  return `priced session(s) ${due.map((k) => new Date(k * 1000).toISOString().slice(0, 16)).join(",")} at the common close (NAV ${fmtUsd(n.nav)}) (${await closeSend(b, keeper, v, null, stableVaultAbi, "closeSession", [], null)})`;
}

// ---------------------------------------------------------------- step 3: trades (outside the gap)
const tradeLine = (q, pv) => `${q.buy ? "bought" : "sold"} ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)} at the live price (${pv.movePct >= 0 ? "+" : ""}${pv.movePct}% on the last close)`;
/** A quote fitted under the turnover room `left` (USDC) and `short` = USDC it is short of for its members (exempt). One
 *  alert per vault, pool and perp day when what it needed did not fit. */
function fitCap(slot, t, left, short, lastValue, { alert = true } = {}) {
  const tol = K.unitTolerance(lastValue, slot.m, slot.m.tradeBoundBps);
  const f = K.fitTurnover(t.q, left, K.maxB(short, 0n), t.pv.value, slot.m, 1n, tol);
  if (!f.capped) return t;
  const v = slot.V, why = `the desk-trade limit (turnover cap: ${v.turnoverBps / 100}% of its value now a day + ${fmtUsd(v.flowLeft)} carried from priced deposits net of withdrawals) leaves ${fmtUsd(left)}`;
  const fix = short > 0n && f.q && f.q.usdc < short ? `Members are owed ${fmtUsd(short)} more than its USDC and the sale does not cover it: the admin's topUp of the difference pays them now.`
    : "The contract enforces the limit; raise it with the vault's configure(8, bps) (admin) only if this is expected.";
  if (alert) notify(`${title(slot.P.pool.symbol)}: the ${NAMES[slot.kind]} vault's trade does not fit the day's limit`, `It needed to ${t.q.buy ? "buy" : "sell"} ${fmtTok(t.q.stock)} for ${fmtUsd(t.q.usdc)}; ${why}${f.q ? `: it trades ${fmtTok(f.q.stock)} for ${fmtUsd(f.q.usdc)} now and the rest after the next close` : ": it waits for the next close"}. ${fix} ${LOG_HINT}`, `vault-turnover-${CHAIN_KEY}-${slot.P.pool.symbol}-${slot.kind}-${slot.P.st.lastSettled}`, 1440);
  return f.q ? { q: f.q, pv: t.pv, capped: why } : { why };
}
async function quote(want, slot, price, now) {
  // a removed pool chains.json no longer names has no symbol to quote live: the desk takes it at its last close
  const pv = slot.P.pool.noPrice ? { value: slot.P.st.lastValue, movePct: 0 } : await price(slot.P, now);
  if (!pv.value) return { why: pv.why, noPrice: true };
  const q = want.buy ? K.buyForUsdc(want.usdc, pv.value, slot.m, CFG.minTokens) : K.sellQuote(want.stock, pv.value, slot.m, 1n);
  if (!q) return { why: "dust" };
  const note = K.boundNote(q, slot.m, slot.P.st.lastValue, pv.movePct);
  return note ? { why: note } : { q, pv };
}
/** Sends a desk trade: the stock vault's `trade` (the desk sends it with the keeper's Trade authorization) or the
 *  stable vault's `deskSell` (the desk alone). Checked against the contract's price bound first. */
async function sendTrade(slot, q, keeper, desk, b) {
  const { P } = slot, st = await V.readPool(P.pool);
  if (!K.withinBound(q, slot.m, st.lastValue)) throw new Error(`desk quote out of the contract's bound: ${JSON.stringify(strs(q))}`);
  await deskCan(desk, { usdc: USDC, stock: P.pool.token }, deskPays(q));
  const vault = slot.kind === STOCK ? slot.V.address : STABLE_VAULT;
  const approve = (token, need) => approveExact(b, desk, token, vault, need).catch((e) => { throw new Error(`the desk's approval failed: ${noUrl(e)}`); });
  if (q.buy) await approve(P.pool.token, q.stock); else await approve(USDC, q.usdc);
  if (slot.kind === STABLE) {
    if (q.buy) throw new Error("the stable vault buys only with hedgeBuy");
    return ksend(b, desk, STABLE_VAULT, stableVaultAbi, "deskSell", [P.pool.address, q.stock, q.usdc]);
  }
  const amountIn = q.buy ? q.usdc : q.stock, amountOut = q.buy ? q.stock : q.usdc;
  const a = await authorize(keeper, "stock", vault, "Trade", { buyStock: q.buy, amountIn, amountOut }, await chainNow(), CFG.authSecs);
  return ksend(b, desk, vault, stockVaultAbi, "trade", [q.buy, amountIn, amountOut, a.nonce, a.deadline, a.sig]);
}

export async function tradeSlot(S, slot, keeper, desk, price, b, room) {
  const { P } = slot, v = slot.V;
  if (!P.st.lastValue) return null;
  // the contract refuses a desk trade at a held close (§3b): no trade until it is released, acked or the next close
  const hold = await holdOf(S, v, P, tradeDayOf(P));
  if (hold.why) { heldAlert(v, P, tradeDayOf(P), hold); return `no trade: day ${tradeDayOf(P)}'s close is held (${holdText(hold)})`; }
  const usdcOwn = usdcOwnOf(v);
  let want;
  if (slot.kind === STABLE) want = slot.loose > 0n ? { buy: false, stock: slot.loose } : null;
  else {
    const h = await holdingsOf(slot, null);
    want = K.stockRebalance({ usdcOwn, looseStock: slot.loose, inPool: h.now + h.queuedIn + h.unclaimed, value: P.st.lastValue, m: slot.m, bandBps: CFG.bandBps, minTokens: CFG.minTokens });
  }
  const stall = RUN.dataRoot ? path.join(dataDir(RUN.dataRoot), "desk-noprice.json") : null, stallName = `${NAMES[slot.kind]}-${P.pool.symbol}`;
  if (!want) { if (stall) clearNoPrice(stall, stallName); return usdcOwn < 0n && slot.kind === STOCK ? `members are owed ${fmtUsd(-usdcOwn)} more than its USDC and it has no loose stock: the next gap frees it` : null; }
  const band = `${Number(CFG.bandBps) / 100}% of its NAV`;
  const what = slot.kind === STABLE ? `sell its ${fmtTok(slot.loose)} loose ${P.pool.tokenSymbol} (the stable vault holds none)`
    : want.buy ? `buy stock with ${fmtUsd(want.usdc)} (half/half: its USDC is ahead of its stock by more than ${band})`
    : `sell ${fmtTok(want.stock)} loose stock (${usdcOwn < 0n ? `members are owed ${fmtUsd(-usdcOwn)} more than its USDC` : `half/half: its stock is ahead of its USDC by more than ${band}`})`;
  // a removed pool (fix review K7): never sold at a weeks-old close, never retried in a loop out of the bound — the
  // admin decides (list it in chains.json again for a live price, or abandonPool), with one alert a day
  if (slot.removed && P.pool.noPrice) {
    notify(`${title(P.pool.symbol)}: the removed pool's stock waits for the admin`, `The stable vault holds ${fmtTok(slot.loose)} stock of the removed pool ${P.pool.address}, which chains.json no longer names: the desk has no live price for it, and its last close (day ${P.st.lastSettled}, ${fmtTok(P.st.lastValue)}) may be weeks old, so it does not buy the stock back by itself. Either list the pool in chains.json again (as a retired pool: its symbol gives the desk a live price; deploy the config), or the admin writes it off: abandonPool(${P.pool.address}) on the stable vault. Deposits into the stable vault stay refused until one of the two. ${LOG_HINT}`, `vault-removed-noprice-${CHAIN_KEY}-${low(P.pool.address)}`, 1440);
    return `no sale of the removed pool's ${fmtTok(slot.loose)} stock: no live price (chains.json does not name the pool): waits for the admin`;
  }
  let t = await quote(want, slot, price, S.now);
  if (slot.removed && !t.q && !t.noPrice && t.why !== "dust") {
    notify(`${title(P.pool.symbol)}: the removed pool's stock cannot be sold within the vault's bound`, `The stable vault holds ${fmtTok(slot.loose)} stock of the removed pool ${P.pool.address}; the desk cannot buy it back: ${t.why} (the pool's last close: day ${P.st.lastSettled}, ${fmtTok(P.st.lastValue)}). The keeper tries again each run and sells as soon as a quote fits; if it never does (the pool is no longer settled, or the price is gone), the admin decides: abandonPool(${P.pool.address}) on the stable vault writes it off and reopens deposits. ${LOG_HINT}`, `vault-removed-bound-${CHAIN_KEY}-${low(P.pool.address)}`, 1440);
    return `no sale of the removed pool's ${fmtTok(slot.loose)} stock: ${t.why}: waits (alerted)`;
  }
  if (stall && usdcOwn < 0n && t.noPrice) await watchNoPrice(stall, stallName, { now: wallNow(), title: `${title(P.pool.symbol)}: members who left wait on a desk sale with no confirmed price`, owed: fmtUsd(-usdcOwn), why: t.why, key: `vault-desk-noprice-${CHAIN_KEY}-${P.pool.symbol}-${slot.kind}` });
  else if (stall) clearNoPrice(stall, stallName);
  if (t.q) t = fitCap(slot, t, room.left, -usdcOwn, P.st.lastValue);
  if (!t.q) {
    if (t.why === "dust") return null;
    if (usdcOwn < 0n) throw new Error(`would ${what} but cannot: ${t.why}`);
    return `would ${what}, but ${t.why}: not now`;
  }
  const h = await sendTrade(slot, t.q, keeper, desk, b);
  room.left = K.maxB(room.left - K.countedOf(t.q, K.maxB(-usdcOwn, 0n), K.unitTolerance(P.st.lastValue, slot.m, slot.m.tradeBoundBps)), 0n);
  return `${tradeLine(t.q, t.pv)} to ${what} (${h})`;
}

// ---------------------------------------------------------------- step 4: streaks
const streakFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-streaks.json");
export function loadStreaks(dataRoot) {
  try { const s = JSON.parse(fs.readFileSync(streakFile(dataRoot), "utf8")); if (low(s.stable) === low(STABLE_VAULT) && s.pools) return s; } catch {}
  return { stable: STABLE_VAULT, pools: {} };
}
async function updateStreaks(S, all, dataRoot) {
  for (const P of S.pools) {
    if (P.error) continue;
    // counted at another entry threshold (a network's settings changed, or a record from before they were kept): from
    // the latest settled close again (strategy.streakFrom)
    const k = low(P.pool.address), stored = all.pools[k], prev = K.streakFrom(stored, CFG) ?? { day: 0, long: 0, short: 0 };
    if (P.st.lastSettled <= prev.day) continue;
    const slots = slotsOf(S, P);
    if (slots.some((x) => x?.error)) continue;   // others need both vaults' holdings: next run
    const from = Math.max(prev.day + 1, P.st.lastSettled - 70);
    const eps = await P.ep.many(range(from, P.st.lastSettled));
    const settledDays = eps.filter((e) => e?.state === State.Settled).map((e) => e.day);
    const hs = await Promise.all(slots.map((x) => (x ? holdingsOf(x, null) : null)));
    const { long, short } = K.othersSettled(P.st, slots.map((x, i) => x && { tier: x.tierIdx, now: hs[i].now }).filter(Boolean));
    const next = { ...K.updateStreaks(prev, { lastSettled: P.st.lastSettled, settledDays, L: long, S: short }, CFG), enterBps: Number(CFG.enterBps), r: K.ratio(long, short), at: S.now };
    all.pools[k] = next;
    const again = stored && prev !== stored ? ` — counted again from this close at ${Number(CFG.enterBps) / 100}% (the record was counted at ${stored.enterBps != null ? `${stored.enterBps / 100}%` : "an earlier threshold"})` : "";
    log(P.pool.symbol, `streaks after day ${P.st.lastSettled}: longs ahead ${next.long}, shorts ahead ${next.short} (r ${(next.r * 100).toFixed(1)}%)${again}`);
  }
  writeAtomic(streakFile(dataRoot), JSON.stringify(all));
  return all;
}

// ---------------------------------------------------------------- step 4b: what each close earned the vaults
// As on Solana: the chain keeps no per-close record of a vault's funding and fees, so the keeper writes down each pool
// as it stands before its next close and, once that close has settled, replays it (strategy.settleBreakdown, a port of
// the pool's settlement) with the day's filled queue read back from the pool's batches; a close the keeper did not see
// the pool before is listed without numbers. The stable vault's rows are per session (cutoff), one part per pool.
const historyFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-history.json");
const HISTORY_MAX = 400;
const toBig = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : v]));
export function loadHistory(dataRoot) {
  try { const h = JSON.parse(fs.readFileSync(historyFile(dataRoot), "utf8")); if (low(h.stable) === low(STABLE_VAULT) && Array.isArray(h.closes)) return h; } catch {}
  return { stable: STABLE_VAULT, closes: [], stock: {}, record: {} };
}
async function updateHistory(S, dataRoot) {
  const h = loadHistory(dataRoot);
  for (const P of S.pools) {
    if (P.error) continue;
    const slots = slotsOf(S, P);
    if (slots.some((x) => x?.error)) continue;
    const k = low(P.pool.address), sym = P.pool.symbol, rec = h.record[k], st = P.st;
    const stockH = (h.stock[sym] ??= { vault: P.pool.stockVault, pool: P.pool.address, closes: [] });
    if (rec && st.lastSettled > rec.lastSettled) {
      const eps = (await P.ep.many(range(rec.lastSettled + 1, st.lastSettled))).filter((e) => e?.state === State.Settled);
      for (const e of eps) {
        const tiers = rec.tiers.map(toBig);
        let parts = { stable: null, stock: null }, note = null, prevValue = null;
        if (eps.length === 1) {
          const triples = []; tiers.forEach((t, i) => triples.push([e.day, i, 0], [e.day, i, 1]));
          const bs = await V.readBatches(st.address, triples);
          const cancelFee = await withRetry(() => publicClient.readContract({ address: st.address, abi: perpAbi, functionName: "cancelFees", args: [BigInt(e.day)] }), 4, "cancelFees");
          const day = { cancelFee, redGen: tiers.map((t, i) => bs.get(`${e.day}:${i}:0`).gen), redQueued: tiers.map((t, i) => [bs.get(`${e.day}:${i}:0`).redIn, bs.get(`${e.day}:${i}:1`).redIn]),
            batches: tiers.map((t, i) => [{ depIn: bs.get(`${e.day}:${i}:0`).depIn }, { depIn: bs.get(`${e.day}:${i}:1`).depIn }]) };
          const br = K.settleBreakdown({ tiers, prev: BigInt(rec.lastValue), value: e.value, fundingBps: rec.fundingBps, feeBps: rec.feeBps, day });
          prevValue = rec.lastValue;
          for (const rv of rec.vaults.map(toBig)) {
            const t = tiers[Number(rv.tier)], m = { usdcDecimals: Number(rv.usdcDecimals), stockDecimals: Number(rv.stockDecimals), valueScale: rv.valueScale };
            parts[rv.kind] = strs({ inPool: K.sharesToTokens(rv.shares, t), ...K.vaultCloseShare({ breakdown: br, tier: Number(rv.tier), tierShares: t.shares, vaultShares: rv.shares, treasury: rv.treasury == null ? rv.kind === "stable" : rv.treasury === true || rv.treasury === "true", value: e.value, m }) });   // a record from before 2026-12-04 has no flag: the stable vault was the treasury then
          }
        } else note = "the keeper did not see the pool before this close";
        const date = CAL.dateOf(e.cutoff);
        const sv = slots[STOCK]?.V;
        stockH.closes.push({ day: e.day, key: e.cutoff, date, value: e.value.toString(), prevValue, ...(parts.stock ?? {}), ...(note ? { note } : {}), ...(sv ? { navUsd: sv.navNow.toString(), totalShares: sv.totalShares.toString() } : {}) });
        let row = h.closes.find((r) => r.key === e.cutoff);
        if (!row) { row = { key: e.cutoff, date, pools: {} }; h.closes.push(row); h.closes.sort((a, b) => a.key - b.key); }
        row.pools[sym] = { day: e.day, value: e.value.toString(), prevValue, ...(parts.stable ?? { note: note ?? "the stable vault was not in this pool" }) };
        for (const f of ["priceUsd", "fundingUsd", "feesUsd"]) row[f] = Object.values(row.pools).reduce((a, p) => a + BigInt(p[f] ?? 0), 0n).toString();
        if (ok(S.stable)) { row.navUsd = S.stable.navNow.toString(); row.totalShares = S.stable.totalShares.toString(); }
        log(sym, `history: day ${e.day} ${["stable", "stock"].map((n) => parts[n] && `${n} in ${fmtTok(parts[n].inPool)} funding ${fmtTok(parts[n].fundingTokens)} fees ${fmtTok(parts[n].feeTokens)} price ${fmtTok(parts[n].priceTokens)}`).filter(Boolean).join(", ") || note || "no vault in the pool"}`);
      }
      if (stockH.closes.length > HISTORY_MAX) stockH.closes.splice(0, stockH.closes.length - HISTORY_MAX);
    }
    // the pool as it stands now is the "before" of its next close
    const vaults = [];
    for (const x of slots) {
      if (!x) continue;
      const hv = await holdingsOf(x, null);
      // the pool's fees are this vault's only where it is the pool's treasury (the platform is, since the vaults went
      // fee-free by being listed: a vault is credited fees in its history only if it really receives them)
      vaults.push(strs({ kind: NAMES[x.kind], tier: x.tierIdx, shares: hv.heldShares + hv.queuedOutShares, usdcDecimals: x.m.usdcDecimals, stockDecimals: x.m.stockDecimals, valueScale: x.m.valueScale, treasury: !!x.V?.address && low(String(st.treasury)) === low(x.V.address) }));
    }
    h.record[k] = { lastSettled: st.lastSettled, lastValue: st.lastValue.toString(), fundingBps: st.fundingBps, feeBps: st.feeBps, tiers: st.tiers.map((t) => strs({ c: t.c, isLong: t.isLong, gen: t.gen, held: t.held, shares: t.shares })), vaults };
  }
  if (h.closes.length > HISTORY_MAX) h.closes.splice(0, h.closes.length - HISTORY_MAX);
  writeAtomic(historyFile(dataRoot), JSON.stringify(h));
}

// ---------------------------------------------------------------- step 5: the plan
const ADDS = new Set(["enter", "top-up"]), MOVES = new Set(["enter", "top-up", "reduce", "exit"]);
const exitIndexFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-exit-index.json");
/** The exits of every pool's queue (queue.mjs): Map(pool → [{ tier, red, redGen }]). In a gap the index must be
 *  current (the final queue); otherwise a stale one is used and said. */
async function queuedExits(S, dataRoot, { mustBeFresh }) {
  const ps = [];
  for (const P of S.pools) { if (P.error) continue; const lr = await lastRealOf(P); ps.push({ address: P.pool.address, deployBlock: P.pool.deployBlock, lastReal: lr.day, lastRealCutoff: lr.cutoff }); }
  let idx, stale = null;
  if (dataRoot) {
    try { idx = await within("exit index", mustBeFresh ? 20 : 15, () => updateIndex(exitIndexFile(dataRoot), ps)); }
    catch (e) { if (mustBeFresh) throw new Error(`the pools' exit queue could not be read (${noUrl(e)}): the gap's decisions wait for the next run`); stale = noUrl(e); idx = lastIndex(exitIndexFile(dataRoot), ps); }
  } else idx = new Map(ps.map((p) => [low(p.address), []]));
  const out = new Map();
  for (const P of S.pools) {
    if (P.error) continue;
    const keys = idx.get(low(P.pool.address)) ?? [];
    const rs = keys.length ? await V.readRequests(P.st.address, keys) : [];
    out.set(low(P.pool.address), keys.map(([u, d, t], i) => ({ user: u, day: d, tier: t, red: rs[i].red, redGen: rs[i].redGen })));
  }
  return { exits: out, stale };
}

/** Why a vault's perp requests for `cur` would be refused (EarlierDayOpen): an open key before it that a close could
 *  price right now. Stock vault: keys are perp days, priceable when the pool's last processed day is a settlement
 *  (skipRun 0). Stable vault: keys are cutoffs, priceable at the common close. */
const blockedOf = async (S, slot, cur) => {
  const v = slot.V, st = slot.P.st;
  if (slot.kind === STOCK) {
    // priceable now: the pool's last processed day is a settlement the guard does not hold (a held close blocks nothing)
    const priceable = st.lastSettled > 0 && st.skipRun === 0 && !(await holdOf(S, v, slot.P, st.lastSettled)).why;
    const ks = priceable ? v.openKeys.filter((k) => k < cur.day && K.dueOf(k, v.days[k]) <= st.lastSettled) : [];
    return ks.length ? `day ${ks.join(",")} of the vault is not priced yet` : null;
  }
  const ks = v.commonClose.ok && !v.waiting.pool ? v.openKeys.filter((k) => k < cur.cutoff && K.dueOf(k, v.days[k]) <= v.commonClose.S) : [];
  return ks.length ? `the session(s) of ${ks.map((k) => new Date(k * 1000).toISOString().slice(0, 16)).join(",")} are not priced yet` : null;
};

/**
 * The plan for every pool's current day (pure given the reads): its queue, others, streaks and both vaults' decisions.
 * `prices` (in a gap) = Map(pool → the desk's price now): the stable vault's purchases are sized at it and, without one
 * (or beyond the contract's bound), it does not buy in that pool — its decision says why. The stable vault's pools are
 * decided by r (largest first) out of one shared room: what the members who stay keep less its reserve, its own USDC
 * and its turnover room.
 */
export async function planAll(S, streaks, exits, { prices = null } = {}) {
  const stable = ok(S.stable) ? S.stable : null;
  const rows = [];
  for (const P of S.pools) {
    if (P.error) continue;
    let cur = null;
    try { cur = await curDayOf(P, S.now); } catch (e) { log(P.pool.symbol, `no plan for this pool: its days cannot be read (${noUrl(e)})`); continue; }
    if (!cur) continue;
    const st = P.st, slots = slotsOf(S, P);
    const ds = range(st.lastSettled + 1, cur.day), triples = [];
    for (const d of ds) st.tiers.forEach((t, i) => triples.push([d, i, 0], [d, i, 1]));
    const bs = triples.length ? await V.readBatches(st.address, triples) : new Map();
    const queue = K.queueOfEvm(st.tiers, triples.map(([d, i, b]) => ({ i, depIn: bs.get(`${d}:${i}:${b}`).depIn })), exits.get(low(P.pool.address)) ?? []);
    const hs = await Promise.all(slots.map((x) => (ok(x) ? holdingsOf(x, cur) : null)));
    const others = K.othersAfterQueue(st, queue, slots.map((x, i) => ok(x) && { tier: x.tierIdx, after: hs[i].after }).filter(Boolean));
    // (a record counted at another entry threshold drives nothing: `plan` reads the streaks without counting them)
    rows.push({ P, cur, slots, hs, others, L: others.long, S: others.short, value: st.lastValue, streak: K.streakFrom(streaks.pools[low(P.pool.address)], CFG) ?? { long: 0, short: 0 }, queue, dec: [null, null], fin: [null, null] });
  }
  // the stable vault's shared NAV, the leavers at this session and its room
  let shared = null;
  if (stable) {
    let nav = usdcOwnOf(stable);
    for (const R of rows) { const x = R.slots[STABLE]; if (ok(x)) { const h = R.hs[STABLE]; nav += K.usdOf(x.loose + h.now + h.queuedIn + h.unclaimed, R.value, x.m); } }
    const key = rows.length ? Math.min(...rows.map((R) => R.cur.cutoff)) : 0;
    const due = stable.openKeys.filter((k) => K.dueOf(k, stable.days[k]) <= key).map((k) => stable.days[k]).filter(Boolean);
    // deposits of the sessions open when a pool holding the vault's assets was removed are paid back, not taken in
    const red = due.reduce((a, x) => a + x.redShares, 0n), depUsdc = stable.openKeys.filter((k) => K.dueOf(k, stable.days[k]) <= key && k > stable.refundThrough).reduce((a, k) => a + stable.days[k].depUsdc, 0n);
    shared = { nav, red, depUsdc, key, ts: stable.totalShares, usdcOwn: usdcOwnOf(stable), buyLeft: K.minB(K.maxB(usdcOwnOf(stable), 0n), stable.turnoverRoom), notes: [] };
  }
  for (const R of rows) {
    const { P, slots, hs, value } = R;
    for (const k of [STABLE, STOCK]) {
      const x = slots[k]; if (!ok(x)) continue;
      const h = hs[k], t = P.st.tiers[x.tierIdx];
      const capValue = k === STABLE && prices?.get(P.pool.address)?.value ? prices.get(P.pool.address).value : value;
      if (k === STOCK) {
        const v = x.V, usdcOwn = usdcOwnOf(v), inPool = h.now + h.queuedIn + h.unclaimed;
        const nav = K.navNowOf({ usdcOwn, stockHeld: v.stockHeld, pendingStock: v.pendingStock, inPool, value, m: x.m });
        const due = v.openKeys.filter((d) => K.dueOf(d, v.days[d]) <= R.cur.day).map((d) => v.days[d]).filter(Boolean);
        const dueIn = v.openKeys.filter((d) => K.dueOf(d, v.days[d]) <= R.cur.day && d > v.refundThrough).map((d) => v.days[d]).filter(Boolean);
        const red = due.reduce((a, d) => a + d.redShares, 0n);
        const cap = K.stockCap({ usdcOwn, stockOwn: x.loose + inPool, redShares: red, totalShares: v.totalShares, value, m: x.m });
        const floor = K.withdrawFloor({ kind: STOCK, usdcOwn, navUsd: nav, redShares: red, totalShares: v.totalShares, heldShares: h.heldShares + h.reqOutShares, reserveBps: CFG.reserveBps });
        R.fin[k] = { usdcOwn, loose: x.loose, inPool, nav, red, depUsdc: dueIn.reduce((a, d) => a + d.depUsdc, 0n), depStock: dueIn.reduce((a, d) => a + d.depStock, 0n), cap, floor, free: K.sharesToTokens(floor, t), inMin: K.inMinOf(nav, value, x.m, CFG), blocked: await blockedOf(S, x, R.cur), capValue, held: await holdOf(S, x.V, P, tradeDayOf(P)) };
      } else {
        const floor = K.withdrawFloor({ kind: STABLE, usdcOwn: shared.usdcOwn, navUsd: shared.nav, redShares: shared.red, totalShares: shared.ts, heldShares: h.heldShares + h.reqOutShares, reserveBps: CFG.reserveBps });
        R.fin[k] = { usdcOwn: shared.usdcOwn, loose: x.loose, inPool: h.now + h.queuedIn + h.unclaimed, nav: shared.nav, red: shared.red, depUsdc: shared.depUsdc, depStock: 0n, floor, free: K.sharesToTokens(floor, t), inMin: K.inMinOf(shared.nav, value, x.m, CFG), blocked: await blockedOf(S, x, R.cur), capValue, held: await holdOf(S, x.V, P, tradeDayOf(P)) };
      }
    }
  }
  if (shared) {
    const holdUsd = rows.map((R) => (R.fin[STABLE] ? K.usdOf(K.maxB(R.hs[STABLE].base - R.fin[STABLE].free, 0n), R.fin[STABLE].capValue, R.slots[STABLE].m) : 0n));
    Object.assign(shared, K.stableShared({ navUsd: shared.nav, redShares: shared.red, totalShares: shared.ts, reserveBps: CFG.reserveBps, holdUsd }));
  }
  // decide: the pools by the longs' lead (the stable vault fills the most crowded first), and in each pool the vault
  // that is in first (its exit may free the way for the other)
  for (const R of K.stableOrder(rows)) {
    const { P, slots, hs } = R, base = (k) => hs[k]?.base ?? 0n;
    const isIn = (k, t) => !!R.fin[k] && t >= R.fin[k].inMin;
    const order = K.decideOrder(isIn(STABLE, base(STABLE)) ? 1n : 0n, isIn(STOCK, base(STOCK)) ? 1n : 0n, 1n);
    for (const k of order) {
      const x = slots[k]; if (!ok(x)) continue;
      const o = 1 - k, ox = slots[o], f = R.fin[k];
      const otherOut = !ox || !isIn(o, R.dec[o] ? R.dec[o].target : base(o));
      if (k === STABLE) {
        const hold = K.maxB(base(k) - f.free, 0n);
        f.cap = K.stableCapOf({ hold, keepUsd: shared.keepUsd, heldUsd: shared.held, room: shared.room, value: f.capValue, m: x.m });
      }
      let d = K.decide({ kind: k, L: R.L, S: R.S, streak: R.streak, base: base(k), cap: f.cap, otherOut, c: P.st.tiers[x.tierIdx].c, leaving: f.red > 0n, free: f.free, inMin: f.inMin, cfg: CFG });
      const keepAdds = (why) => {
        const t = base(k) + K.minB(d.target - base(k), hs[k].reqIn + K.maxB(f.loose, 0n));
        return t - base(k) >= CFG.minTokens ? { ...d, target: t, amount: t - base(k), reason: `${d.reason} — but ${why}: only ${fmtTok(t - base(k))} (what it has)`, held: why }
          : { action: "wait", target: base(k), amount: 0n, reason: `${d.reason} — but ${why}: it does not enter at this close`, held: why };
      };
      if (ox?.error && ADDS.has(d.action)) d = keepAdds("the other vault could not be read");
      // a held close (§3b): the contract refuses an entry sized at it (the 1x guard) and a purchase priced at it
      if (f.held?.why && ADDS.has(d.action)) { heldAlert(x.V, P, tradeDayOf(P), f.held); d = { action: "wait", target: base(k), amount: 0n, reason: `${d.reason} — but day ${tradeDayOf(P)}'s close is held (${holdText(f.held)}): it does not add at this close` }; }
      if (k === STABLE && ADDS.has(d.action) && prices) {
        const buy = d.target - base(k) - hs[k].reqIn - K.maxB(f.loose, 0n);
        if (buy >= CFG.minTokens) {
          const pv = prices.get(P.pool.address);
          const why = !pv?.value ? pv?.why ?? "no desk price" : K.boundNote(K.buyQuote(buy, pv.value, x.m, 1n), x.m, R.value, pv.movePct);
          if (why) d = keepAdds(`${why}, so it does not buy in this gap`);
          else {
            const q = K.buyQuote(buy, pv.value, x.m, 1n);
            if (q && q.usdc > shared.buyLeft) {
              const fits = K.buyForUsdc(shared.buyLeft, pv.value, x.m, 1n)?.stock ?? 0n, t = d.target - (buy - fits);
              const why2 = `its USDC and the desk-trade limit (${S.stable.turnoverBps / 100}% of its value a day + what deposits carry) leave ${fmtUsd(shared.buyLeft)} for every pool's purchases (it needs ${fmtUsd(q.usdc)})`;
              d = t - base(k) >= CFG.minTokens ? { ...d, target: t, amount: t - base(k), reason: `${d.reason} — but ${why2}: buys ${fmtTok(fits)} only`, held: why2 }
                : { action: "wait", target: base(k), amount: 0n, reason: `${d.reason} — but ${why2}: it does not enter at this close`, held: why2 };
            }
            const bought = d.target - base(k) - hs[k].reqIn - K.maxB(f.loose, 0n);
            if (bought > 0n) shared.buyLeft = K.maxB(shared.buyLeft - (K.buyQuote(bought, pv.value, x.m, 1n)?.usdc ?? 0n), 0n);
          }
        }
      }
      // an entry the shared room leaves nothing for is no entry: the pools with a larger r took it
      if (k === STABLE && ADDS.has(d.action) && d.target - base(k) < CFG.minTokens && !d.held) d = { action: base(k) >= f.inMin ? "hold" : "stay-out", target: base(k), amount: 0n, reason: `${d.reason.split(":")[0]}, but the pools where longs are further ahead took the vault's room (one NAV for every pool, the most crowded first)` };
      if (k === STABLE && d.target > base(k)) shared.room -= K.usdOf(d.target - base(k), f.capValue, x.m);
      R.dec[k] = d;
    }
  }
  return { rows, shared, prices };
}

function planJson(S, plan, final, done) {
  const st = S.stable, pools = [];
  let stableExpUsd = 0, stableNavAfter = 0;
  for (const R of plan.rows) {
    const { P, slots, hs, fin, dec, value } = R;
    const after = (k) => (!dec[k] ? 0n : final[low(P.pool.address)] ? hs[k].after : dec[k].action === "stay-out" || dec[k].action === "wait" ? hs[k].base : dec[k].target);
    const c = (k) => BigInt(P.st.tiers[slots[k]?.tierIdx ?? 0].c);
    const fc = K.forecast({ long: R.L + (ok(slots[STOCK]) ? c(STOCK) * after(STOCK) : 0n), short: R.S + (ok(slots[STABLE]) ? c(STABLE) * after(STABLE) : 0n), fundingBps: P.st.fundingBps });
    const amountOf = (k) => (final[low(P.pool.address)] && done?.get(P.pool.address)?.[k] != null ? done.get(P.pool.address)[k] : dec[k].amount);
    const reasonOf = (k) => (fin[k].blocked && !["stay-out", "wait", "hold"].includes(dec[k].action) ? `${dec[k].reason} — but ${fin[k].blocked}: it cannot act this close` : dec[k].reason);
    let stockView = null;
    if (ok(slots[STOCK]) && dec[STOCK]) {
      const f = fin[STOCK], ts = slots[STOCK].V.totalShares, keep = (x) => (ts > 0n ? (x * (ts - f.red)) / ts : 0n);
      const depUsd = f.depUsdc + K.usdOf(f.depStock, value, slots[STOCK].m), navAfter = keep(f.nav) + depUsd;
      const stockAfter = keep(f.loose + f.inPool) + K.tokensOfUsd(depUsd / 2n, value, slots[STOCK].m), inPoolAfter = after(STOCK);
      stockView = { vault: slots[STOCK].V.address, inPool: hs[STOCK].base.toString(), action: dec[STOCK].action, amount: amountOf(STOCK).toString(), reason: reasonOf(STOCK), navUsd: f.nav.toString(),
        exposure: K.exposureOf({ kind: STOCK, loose: stockAfter > inPoolAfter ? stockAfter - inPoolAfter : 0n, inPool: inPoolAfter, matched: fc.matchedLong, value, m: slots[STOCK].m, nav: navAfter }) };
    }
    let stableView = null;
    if (ok(slots[STABLE]) && dec[STABLE]) {
      stableView = { inPool: hs[STABLE].base.toString(), action: dec[STABLE].action, amount: amountOf(STABLE).toString(), reason: reasonOf(STABLE) };
      stableExpUsd += Number(K.usdOf(after(STABLE), value, slots[STABLE].m)) * (1 - fc.matchedShort) + Number(K.usdOf(fin[STABLE].loose, value, slots[STABLE].m));
    }
    pools.push({ symbol: P.pool.symbol, pool: P.pool.address, day: R.cur.day, userCutoff: R.cur.cutoff - P.st.userLeadSecs, cutoff: R.cur.cutoff, final: !!final[low(P.pool.address)], value: value.toString(),
      tiers: R.others.tiers.map((t) => ({ i: t.i, c: t.c, isLong: t.isLong, tokens: t.tokens.toString(), queueIn: t.queueIn.toString(), queueOut: t.queueOut.toString() })),
      others: { long: R.others.long.toString(), short: R.others.short.toString() }, streak: { long: R.streak.long ?? 0, short: R.streak.short ?? 0 }, forecast: fc, stock: stockView, stable: stableView });
  }
  // the stable vault's own line (VAULT-INTERFACE.md: top-level `stable`); its address is always there (the publisher
  // on Tokyo checks the plan is this vault's)
  let stableTop = { vault: STABLE_VAULT, navUsd: null, exposure: null, turnoverRoom: null, reason: ok(st) ? "no pool has a day open" : `the stable vault could not be read: ${st?.error ?? "?"}` };
  if (ok(st) && plan.shared) {
    const sh = plan.shared, ts = sh.ts, keep = ts > 0n ? (sh.nav * (ts - sh.red)) / ts : 0n;
    stableNavAfter = Number(keep + sh.depUsdc);
    const order = K.stableOrder(plan.rows).filter((R) => R.dec[STABLE]).map((R) => `${R.P.pool.symbol} (r ${(K.ratio(R.L, R.S) * 100).toFixed(0)}%: ${R.dec[STABLE].action})`);
    stableTop = { vault: STABLE_VAULT, navUsd: sh.nav.toString(), exposure: stableNavAfter > 0 ? Math.round((stableExpUsd / stableNavAfter) * 10_000) / 10_000 : 0, turnoverRoom: st.turnoverRoom.toString(),
      reason: order.length ? `one NAV for every pool, the most crowded first: ${order.join(", ")}; room for new hedges ${fmtUsd(K.maxB(sh.room, 0n))}` : "no pool has a day open" };
  }
  const cut = pools.length ? Math.min(...pools.map((p) => p.cutoff)) : 0, ucut = pools.length ? Math.min(...pools.map((p) => p.userCutoff)) : 0;
  return { at: S.now, final: pools.length > 0 && pools.every((p) => p.final), userCutoff: ucut, cutoff: cut, pools, stable: stableTop };
}

/** Tokens each vault has requested to move at the pool's current day (its entry, or its exit at the share value). */
const movedOf = (R) => [STABLE, STOCK].map((k) => (R.hs[k] ? (R.hs[k].reqIn > 0n ? R.hs[k].reqIn : K.sharesToTokens(R.hs[k].reqOutShares, R.P.st.tiers[R.slots[k].tierIdx])) : 0n));
const targetOf = (R, k) => (R.dec[k].action === "stay-out" || R.dec[k].action === "wait" ? R.hs[k].base : R.dec[k].target);
/** What the keeper may still send at this pool's day itself: an entry and an exit at most once each a perp day
 *  (OncePerDay, §5: the keeper alone; the stable vault's hedge buys and exits go through the desk and are not
 *  limited). An entry is sized once per gap: what it sent first stands. */
const onceLeft = (R, k) => {
  const g = guardOf(R.slots[k].V, R.P), day = R.cur.day;
  return { enter: k === STABLE || g.enterDay !== day, ownEnter: g.enterDay !== day, exit: true };   // exits: not limited
};
const ordersOf = (R, k) => {
  const x = R.slots[k], d = R.dec[k];
  if (!ok(x) || !d) return null;
  const h = R.hs[k], o = K.gapOrders({ target: targetOf(R, k), base: h.base, reqIn: h.reqIn, reqOutShares: h.reqOutShares, availShares: h.heldShares, tier: R.P.st.tiers[x.tierIdx], minOutShares: R.fin[k].floor, minTokens: CFG.minTokens });
  const once = onceLeft(R, k);
  if (!once.enter) o.enter = 0n;
  if (!once.exit) o.exitShares = 0n;
  return o;
};
const leftToSend = (o) => !!o && (o.enter > 0n || o.exitShares > 0n);

/** Sends what each vault's decision needs at this close in the pools whose gap is open, after what it already sent —
 *  each vault on its own budget, the one that is in first. Returns { did, failed: Set("<pool>:<kind>") }. */
export async function act(S, plan, keeper, desk, gapPools) {
  const did = [], failed = new Set();
  for (const R of K.stableOrder(plan.rows)) {
    if (!gapPools.has(R.P.pool.address)) continue;
    const { P, cur } = R, sym = P.pool.symbol;
    const isIn = (k, t) => !!R.fin[k] && t >= R.fin[k].inMin;
    const order = K.decideOrder(isIn(STABLE, R.hs[STABLE]?.base ?? 0n) ? 1n : 0n, isIn(STOCK, R.hs[STOCK]?.base ?? 0n) ? 1n : 0n, 1n);
    for (const k of order) {
      const x = R.slots[k], d = R.dec[k], name = `${NAMES[k]} ${sym}`;
      if (!ok(x) || !d) continue;
      const o = 1 - k, oDec = R.dec[o];
      let target = targetOf(R, k);
      if (failed.has(`${P.pool.address}:${o}`) && ADDS.has(d.action) && oDec && (oDec.action === "exit" || oDec.action === "reduce")) {
        did.push(`${name}: does not add to its position: the ${NAMES[o]} vault's exit failed (never both in)`);
        target = R.hs[k].base + R.hs[k].reqIn;
      }
      try {
        await within(`${name} gap action`, CFG.stepBudgetSecs, async (b) => {
          const h = R.hs[k], tier = P.st.tiers[x.tierIdx];
          const ord = K.gapOrders({ target, base: h.base, reqIn: h.reqIn, reqOutShares: h.reqOutShares, availShares: h.heldShares, tier, minOutShares: R.fin[k].floor, minTokens: CFG.minTokens });
          // once a day (OncePerDay): what the keeper already sent itself at this day stands; never a second entry or exit
          const once = onceLeft(R, k);
          if (ord.enter && !once.enter) { did.push(`${name}: entered once at day ${cur.day} already: that entry stands (once a day)`); ord.enter = 0n; }
          if (ord.exitShares && !once.exit) { did.push(`${name}: exited once at day ${cur.day} already: that exit stands (once a day)`); ord.exitShares = 0n; }
          const any = ord.enter || ord.cancel || ord.exitShares;
          if (any && R.fin[k].blocked) { did.push(`${name}: cannot act: ${R.fin[k].blocked}`); return; }
          // the keeper never takes an entry back (the contract lets only the admin cancel)
          if (ord.cancel) did.push(`${name}: keeps ${fmtTok(ord.cancel)} more in its entry than it now wants (only the admin can take an entry back)`);
          if (ord.enter) {
            const loose = K.maxB(x.loose, 0n), buy = ord.enter > loose ? ord.enter - loose : 0n, own0 = ord.enter - buy;
            if (k === STABLE && buy > 0n) {
              // hedgeBuy: the desk's stock goes straight into the hedge in one transaction (its loose stock, if any, first)
              const pv = plan.prices?.get(P.pool.address);
              if (!pv?.value) { did.push(`${name}: does not buy in this gap: ${pv?.why ?? "no desk price"}`); return; }
              let q = K.buyQuote(buy, pv.value, x.m, 1n);
              const own = K.maxB(usdcOwnOf(x.V), 0n);
              if (q && q.usdc > own) q = K.buyForUsdc(own, pv.value, x.m, 1n);
              const note = q ? K.boundNote(q, x.m, P.st.lastValue, pv.movePct) : "it cannot afford any";
              if (note) { did.push(`${name}: does not buy in this gap: ${note}`); return; }
              const f = fitCap(x, { q, pv }, (await readRoom(x)), 0n, P.st.lastValue, { alert: false });   // the gap record's missed alert says it
              if (!f.q) { did.push(`${name}: does not buy in this gap: ${f.why}`); return; }
              q = f.q;
              if (own0 > 0n && once.ownEnter) did.push(`${name}: put ${fmtTok(own0)} of its loose stock back into its hedge (${await ksend(b, keeper, STABLE_VAULT, stableVaultAbi, "perpEnter", [P.pool.address, own0])})`);
              await deskCan(desk, { usdc: USDC, stock: P.pool.token }, deskPays(q));
              await approveExact(b, desk, P.pool.token, STABLE_VAULT, q.stock);
              const a = await authorize(keeper, "stable", STABLE_VAULT, "HedgeBuy", { pool: P.pool.address, usdcIn: q.usdc, stockOut: q.stock }, await chainNow(), CFG.authSecs);
              did.push(`${name}: hedgeBuy ${fmtTok(q.stock)} for ${fmtUsd(q.usdc)} at the live price (${pv.movePct >= 0 ? "+" : ""}${pv.movePct}% on the last close) straight into its hedge at day ${cur.day}'s close (${await ksend(b, desk, STABLE_VAULT, stableVaultAbi, "hedgeBuy", [P.pool.address, q.usdc, q.stock, a.nonce, a.deadline, a.sig])})`);
            } else {
              if (ord.enter > loose) throw new Error(`${name}: wants to enter ${ord.enter} with ${loose} loose stock`);
              if (!once.ownEnter) { did.push(`${name}: entered once at day ${cur.day} already: that entry stands (once a day)`); return; }
              did.push(`${name}: asked to enter ${fmtTok(ord.enter)} at day ${cur.day}'s close (${k === STOCK ? await ksend(b, keeper, x.V.address, stockVaultAbi, "perpEnter", [ord.enter]) : await ksend(b, keeper, STABLE_VAULT, stableVaultAbi, "perpEnter", [P.pool.address, ord.enter])})`);
            }
          }
          if (ord.exitShares) {
            // the stable vault leaves its hedge only with the desk sending the keeper's HedgeExit (the keeper alone cannot unhedge it)
            let h2;
            if (k === STOCK) h2 = await ksend(b, keeper, x.V.address, stockVaultAbi, "perpExit", [ord.exitShares]);
            else {
              const a = await authorize(keeper, "stable", STABLE_VAULT, "HedgeExit", { pool: P.pool.address, shares: ord.exitShares }, await chainNow(), CFG.authSecs);
              h2 = await ksend(b, desk, STABLE_VAULT, stableVaultAbi, "hedgeExit", [P.pool.address, ord.exitShares, a.nonce, a.deadline, a.sig]);
            }
            did.push(`${name}: asked to exit ${ord.exitShares} shares (≈ ${fmtTok(K.sharesToTokens(ord.exitShares, tier))}) at day ${cur.day}'s close (${h2})`);
          }
        });
      } catch (e) {
        failed.add(`${P.pool.address}:${k}`);
        did.push(`${name}: gap action FAILED: ${noUrl(e)}`);
        S.failed.push(`${name} gap: ${noUrl(e)}`);
        notify(`${title(sym)}: the ${NAMES[k]} vault's action for day ${cur.day} failed`, `${noUrl(e)}\n${Math.max(0, Math.round((cur.cutoff - CFG.gapMarginSecs - S.now) / 60))} min left in the gap; the keeper retries every run. ${LOG_HINT}`, `vault-gapfail-${CHAIN_KEY}-${sym}-${cur.day}-${k}`, 30);
      }
    }
  }
  return { did, failed };
}
const readRoom = (x) => withRetry(() => publicClient.readContract({ address: x.kind === STOCK ? x.V.address : STABLE_VAULT, abi: x.kind === STOCK ? stockVaultAbi : stableVaultAbi, functionName: "turnoverRoom" }), 4, "turnoverRoom");

// ---------------------------------------------------------------- the gap record (missed-gap alert, health)
const gapFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-gap.json");
export function loadGap(dataRoot) {
  try { const g = JSON.parse(fs.readFileSync(gapFile(dataRoot), "utf8")); if (low(g.stable) === low(STABLE_VAULT) && g.pools) return g; } catch {}
  return { stable: STABLE_VAULT, pools: {} };
}
const saveGap = (dataRoot, g) => writeAtomic(gapFile(dataRoot), JSON.stringify(g));
const gapLine = (R, k, done, notes) => {
  const d = R.dec[k]; if (!d) return null;
  const name = `${NAMES[k]} ${R.P.pool.symbol}`;
  const note = [...notes.filter((l) => l.startsWith(name)), ...(d.held ? [`${name}: held back: ${d.held}`] : [])].join(" | ").slice(0, 400);
  return { action: d.action, amount: d.amount.toString(), done: (done?.[k] ?? 0n).toString(), left: leftToSend(ordersOf(R, k)) || !!d.held, note: note || null };
};
/** Closes one pool's record of a gap that is over: done / missed / none, and alerts on a missed one. */
function concludeGap(sym, rec, now) {
  const c = rec.current;
  if (!c || c.concluded || now < c.cutoff - CFG.gapMarginSecs) return rec;
  const vs = Object.entries(c.vaults ?? {}).filter(([, x]) => x);
  const missed = vs.filter(([, x]) => x.left);
  c.result = missed.length ? "missed" : vs.some(([, x]) => MOVES.has(x.action)) ? "done" : "none";
  c.concluded = true;
  if (missed.length) notify(`${title(sym)}: the vaults missed day ${c.day}'s close`, `${missed.map(([n, x]) => `${n}: ${x.action} ${fmtTok(x.amount)}, requested ${fmtTok(x.done)}${x.note ? ` — ${x.note}` : ""}`).join("\n")}\nThe gap is over: what was not sent waits for the next close (members leaving stay invested one more day). ${LOG_HINT}`, `vault-missed-${CHAIN_KEY}-${sym}-${c.day}`, 1440);
  return { current: null, last: c };
}

// ---------------------------------------------------------------- the stable vault's sessions, and a removed pool's recovery
/** The stable vault prices a session only once every listed pool has settled the same close and the guard holds none
 *  of them. Its `waiting()` names the pool holding sessions up and why (1–4 that pool's close is held, 5 its last day
 *  is not a settlement, 6 it is behind the others). A late pool never refuses a request (one for an earlier session
 *  joins the latest open one: §3), but members wait for their prices: alerted once the oldest waiting session is
 *  SESSION_LATE_SECS past its close, and a held close at once (heldAlert). */
const SESSION_LATE_SECS = 12 * 3600;
const WHY = { 1: "its close is held: too soon", 2: "its close is held: moved", 3: "its close is held: rejected", 4: "its close is held: its dispute window is below the floor", 5: "its last day is not a settlement (late, or skipped)", 6: "it is behind the other pools" };
const symOf = (S, addr) => (S.pools.find((x) => low(x.pool.address) === low(addr)) ?? (S.removed ?? []).find((x) => low(x.pool.address) === low(addr)))?.pool.symbol ?? String(addr).slice(0, 10);
const waitText = (S) => { const w = S.stable.waiting; return w.pool ? `${symOf(S, w.pool)}: ${WHY[w.why] ?? w.why}` : "every pool settled the same close"; };
async function waitingWatch(S) {
  const v = S.stable, w = v.waiting, keys = [...v.openKeys];
  const P = w.pool ? S.pools.find((x) => low(x.pool.address) === low(w.pool)) : null;
  const oldest = keys.length ? Math.min(...keys.map((k) => K.dueOf(k, v.days[k]))) : null;
  const lateSecs = oldest != null && oldest < S.now ? S.now - oldest : 0;
  const blocked = !!w.pool && keys.length > 0 && lateSecs >= SESSION_LATE_SECS;
  RUN.sessions = { open: keys.length, max: null, pool: w.pool, symbol: w.pool ? symOf(S, w.pool) : null, why: w.why, whyText: w.pool ? WHY[w.why] ?? null : null, oldestKey: oldest, lateSecs, blocked };
  if (P && w.why >= 1 && w.why <= 4) { const h = await holdOf(S, v, P, P.st.lastSettled); if (h.why) heldAlert(v, P, P.st.lastSettled, h); }
  if (blocked) notify(`${title()}: the stable vault's sessions are waiting on ${symOf(S, w.pool)}`, `${keys.length} key(s) are open, the oldest due ${new Date(oldest * 1000).toISOString()} (${Math.round(lateSecs / 3600)} h ago): a session is priced once every pool has settled the same close, and ${symOf(S, w.pool)} holds it up: ${WHY[w.why] ?? w.why}. Nobody is refused (new requests join the latest key), but members wait for their prices. Get that pool's day settled or skipped${w.why <= 4 ? ", or ack / reject its held close" : ""}; removePool is the last resort. ${LOG_HINT}`, `vault-sessions-${CHAIN_KEY}-${oldest}`, 360);
  // a removed pool that still holds something of the vault: deposits are refused (RecoveryPending) until it is recovered
  const left = removedSlots(S).map((x) => ({ symbol: x.P.pool.symbol, pool: x.P.pool.address, stock: x.sp.stockLedger.toString(), shares: x.sp.recoverShares.toString(), unfilled: x.sp.fillPending ? x.pos.unfilled.toString() : "0", exits: x.exits.length }));
  RUN.recovery = v.recoveryPending ? { pending: true, pools: left } : null;
  if (v.recoveryPending) notify(`${title()}: deposits into the stable vault are refused while a removed pool is recovered`, `${left.map((x) => `${x.symbol}: ${fmtTok(x.stock)} stock, ${x.shares} shares to exit, ${x.exits} exit(s) on the way`).join("; ") || "a removed pool"}. The keeper takes it out (exits, claims, the desk buys the stock back); deposits reopen by themselves once nothing is left (the deposits open at the removal are paid back). If it will never pay back, the admin's abandonPool(pool) writes it off and reopens deposits. ${LOG_HINT}`, `vault-recovery-${CHAIN_KEY}`, 1440);
}
/** StableVault._poolRecovering, mirrored: a removed pool still holds the vault's own assets — stock not sold, an exit
 *  not brought home, an entry unfilled at the removal still unfilled, or shares of its position at the removal (all its
 *  shares once such an entry filled) not exited yet. Fee shares the pool pays the vault later are not part of it. */
const recovering = (sp, sharesOf) => sp.stockLedger !== 0n || sp.exits.length !== 0 || ((sp.recoverShares !== 0n || sp.fillPending) && ((sp.fillPending && sp.position.unfilled !== 0n) || sharesOf !== 0n));
/** The shares a hedgeExit should take out of a removed pool now: its recovery target (all its shares once an entry
 *  unfilled at the removal has filled; none while it is still unfilled), never the fee shares beyond it. */
const recoverTarget = (sp, sharesOf) => (sp.fillPending ? (sp.position.unfilled === 0n ? sharesOf : K.minB(sharesOf, sp.recoverShares)) : K.minB(sharesOf, sp.recoverShares));
/** A removed pool's recovery, step by step on each run (the claims run in housekeeping, the sale of its stock in the
 *  trade step): its recovery target asked out (the desk sends the keeper's HedgeExit; exits are not limited to once a
 *  day), once per perp day. When nothing of it is left the admin hears it once (clearedWatch). */
export async function recoverRemoved(S, x, keeper, desk, b) {
  const { P, sp } = x;
  const sharesOf = await withRetry(() => publicClient.readContract({ address: P.st.address, abi: perpAbi, functionName: "sharesOf", args: [STABLE_VAULT, x.tierIdx] }), 4, "sharesOf");
  if (!recovering(sp, sharesOf)) {
    RUN.recovered.push({ pool: low(P.pool.address), symbol: P.pool.symbol, feeShares: sharesOf.toString(), treasuryIsVault: low(String(P.st.treasury)) === low(STABLE_VAULT) });   // told once (clearedWatch), not every run
    return `recovered: nothing of the vault's own assets is left in ${P.pool.symbol}${sharesOf ? ` (${sharesOf} fee shares paid after the removal stay: not part of it)` : ""}`;
  }
  const target = recoverTarget(sp, sharesOf);
  if (target === 0n) return sp.fillPending && sp.position.unfilled !== 0n ? `${P.pool.symbol}: an entry unfilled at the removal fills at its close first: then its shares are asked out` : null;
  const cur = await curDayOf(P, S.now);
  if (!cur) return `${fmtTok(target)} shares left in ${P.pool.symbol}, but the pool has no day scheduled: they wait (abandonPool if it never comes back)`;
  if (x.exits.some((e) => e.day === cur.day)) return null;
  const a = await authorize(keeper, "stable", STABLE_VAULT, "HedgeExit", { pool: P.pool.address, shares: target }, await chainNow(), CFG.authSecs);
  return `asked to exit its ${target} shares of the removed pool at day ${cur.day}'s close (${await ksend(b, desk, STABLE_VAULT, stableVaultAbi, "hedgeExit", [P.pool.address, target, a.nonce, a.deadline, a.sig])})`;
}

// ---------------------------------------------------------------- what was alerted and is over (fix review K3)
// The held closes, the stable vault's blocked sessions, the stuck transactions and the recovered removed pools of the
// last good run are kept in vault-alerted.json; at the end of each good run whatever is no longer so gets one message
// (and a recovered removed pool one message, once). A run that failed compares nothing (it may not have seen all).
const alertedFile = (dataRoot) => path.join(dataDir(dataRoot), "vault-alerted.json");
export async function clearedWatch(S, dataRoot) {
  let prev = {};
  try { const x = JSON.parse(fs.readFileSync(alertedFile(dataRoot), "utf8")); if (x && typeof x === "object") prev = x; } catch {}
  const cur = { held: {}, sessions: null, stuck: {}, recovered: {} };
  // held: each vault's current close of each pool it is in, checked now
  const checked = new Set();
  for (const P of S.pools) {
    if (P.error || !P.st) continue;
    const vs = [...(ok(P.stock) ? [["stock", P.stock]] : []), ...(ok(S.stable) && S.stable.pools.some((sp) => low(sp.perp) === low(P.pool.address) && !sp.removed) ? [["stable", S.stable]] : [])];
    for (const [name, v] of vs) {
      const k = `${name}|${P.pool.symbol}`, day = tradeDayOf(P), h = await holdOf(S, v, P, day);
      checked.add(k);
      // only what was alerted (a young proposal releases itself within the hour and is not)
      if (h.why && h.why !== 1) cur.held[k] = { day, why: h.why };
    }
  }
  for (const x of RUN.held) if (x.why !== 1) cur.held[`${x.vault}|${x.symbol}`] ??= { day: x.day, why: x.why };
  for (const [k, x] of Object.entries(prev.held ?? {})) {
    if (cur.held[k]) continue;
    if (!checked.has(k)) { cur.held[k] = x; continue; }   // not seen this run: still as it was
    const [vault, sym] = k.split("|"), P = S.pools.find((p) => p.pool.symbol === sym);
    notify(`${title(sym)}: the ${vault} vault's close of ${sym} is no longer held`, `Day ${x.day}'s close was held (${K.HELD_REASONS[x.why] ?? "held"}); the vault now prices ${sym} at day ${tradeDayOf(P)}'s close (${tradeDayOf(P) === x.day ? "acked, or released by itself" : "a later close"}): members' requests are priced and its trades go on as usual.`, `vault-held-clear-${CHAIN_KEY}-${vault}-${sym}-${x.day}`, 360);
  }
  // the stable vault's sessions
  if (RUN.sessions == null) cur.sessions = prev.sessions ?? null;
  else if (RUN.sessions.blocked) cur.sessions = { symbol: RUN.sessions.symbol, oldestKey: RUN.sessions.oldestKey };
  else if (prev.sessions) notify(`${title()}: the stable vault's sessions are priced again`, `They waited on ${prev.sessions.symbol} (the oldest due ${new Date(prev.sessions.oldestKey * 1000).toISOString()}); ${RUN.sessions.open} key(s) are open now and none is held up.`, `vault-sessions-clear-${CHAIN_KEY}-${prev.sessions.oldestKey}`, 360);
  // stuck transactions
  for (const x of RUN.stuck) cur.stuck[`${low(x.from)}|${x.nonce}`] = { label: x.label };
  for (const [k, x] of Object.entries(prev.stuck ?? {})) {
    if (cur.stuck[k]) continue;
    const [from, nonce] = k.split("|");
    notify(`${title()}: the stuck transaction is done`, `${x.label} from ${from} (nonce ${nonce}): that nonce is used now (mined, or its cancel was): the key sends again; the keeper sends what is still needed.`, `vault-stuck-clear-${CHAIN_KEY}-${from.slice(0, 10)}-${nonce}`, 360);
  }
  // removed pools recovered: once each (again only if it reopened and was recovered again)
  for (const x of RUN.recovered) {
    cur.recovered[x.pool] = { symbol: x.symbol };
    if (prev.recovered?.[x.pool]) continue;
    notify(`${title()}: the removed pool ${x.symbol} is recovered`, `Nothing of the stable vault's own assets is left in ${x.pool}: deposits into the stable vault are taken again (recoveryPending false).${x.feeShares !== "0" ? ` ${x.feeShares} fee shares the pool paid the vault after the removal stay there (not part of the recovery; written off).` : ""} To be done with it: ${x.treasuryIsVault ? `the pool's admin points its treasury elsewhere (setTreasury on ${x.pool}: the stable vault is its treasury and keeps getting fee shares there), then ` : ""}the stable vault's admin may drop it from the list with abandonPool(${x.pool}).`, `vault-recovered-${CHAIN_KEY}-${x.pool}-${wallNow()}`, 60);
  }
  writeAtomic(alertedFile(dataRoot), JSON.stringify(cur));
  return cur;
}

// ---------------------------------------------------------------- the run
/** One run over the chain's vaults. Returns { failed: [lines], written: [file names] }. */
export async function runVaults(keeper, desk, dataRoot, { dry = false } = {}) {
  const R0 = { failed: [], written: [] };
  const price = priceCache();
  let S = await within("snapshot", 20, () => snapshot());
  R0.failed.push(...S.failed);
  if (!dry) {
    // the keeper's key must be the vaults' keeper, never their admin: the admin key does not belong on the keeper's host
    // (audit 2026-12-03 AU12); the desk's must be their desk
    const me = low(keeper.address), dk = low(desk.address);
    for (const v of [S.stable, ...S.pools.map((P) => P.stock)].filter(ok)) {
      if (me === low(v.admin) || dk === low(v.admin)) throw Object.assign(new Error(`the ${me === low(v.admin) ? "keeper" : "desk"} key is the admin of vault ${v.address}: the keeper's host must not hold the admin's key (set a keeper with configure(0, …))`), { startup: true });
      if (me !== low(v.keeper)) throw Object.assign(new Error(`the keeper key ${keeper.address} is not the keeper ${v.keeper} of vault ${v.address}`), { startup: true });
      if (dk !== low(v.desk)) throw Object.assign(new Error(`the desk key ${desk.address} is not the desk ${v.desk} of vault ${v.address}`), { startup: true });
    }
  }
  const curs = new Map();
  for (const P of S.pools) {
    if (P.error) continue;
    try { curs.set(P.pool.address, await within("current day", 10, () => curDayOf(P, S.now))); }
    catch (e) { P.error = noUrl(e); R0.failed.push(`${P.pool.symbol} current day: ${P.error}`); }
  }
  if (!dry && ok(S.stable)) await within("sessions", 10, () => waitingWatch(S)).catch((e) => R0.failed.push(`sessions: ${noUrl(e)}`));
  for (const P of S.pools) {
    if (P.error) continue;
    const lead = P.st.userLeadSecs;
    if (lead <= CFG.gapMarginSecs) notify(`${title(P.pool.symbol)}: the vaults' gap is empty`, `The pool's user lead is ${lead} s and the keeper stops ${CFG.gapMarginSecs} s before each cutoff (VAULT_GAP_MARGIN_SECS): the vaults never act. Set the pool's setUserLead(1200) or lower the margin.`, `vault-nogap-${CHAIN_KEY}-${P.pool.symbol}`, 1440);
  }
  const inGapOf = (P, now) => { const c = curs.get(P.pool.address), lead = P.st?.userLeadSecs ?? 0; return !!c && lead > CFG.gapMarginSecs && now >= c.cutoff - lead && now < c.cutoff - CFG.gapMarginSecs; };
  const gapPools = new Set(S.pools.filter((P) => !P.error && inGapOf(P, S.now)).map((P) => P.pool.address));
  RUN.gap = gapPools.size > 0; RUN.gapPools = S.pools.filter((P) => gapPools.has(P.pool.address)).map((P) => ({ sym: P.pool.symbol, day: curs.get(P.pool.address).day }));
  RUN.busy = dry ? new Set() : await within("in-flight check", 20, () => inflightCheck(dataRoot, [keeper, desk]));
  for (const a of RUN.busy) log(null, `${a}: a transaction from the last run may still land: it sends nothing this run`);

  // 1 – 3: each vault on its own budget, each step on fresh state; trades only outside the gap (a pool in its gap
  // gets no trade; the stable vault's loose stock waits until its gaps are over), with shorter budgets in a gap
  const stepSecs = RUN.gap ? Math.min(10, CFG.stepBudgetSecs) : CFG.stepBudgetSecs;
  if (!dry) {
    const runStep = async (name, items, fn) => {
      let changed = false;
      for (const it of items) {
        try {
          const r = await within(`${it.label} ${name}`, stepSecs, (b) => fn(it, b));
          const lines = Array.isArray(r) ? r : r ? [r] : [];
          for (const l of lines) log(it.sym, `${it.who}: ${l}`);
          if (lines.some((l) => /\(0x[0-9a-f]{64}\)/.test(l))) changed = true;
        } catch (e) { log(it.sym, `${it.who}: ${name} FAILED: ${noUrl(e)}`); R0.failed.push(`${it.label} ${name}: ${noUrl(e)}`); }
      }
      if (changed) { S = await within("snapshot", RUN.gap ? 10 : 20, () => snapshot()); R0.failed.push(...S.failed); }
      return changed;
    };
    const slotItems = () => [...S.pools.flatMap((P) => slotsOf(S, P).filter(ok)), ...removedSlots(S)].map((x) => ({ x, sym: x.P.pool.symbol, who: NAMES[x.kind], label: x.name }));
    await runStep("housekeeping", slotItems(), (it, b) => housekeep(S, it.x, keeper, b));
    // each vault's close guard follows its pools (syncGuard) before anything is priced or traded at their closes
    // (not in a pool's gap: its own sends come first there; the next run after it syncs, long before the next close)
    await runStep("guard", slotItems().filter((it) => !gapPools.has(it.x.P.pool.address)), (it, b) => syncGuardOf(S, it.x.V, it.x.P, keeper, b));
    const closeItems = () => [...(ok(S.stable) ? [{ stable: true, sym: null, who: "stable", label: "stable" }] : []), ...S.pools.filter((P) => ok(P.stock) && !P.error).map((P) => ({ P, sym: P.pool.symbol, who: "stock", label: `stock ${P.pool.symbol}` }))];
    // a close prices at most 32 keys (MAX_PRICE): while a round priced something and keys up to the close are left,
    // once more (at most 4 rounds a run; the next run goes on)
    const dueLeft = () => (ok(S.stable) && S.stable.commonClose.ok && !S.stable.waiting.pool && S.stable.openKeys.length && S.stable.openKeys[0] <= S.stable.commonClose.S ? 1 : 0)
      + S.pools.filter((P) => ok(P.stock) && !P.error && P.st && P.stock.openKeys.length && P.stock.openKeys[0] <= P.st.lastSettled).length;
    for (let round = 0; round < 4; round++) {
      const priced = await runStep("close", closeItems(), (it, b) => (it.stable ? closeStable(S, keeper, b) : closeStock(S, slotsOf(S, S.pools.find((P) => P.pool.address === it.P.pool.address) ?? it.P)[STOCK], keeper, b)));
      if (!priced || !dueLeft()) break;
    }
    const rooms = new Map();
    const roomOf = (x) => { const a = x.kind === STOCK ? x.V.address : STABLE_VAULT; if (!rooms.has(a)) rooms.set(a, { left: x.V.turnoverRoom }); return rooms.get(a); };
    const recoverItems = removedSlots(S).map((x) => ({ x, sym: x.P.pool.symbol, who: "stable", label: x.name }));
    if (recoverItems.length) await runStep("recovery", recoverItems, (it, b) => recoverRemoved(S, it.x, keeper, desk, b));
    const tradeItems = slotItems().filter((it) => !gapPools.has(it.x.P.pool.address) && !(it.x.kind === STABLE && gapPools.size));
    await runStep("trade", tradeItems, (it, b) => tradeSlot(S, it.x, keeper, desk, price, b, roomOf(it.x)));
  }
  const streaks = dry ? loadStreaks(dataRoot) : await within("streaks", 15, () => updateStreaks(S, loadStreaks(dataRoot), dataRoot));
  const planPath = dry ? null : path.join(dataDir(dataRoot), "vault-plan.json");
  const writePlan = (plan) => { if (dry) console.log(JSON.stringify(plan, null, 1)); else { writeAtomic(planPath, JSON.stringify(plan)); R0.written.push("vault-plan.json"); } };
  const summary = (plan, gap) => { for (const p of plan.pools) log(p.symbol, `day ${p.day}${gap ? " (gap)" : ""}${p.final ? " final" : ""}: others L ${fmtTok(p.others.long)} S ${fmtTok(p.others.short)}, streak ${p.streak.long}/${p.streak.short}; ${["stable", "stock"].map((n) => p[n] && `${n} ${p[n].action} ${fmtTok(p[n].amount)}`).filter(Boolean).join(", ")}`); };
  let g = dry ? null : loadGap(dataRoot);

  if (RUN.gap && !dry) {
    // the gap's own sends first: the final queue (with the exit index), the desk's prices, both vaults' decisions, the
    // requests — every read on a budget; the history and the publishing come after
    const { exits } = await queuedExits(S, dataRoot, { mustBeFresh: true });
    // the pools' live prices at once (one slow source must not eat the gap's time three times over: audit R2)
    const prices = new Map(await Promise.all(S.pools.filter((P) => !P.error && gapPools.has(P.pool.address)).map(async (P) => [P.pool.address, await within("live price", 15, () => price(P, S.now)).catch((e) => ({ value: null, why: `no live price (${noUrl(e)})` }))])));
    let plan = await within("gap plan", 25, () => planAll(S, streaks, exits, { prices }));
    const sends0 = RUN.sends;
    const { did, failed } = await act(S, plan, keeper, desk, gapPools);
    for (const l of did) log(null, l);
    let fresh = RUN.sends === sends0;
    if (!fresh) {
      try {
        const [S2, p2] = await within("gap re-read", 20, async () => { const s2 = await snapshot(); const q2 = await queuedExits(s2, dataRoot, { mustBeFresh: false }); return [s2, await planAll(s2, streaks, q2.exits, { prices })]; });
        R0.failed.push(...S2.failed); S2.failed = R0.failed; S = S2; plan = p2; fresh = true;
      } catch (e) { log(null, `gap re-read failed (${noUrl(e)}): the plan shows the decisions, the next run the requests`); }
    }
    const done = new Map(plan.rows.map((R) => [R.P.pool.address, fresh ? movedOf(R) : null]));
    const final = {};
    for (const R of plan.rows) {
      const a = R.P.pool.address, mine = did.filter((l) => l.includes(` ${R.P.pool.symbol}:`));
      final[low(a)] = gapPools.has(a) && fresh && ![...failed].some((f) => f.startsWith(a)) && !mine.some((l) => /cannot act|does not buy|does not add/.test(l)) && ![STABLE, STOCK].some((k) => leftToSend(ordersOf(R, k)) || R.dec[k]?.held);
    }
    const pj = planJson(S, plan, final, done);
    writePlan(pj); summary(pj, true);
    if (fresh) {
      for (const R of plan.rows) {
        if (!gapPools.has(R.P.pool.address)) continue;
        const k = low(R.P.pool.address);
        let rec = g.pools[k] ?? { current: null, last: null };
        if (rec.current && rec.current.day !== R.cur.day) rec = { ...rec, ...concludeGap(R.P.pool.symbol, rec, S.now) };
        rec.current = { day: R.cur.day, cutoff: R.cur.cutoff, at: S.now, concluded: false, vaults: { stable: gapLine(R, STABLE, done.get(R.P.pool.address), did), stock: gapLine(R, STOCK, done.get(R.P.pool.address), did) } };
        g.pools[k] = rec;
      }
      saveGap(dataRoot, g);
    }
    try { await within("history", 10, () => updateHistory(S, dataRoot)); R0.written.push("vault-history.json"); } catch (e) { log(null, `history not updated: ${noUrl(e)}`); }
    return Object.assign(R0, { S });
  }

  if (!dry) { try { await within("history", 20, () => updateHistory(S, dataRoot)); R0.written.push("vault-history.json"); } catch (e) { log(null, `history not updated: ${noUrl(e)}`); } }
  const { exits, stale } = await queuedExits(S, dry ? null : dataRoot, { mustBeFresh: false });
  if (stale) log(null, `the exit index could not be updated (${stale}): the plan counts the exits known so far`);
  const plan = await within("plan", 25, () => planAll(S, streaks, exits));
  const final = {}, done = new Map();
  for (const R of plan.rows) {
    const k = low(R.P.pool.address), lead = R.P.st.userLeadSecs;
    // past the gap's margin, before the cutoff: nothing more is sent for this day, so the plan is final as it stands
    if (lead > CFG.gapMarginSecs && S.now >= R.cur.cutoff - lead) {
      final[k] = true; done.set(R.P.pool.address, movedOf(R));
      for (const kk of [STABLE, STOCK]) { const d = R.dec[kk]; if (d && MOVES.has(d.action) && leftToSend(ordersOf(R, kk))) d.reason += " — not sent before the cutoff (see the keeper's log)"; }
    }
    if (dry) continue;
    let rec = g.pools[k] ?? { current: null, last: null };
    if (rec.current?.day !== R.cur.day && rec.last?.day !== R.cur.day && lead > CFG.gapMarginSecs && S.now >= R.cur.cutoff - CFG.gapMarginSecs) {
      // no run inside this gap at all: what it should have sent is still to send
      const why = [`stable ${R.P.pool.symbol}: no keeper run inside the gap`, `stock ${R.P.pool.symbol}: no keeper run inside the gap`];
      rec = { ...rec, ...concludeGap(R.P.pool.symbol, rec, S.now) };
      rec.current = { day: R.cur.day, cutoff: R.cur.cutoff, at: S.now, concluded: false, noRun: true, vaults: { stable: gapLine(R, STABLE, movedOf(R), why), stock: gapLine(R, STOCK, movedOf(R), why) } };
    }
    g.pools[k] = { ...rec, ...concludeGap(R.P.pool.symbol, rec, S.now) };
  }
  if (!dry) {
    // pools without an open day close their records too
    for (const [k, rec] of Object.entries(g.pools)) if (!plan.rows.some((R) => low(R.P.pool.address) === k)) g.pools[k] = { ...rec, ...concludeGap(VAULT_POOLS.find((p) => low(p.address) === k)?.symbol ?? "?", rec, S.now) };
    saveGap(dataRoot, g);
  }
  if (!plan.rows.length) { log(null, "no trading day open: no plan"); return Object.assign(R0, { S }); }
  const pj = planJson(S, plan, final, done);
  writePlan(pj); summary(pj, false);
  return Object.assign(R0, { S });
}

// ---------------------------------------------------------------- alerts, status, publish, deadline, main
/** The run's failing streak (status.mjs); one alert once it has lasted VAULT_FAIL_ALERT_SECS (every 6 h at most). */
const failStreak = (dataRoot, err) => ST.failStreak(dataDir(dataRoot), err, { alertSecs: CFG.failAlertSecs, onAlert: (min, last) => notify(`${title()}: keeper failing for ${min} min`, `${last}\n${LOG_HINT}`, `vault-failing-${CHAIN_KEY}`, 360) });
/** vault-status.json: what /api/health tells about the keeper — its last run, failing since (error kinds only, never the
 *  message), each pool's gaps, the keeper's and the desk's ETH (unknown is not fine), the vaults it found insolvent, the
 *  stable vault's sessions waiting on a late pool, transactions stuck unmined (audit 2026-12-03 R11). */
function writeStatus(dataRoot, { error, failing, keeper, desk }) {
  const g = loadGap(dataRoot);
  const pools = Object.fromEntries(VAULT_POOLS.map((p) => [low(p.address), { symbol: p.symbol, gap: ST.publicGap(g.pools[low(p.address)]?.current), lastGap: ST.publicGap(g.pools[low(p.address)]?.last) }]));
  ST.writeStatus(dataDir(dataRoot), { error, failing, chain: CHAIN_KEY, stable: STABLE_VAULT, keeper, desk, pools, insolvent: [...RUN.insolvent], sessions: RUN.sessions, stuckTx: RUN.stuck, held: RUN.held, recovery: RUN.recovery });
  RUN.statusWritten = true;
}
/** Copies the files a run wrote to the site's host (VAULT_PUSH_HOST); vault-history.json only when it changed (or an
 *  hour went by). A failure alerts and never stops the keeper. */
export function publisher(dataRoot) {
  const t = pushTarget(CFG);
  return async (names) => {
    if (!t || !names.length) return true;
    const dir = dataDir(dataRoot), stateF = path.join(dir, ".push", "pushed.json");
    let state = {}; try { state = JSON.parse(fs.readFileSync(stateF, "utf8")); } catch {}
    const now = wallNow(), sha = (n) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, n))).digest("hex").slice(0, 16);
    const go = [...new Set(names)].filter((n) => fs.existsSync(path.join(dir, n)) && (n !== "vault-history.json" || state[n]?.sha !== sha(n) || now - (state[n]?.at ?? 0) > 3600));
    if (!go.length) return true;
    try {
      await pushFiles(t, dir, `perp/${CHAIN_KEY}/${low(STABLE_VAULT)}`, go);
      for (const n of go) state[n] = { sha: sha(n), at: now };
      if (state.failingSince) { notify(`${title()}: the keeper publishes to the site again`, `After failing since ${new Date(state.failingSince * 1000).toISOString()}.`, `vault-push-ok-${CHAIN_KEY}`, 1); delete state.failingSince; }
      fs.mkdirSync(path.dirname(stateF), { recursive: true }); writeAtomic(stateF, JSON.stringify(state));
      return true;
    } catch (e) {
      log(null, `publish FAILED (${go.join(", ")}): ${noUrl(e)}`);
      if (!state.failingSince) { state.failingSince = now; try { fs.mkdirSync(path.dirname(stateF), { recursive: true }); writeAtomic(stateF, JSON.stringify(state)); } catch {} }
      notify(`${title()}: the keeper cannot publish to the site`, `${noUrl(e)}\nFailing since ${new Date(state.failingSince * 1000).toISOString()}. The site's plan goes stale after 15 min and /api/health reports the keeper as stale; the vaults themselves keep running. Check ssh from the keeper host to ${t.host}.`, `vault-push-${CHAIN_KEY}`, 360);
      return false;
    }
  };
}
/** The keeper's and the desk's ETH (each pays its own transactions): alerts below VAULT_KEEPER_MIN_ETH; a balance that
 *  cannot be read is `unknown`, which the site does not count as fine. */
async function ethStatus(w, who) {
  try {
    const eth = await V.ethOf(w.address);
    if (eth < CFG.keeperMinEth) notify(`${title()}: the ${who} is low on ETH`, `${w.address} has ${eth.toFixed(5)} ETH (alert below ${CFG.keeperMinEth}). It pays its own vault transactions: without ETH the vaults stop acting. Send Base Sepolia ETH to it.`, `vault-keeper-eth-${CHAIN_KEY}-${who}`, 360);
    return { address: w.address, eth, low: eth < CFG.keeperMinEth, unknown: false };
  } catch { return { address: w.address, eth: null, low: false, unknown: true }; }
}

/** Stops a run still going after its deadline: logged, counted as a failure, an alert (at once inside a gap), exit 3. */
export function armDeadline(secs) {
  RUN.deadlineSecs = secs;
  if (!(secs > 0)) return null;
  return setTimeout(async () => {
    log(null, `FAILED: still running after its ${secs} s deadline (VAULT_RUN_DEADLINE_SECS), at "${RUN.step}" — stopping; the next tick starts over from the chain`);
    try {
      if (RUN.dataRoot) {
        const err = `stopped at its ${secs} s deadline (at "${RUN.step}")`;
        try { const f = failStreak(RUN.dataRoot, err); writeStatus(RUN.dataRoot, { error: err, failing: f, keeper: RUN.ethKeeper ?? null, desk: RUN.ethDesk ?? null }); } catch {}
        ST.endRun(dataDir(RUN.dataRoot));   // stopped by itself: counted here, not again as a run that did not finish
      }
      if (RUN.gap) notify(`${title()}: the keeper stopped at its deadline inside a gap (${RUN.gapPools.map((x) => `${x.sym} day ${x.day}`).join(", ")})`, `A run inside the gap was still going after ${secs} s, at "${RUN.step}"; cron starts the next one in 2 minutes. ${LOG_HINT}`, `vault-deadline-gap-${CHAIN_KEY}-${RUN.gapPools.map((x) => x.day).join("-")}`, 30);
      else notify(`${title()}: keeper stopped at its ${secs} s deadline`, `A keeper run was still going after ${secs} s, at "${RUN.step}", and stopped itself (exit 3); cron starts the next one. This alert repeats every 6 h at most.\n${LOG_HINT}`, `vault-deadline-${CHAIN_KEY}`, 360);
      await notifyFlush();
    } finally { process.exit(3); }
  }, secs * 1000);
}

/** One run. `mode` = "run" (sends) | "plan" (computes and prints the plan; sends and writes nothing). Every failure inside,
 *  the keys too, is recorded (failing streak, status) before it is thrown; keeper.mjs records anything earlier. */
export async function main(mode, cfg, { dataRoot }) {
  configure(cfg);
  RUN.startedAt = Date.now();
  if (!VAULTS_ON) { log(null, `no vaults on ${CHAIN_KEY} (chains.json usdc / stableVault): nothing to do`); return; }
  if (!VAULT_POOLS.length) { log(null, `no live pool with a stock vault on ${CHAIN_KEY} (chains.json perps): nothing to do`); return; }
  const dry = mode === "plan";
  RUN.dataRoot = dry ? null : dataRoot;
  const none = { address: "0x0000000000000000000000000000000000000000" };
  let R = null, err = null, keeper = none, desk = none;
  try {
    if (!dry) {
      try { keeper = V.walletFrom(cfg.keeperKeyFile); desk = openDesk(cfg.deskKeyFile); }
      catch (e) { throw Object.assign(new Error(`the keeper's or the desk's key file cannot be used: ${noUrl(e)}`), { startup: true }); }
    }
    R = await runVaults(keeper, desk, dataRoot, { dry });
    if (R.failed.length) err = R.failed.join(" | ");
    // what was alerted and is over: told once, after a good run only (fix review K3)
    if (!dry && !err && R.S) await within("cleared", 10, () => clearedWatch(R.S, dataRoot)).catch((e) => log(null, `cleared watch: ${noUrl(e)}`));
  } catch (e) { err = noUrl(e); if (e?.startup) RUN.startupError = true; }
  if (err) log(null, `FAILED: ${err}`);
  if (!dry) {
    if (err && RUN.gap) notify(`${title()}: the keeper run failed inside a gap (${RUN.gapPools.map((x) => `${x.sym} day ${x.day}`).join(", ")})`, `${String(err).slice(0, 600)}\nThe keeper retries every 2 minutes until the cutoff. ${LOG_HINT}`, `vault-gaprun-${CHAIN_KEY}-${RUN.gapPools.map((x) => x.day).join("-")}`, 30);
    let failing = null;
    try { failing = failStreak(dataRoot, err); } catch {}
    const [k, d] = keeper.account ? await Promise.all([within("keeper balance", 10, () => ethStatus(keeper, "keeper")).catch(() => null), within("desk balance", 10, () => ethStatus(desk, "desk")).catch(() => null)]) : [null, null];
    RUN.ethKeeper = k; RUN.ethDesk = d;
    try { writeStatus(dataRoot, { error: err, failing, keeper: k, desk: d }); } catch (e) { log(null, `status not written: ${noUrl(e)}`); }
    RUN.step = "publish";
    await publisher(dataRoot)([...(R?.written ?? []), "vault-status.json"]);
  }
  if (err) throw Object.assign(new Error(`the run failed: ${String(err).slice(0, 300)}`), { startup: !!RUN.startupError });
}
