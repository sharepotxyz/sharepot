// The Base demo replay pool ("NVDA replay (demo)", chains.json `replayPools`, perp.mjs REPLAY_POOLS): a SharePotPerp
// contract (the reviewed version 3 bytecode, unchanged) on the same chain and the same test NVDAc as the live NVDA
// pool, whose value moves, day after day, by NVDA's REAL past total return, replayed in order from a file recorded once
// (server/fixtures/nvda-replay.json, scripts/record-spy-replay.mjs --symbol NVDA: 60 sessions 2026-09-11 … 2026-12-04
// of Yahoo's daily bars, close and dividend, with the raw response beside it), and whose clock runs on demand: a day
// stays open (its cutoff `idleSecs`, 24 h, ahead) until a request lands in it; then the job moves its cutoff earlier,
// to `daySecs` (5 min) from then (`reschedule`: only the pool's admin may, and only ever earlier than the cutoff the day
// was scheduled with), so a visitor sees the close about 5 minutes after entering, can exit in the next day the same
// way and withdraw — about ten minutes in all. The same design as the Solana demo pool (server/solana-perp/replay.mjs,
// whose pure parts this file uses: the fixture, which session a day replays, the value arithmetic, the clock's plan).
//   - Day d replays session ((d − 1) mod N) + 1 of the file: its move is (close + dividend going ex − previous close) /
//     previous close, the live pools' total-return rule with the same integer arithmetic; the first settlement is the
//     replayed session's close itself, as a live pool's first was.
//   - The clock (onDemandPlan): no open day → schedule one, its cutoff idleSecs ahead (the contract keeps scheduled
//     cutoffs 6 h apart: an idle cutoff 24 h after the last one always is), within the day's ETH budget; the open day
//     holds a request — an entry still in it (its batches, read from the contract) or an exit asked in it (a
//     RedeemRequested event: the contract keeps no readable total of queued exits) — and its cutoff is further than
//     daySecs away → reschedule it to now + daySecs. Right after the cutoff the job proposes the day's value with its
//     evidence file, and settles it after the pool's dispute window (30 s).
//   - The evidence file has the live pools' shape (the history page shows it and its Check re-hashes it) plus `replay`:
//     which session of which file (its sha256), and that it is a replay. The site serves the file (/api/replay-file).
// Its own key (PERP_REPLAY_OPERATOR_KEY_FILE): the demo pool's admin AND operator, with no role on any live pool; the
// pool's treasury is the live pools' (the fees are the platform's). The live pools' job (perp.mjs), its verifier, the
// vaults and their keeper never see this pool: it is not in POOLS.
//   node server/evm/replay.mjs           every PERP_REPLAY_TICK_SECS (10) for PERP_REPLAY_RUN_SECS (50): propose / settle
//                                        what is due, then the clock (cron starts a run every minute under flock)
//   node server/evm/replay.mjs open      only opens an idle day if none is open (the deploy's first day)
//   node server/evm/replay.mjs status    the pool's days and the key's ETH
// Spending: no new day once today's spend (UTC, from the key's balance; a top-up is not counted) passes
// PERP_REPLAY_DAILY_ETH (0.002), or the balance is under PERP_REPLAY_MIN_ETH (0.0005) — one Telegram a day then; under
// PERP_REPLAY_LOW_ETH (0.003), one every 6 h. Days already open still close and settle.
//   env: EVM_CHAIN (base-sepolia), EVM_RPC, DATA_DIR, PERP_REPLAY_OPERATOR_KEY_FILE, PERP_SYMBOL (REPLAY),
//        PERP_REPLAY_LOG_WINDOW (blocks per log read on the chain's own RPC: 200 on sepolia.base.org)
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, http } from "viem";
import { CHAIN_KEY, chainCfg, publicClient, walletFor, RPC } from "./chain.mjs";
import { assertReplayConfig, perpAbi, poolDir, readEpoch, readState, selectedReplayPools, State } from "./perp.mjs";
import { loadFixture, onDemandPlan, replayed, replayValue } from "../solana-perp/replay.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { firstLine, guardProcess, sleep, withRetry } from "../retry.mjs";

export { loadFixture, onDemandPlan, replayed, replayValue };
const TICK_SECS = Number(process.env.PERP_REPLAY_TICK_SECS ?? 10);
const RUN_SECS = Number(process.env.PERP_REPLAY_RUN_SECS ?? 50);
const eth = (x) => BigInt(Math.round(Number(x) * 1e18));
const DAILY_WEI = eth(process.env.PERP_REPLAY_DAILY_ETH ?? 0.002), MIN_WEI = eth(process.env.PERP_REPLAY_MIN_ETH ?? 0.0005), LOW_WEI = eth(process.env.PERP_REPLAY_LOW_ETH ?? 0.003);
const FAIL_ALERT_SECS = Number(process.env.PERP_FAIL_ALERT_SECS ?? 3600);
const fmtEth = (wei) => (Number(wei) / 1e18).toFixed(6);
const iso = (t) => new Date(t * 1000).toISOString();
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
const log = (pool, ...a) => console.log(new Date().toISOString(), `[replay ${CHAIN_KEY}${pool ? " " + pool.label : ""}]`, ...a);
const title = (pool) => `Perp ${CHAIN_KEY} ${pool.label} (demo)`;
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

// ---------------------------------------------------------------- pure parts

/** The evidence file of a replayed day: the live pools' shape (perp.mjs valueFor; the site's evidenceSummary and the
 *  history page read it) plus `replay`. `r` is replayValue's answer for `day`; `lastDay` the last settled day. */
export function replayEvidence({ pool, fx, day, cutoff, lastValue, lastDay, r }) {
  const last = r.steps[r.steps.length - 1], gap = r.steps.length > 1, sym = fx.doc.symbol ?? "NVDA";
  const ppm = "movePpm = floor((round((close + dividend) x 1e4) - round(prevClose x 1e4)) x 1e6 / round(prevClose x 1e4))";
  const session = { date: last.date, close: last.close, prevDate: last.prevDate, prevClose: last.prevClose, dividend: last.dividend, movePpm: r.first ? null : last.movePpm,
    official: { rule: "replay", agreed: true, close: last.close }, ...(gap ? { gapSteps: r.steps.map((s) => ({ date: s.date, prevClose: s.prevClose, close: s.close, dividend: s.dividend })) } : {}) };
  return {
    rule: "total-return", symbol: sym, token: pool.tokenSymbol, date: last.date, cutoff, from: r.first ? null : (lastDay ? replayed(fx, lastDay).date : null),
    lastValue: lastValue.toString(), value: r.value.toString(), close: last.close,
    formula: r.first ? "the first settlement: value = round(close x 1e4) x 1e4"
      : gap ? "days skipped since the last settled one: value = lastValue, then for each step of sessions[0].gapSteps in order value = floor(value x round((close + dividend) x 1e4) / round(prevClose x 1e4))"
        : `one session since the last settled one: value = floor(lastValue x (1e6 + movePpm) / 1e6), ${ppm}, with sessions[0].prevClose, close and dividend`,
    sessions: [session],
    dividends: r.steps.filter((s) => s.dividend > 0).map((s) => ({ date: s.date, source: "replay", amount: s.dividend, agreed: true, used: s.dividend })),
    chainlink: null,
    replay: { pool: pool.name ?? pool.symbol, day, sessions: r.steps.map((s) => ({ day: s.day, index: s.index, date: s.date })), of: fx.n, file: fx.file, fileSha256: fx.sha256, recordedFrom: fx.doc.source?.url ?? null,
      note: `A demo pool: its days are minutes long and each one moves by ${sym}'s real total return of a past session, replayed in order from the recorded file. Not today's market; not checked by a second host.` },
    evidence: [{ source: `file:${fx.file}`, sha256: fx.sha256 }],
  };
}
/** The bytes written to the evidence file and the hash proposed on-chain: perp.mjs evidenceHash (sha256 of this text). */
export const evidenceBytes = (doc) => { const text = JSON.stringify(doc); return { text, hash: `0x${crypto.createHash("sha256").update(text).digest("hex")}` }; };

/** Whether a day holds an entry: any batch of the day with tokens queued to enter (either bucket of any tier). */
export const hasEntries = (batches) => batches.some((b) => (b.depIn ?? b[0] ?? 0n) > 0n);

/** The replay key's spending today (UTC), from its balance: the first balance seen today, plus every top-up seen since
 *  (a balance higher than the last one), minus the balance now. `file` keeps it (the pool's data folder). Wei as
 *  strings on disk. Returns { spent, left, state, file } (bigint wei; `left` may be negative). */
export function replayBudget(file, wei, dailyWei, today = new Date().toISOString().slice(0, 10)) {
  let s = readJson(file);
  if (!s || s.date !== today || !/^\d+$/.test(s.start ?? "") || !/^\d+$/.test(s.last ?? "")) s = { date: today, start: wei.toString(), last: wei.toString(), alerted: false };
  let start = BigInt(s.start); const last = BigInt(s.last);
  if (wei > last) start += wei - last;   // a top-up is not negative spending
  s.start = start.toString(); s.last = wei.toString();
  writeAtomic(file, JSON.stringify(s));
  const spent = start - wei;
  return { spent, left: dailyWei - spent, state: s, file };
}
/** Marks today's budget alert as sent (one Telegram a day). */
export function budgetAlerted(b) { b.state.alerted = true; writeAtomic(b.file, JSON.stringify(b.state)); }

/** Pure: the block ranges to read for exits since the last read. `cursor` = the first block not read yet (null: none
 *  read), `overlap` blocks are read again each time (a public node behind the head answers an empty list for the newest
 *  ones: 600 blocks, two minutes of Base Sepolia, are asked again), at most `maxSpan` blocks back from `head` (older blocks, after a long stop, are not read: an exit asked then
 *  closes its day at its idle cutoff instead), in windows of `window`. */
export function logRanges({ cursor, head, overlap = 600, maxSpan = 50_000, lookback = 3_000, window = 200 }) {
  const from = Math.max(0, cursor == null ? head - lookback : Math.max(cursor - overlap, head - maxSpan));
  const out = [];
  for (let a = from; a <= head; a += window) out.push([a, Math.min(head, a + window - 1)]);
  return { from, ranges: out, skipped: cursor != null && cursor - overlap < head - maxSpan ? head - maxSpan - (cursor - overlap) : 0 };
}

// ---------------------------------------------------------------- chain

const contractRead = (pool, functionName, args = []) => withRetry(() => publicClient.readContract({ address: pool.address, abi: perpAbi, functionName, args }), 4, `${pool.label} ${functionName}`);
async function send(pool, wallet, fn, args) {
  const { request } = await publicClient.simulateContract({ address: pool.address, abi: perpAbi, functionName: fn, args, account: wallet.account });
  const hash = await wallet.client.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${pool.label} ${fn} reverted in ${hash}`);
  return { hash, block: Number(receipt.blockNumber) };
}
const chainNow = async () => Number((await withRetry(() => publicClient.getBlock({ blockTag: "latest" }), 4, "getBlock")).timestamp);

// The nodes that read logs: chains.json perpLogsRpcs (wide windows, the site's index uses them too), then this chain's
// own RPC in PERP_REPLAY_LOG_WINDOW blocks (sepolia.base.org answers 200 at most). A local test chain: its RPC alone.
const LOCAL = chainCfg.chainId === 31337;
const LOG_SOURCES = [
  ...(LOCAL ? [] : (chainCfg.perpLogsRpcs ?? []).filter((x) => /^https:\/\//.test(x?.url ?? "")).map((x) => ({ url: x.url, window: Number(x.window) || 9_000 }))),
  { url: RPC, window: Number(process.env.PERP_REPLAY_LOG_WINDOW ?? (LOCAL ? 100_000 : 200)), own: true },
].map((x) => ({ ...x, client: x.own ? publicClient : createPublicClient({ transport: http(x.url, { retryCount: 1, retryDelay: 600 }) }) }));
const EXIT_EVENT = perpAbi.find((x) => x.type === "event" && x.name === "RedeemRequested");
/** RedeemRequested events of `day` between blocks a and b (inclusive), from the first log node that answers. */
async function exitLogs(pool, day, a, b) {
  let lastErr;
  // a few windows of the chain's own RPC first (every tick: tens of blocks); a long span from the wide nodes first
  const own = LOG_SOURCES[LOG_SOURCES.length - 1], order = b - a + 1 <= 5 * own.window ? [own, ...LOG_SOURCES.slice(0, -1)] : LOG_SOURCES;
  for (const src of order) {
    try {
      const out = [];
      for (let x = a; x <= b; x += src.window) {
        const y = Math.min(b, x + src.window - 1);
        out.push(...await src.client.getLogs({ address: pool.address, event: EXIT_EVENT, args: { day: BigInt(day) }, fromBlock: BigInt(x), toBlock: BigInt(y) }));
      }
      return out;
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error("no log node");
}

/** Whether the open day `day` holds a request: an entry in its batches, or an exit asked in it (logs read since the last
 *  tick; the days with an exit seen are kept in replay-exits.json, so a reschedule that failed is tried again). */
async function hasRequests(pool, st, day, dataDir) {
  const n = Number(await contractRead(pool, "tierCount"));
  const reads = []; for (let i = 0; i < n; i++) for (const b of [0, 1]) reads.push(contractRead(pool, "batch", [BigInt(day), i, b]));
  if (hasEntries(await Promise.all(reads))) return "an entry";
  const f = path.join(poolDir(pool, dataDir), "replay-exits.json"), s = readJson(f) ?? {};
  if ((s.days ?? []).includes(day)) return "an exit";
  const head = Number(await withRetry(() => publicClient.getBlockNumber(), 4, "blockNumber"));
  const cursor = Number.isSafeInteger(s.cursor) ? s.cursor : (Number.isSafeInteger(s.openedAt?.[day]) ? s.openedAt[day] : null);
  const { from, skipped } = logRanges({ cursor, head, window: head + 1 });   // one range: exitLogs splits it per node
  if (skipped) log(pool, `exits: ${skipped} blocks after a long stop are not read (an exit asked then closes its day at its idle cutoff)`);
  const found = (await exitLogs(pool, day, from, head)).length > 0;
  const days = [...new Set([...(s.days ?? []), ...(found ? [day] : [])])].filter((d) => d > st.lastSettled).slice(-20);
  writeAtomic(f, JSON.stringify({ ...s, cursor: head + 1, days }));
  return found ? "an exit" : null;
}
/** Remembers the block a day was opened in: the first read of its exits starts there. */
function openedIn(pool, dataDir, day, block) {
  const f = path.join(poolDir(pool, dataDir), "replay-exits.json"), s = readJson(f) ?? {};
  writeAtomic(f, JSON.stringify({ ...s, openedAt: { [day]: block } }));
}

/** The open day (the last scheduled one, when its cutoff is still ahead), or null. */
async function openDay(st, pool, now) {
  if (!st.lastScheduled) return null;
  const e = await readEpoch(pool, st.lastScheduled);
  return e.state === State.Scheduled && e.cutoff > now ? e : null;
}

/** Proposes or settles the next day in line: right after its cutoff, the value its replayed session gives (chained
 *  from the last settled value; days skipped on-chain since each add their own session), with its evidence file; after
 *  the dispute window, the settlement. Returns what it did (a string = nothing to do now). */
export async function advanceReplay(pool, wallet, st, now, dataDir, fx) {
  const day = st.lastSettled + 1;
  if (day > st.lastScheduled) return "nothing scheduled";
  const e = await readEpoch(pool, day);
  if (e.state === State.Scheduled) {
    if (now < e.cutoff) return `day ${day} closes at ${iso(e.cutoff)}`;
    const skipped = []; let lastDay = 0;
    for (let d = st.lastSettled; d >= 1; d--) {
      const x = await readEpoch(pool, d);
      if (x.state === State.Settled) { lastDay = d; break; }
      if (x.state !== State.Skipped) break;
      skipped.unshift(d);
    }
    const r = replayValue(fx, st.lastValue, day, st.lastValue === 0n ? [] : skipped);
    const doc = replayEvidence({ pool, fx, day, cutoff: e.cutoff, lastValue: st.lastValue, lastDay, r });
    const { text, hash } = evidenceBytes(doc);
    writeAtomic(path.join(poolDir(pool, dataDir), `evidence-${day}.json`), text);
    const tx = await send(pool, wallet, "propose", [BigInt(day), r.value, hash]);
    const mv = st.lastValue ? ` ${((Number(r.value) / Number(st.lastValue) - 1) * 100).toFixed(2)} %` : " (the first close)";
    return { did: "proposed", text: `day ${day} proposed ${Number(r.value) / 1e8}, replaying ${doc.date}${mv} (${tx.hash})` };
  }
  if (e.state === State.Proposed) {
    if (now < e.proposedAt + st.disputeWindowSecs) return `day ${day} in dispute window until ${iso(e.proposedAt + st.disputeWindowSecs)}`;
    const tx = await send(pool, wallet, "settle", [BigInt(day)]);
    return { did: "settled", text: `day ${day} settled at ${Number(e.value) / 1e8} (${tx.hash})` };
  }
  return `day ${day} in unexpected state ${e.state}`;
}

const lastSaid = new Map();
/** The pool's admin and operator must be this key: moving a cutoff earlier is the admin's alone. */
async function checkRoles(pool, me) {
  const [admin, operator] = await Promise.all([contractRead(pool, "admin"), contractRead(pool, "operator")]);
  if (admin.toLowerCase() !== me.toLowerCase()) throw new Error(`the replay key ${me} is not the pool's admin (${admin}): only the admin can move a day's cutoff earlier`);
  if (operator.toLowerCase() !== me.toLowerCase()) log(pool, `note: the pool's operator is ${operator}, not the replay key (the admin may do the operator's steps too)`);
}

/** One pass over a replay pool: propose / settle what is due, then the on-demand clock (onDemandPlan): open an idle day
 *  when none is open (within the budget), or move the open day's cutoff earlier once a request is in it. `onlyOpen`:
 *  the clock's first step alone (the deploy's first day). */
export async function replayTick(pool, wallet, dataDir, fx, { onlyOpen = false } = {}) {
  const me = wallet.account.address;
  await checkRoles(pool, me);
  let st = await readState(pool);
  if (!onlyOpen) for (let i = 0; i < 6; i++) {
    const r = await advanceReplay(pool, wallet, st, await chainNow(), dataDir, fx);
    // a tick every few seconds: "closes at …" / "in dispute window …" only when it changes
    if (typeof r !== "string" || lastSaid.get(pool.address) !== r) log(pool, typeof r === "string" ? r : r.text);
    if (typeof r === "string") { lastSaid.set(pool.address, r); break; }
    st = await readState(pool);
  }
  const now = await chainNow(), wei = await withRetry(() => publicClient.getBalance({ address: me }), 4, "balance");
  const b = replayBudget(path.join(poolDir(pool, dataDir), "replay-budget.json"), wei, DAILY_WEI);
  if (wei < LOW_WEI) notify(`${title(pool)}: the replay key has ${fmtEth(wei)} ETH`, `Top up ${me} on ${chainCfg.name}: it pays every demo day's schedule, close, proposal and settlement.${wei < MIN_WEI ? " Under the minimum: no new day is opened until then." : ""}`, `perp-replay-eth-${pool.label}`, 360);
  const open = await openDay(st, pool, now);
  const why = open && !onlyOpen ? await hasRequests(pool, st, open.day, dataDir) : null;
  const plan = onDemandPlan({ now, open, requests: !!why, canOpen: wei >= MIN_WEI && b.left > 0n, daySecs: pool.replay.daySecs, idleSecs: pool.replay.idleSecs });
  if (plan.open) {
    const day = st.lastScheduled + 1, tx = await send(pool, wallet, "schedule", [[BigInt(plan.open)]]);
    openedIn(pool, dataDir, day, tx.block);
    log(pool, `opened day ${day}, idle until a request (cutoff ${iso(plan.open)}; ${fmtEth(b.spent)} of ${fmtEth(DAILY_WEI)} ETH spent today) (${tx.hash})`);
    return { opened: day };
  }
  if (plan.close) {
    const { day, cutoff } = plan.close, tx = await send(pool, wallet, "reschedule", [BigInt(day), BigInt(cutoff)]);
    log(pool, `day ${day} has ${why}: its close moved to ${iso(cutoff)} (${tx.hash})`);
    return { closing: day, cutoff };
  }
  if (plan.held) {
    if (lastSaid.get(`${pool.address}:held`) !== b.state.date) { lastSaid.set(`${pool.address}:held`, b.state.date); log(pool, `no open day: ${plan.held.replace("SOL", "ETH")} (${fmtEth(b.spent)} ETH spent today)`); }
    if (!b.state.alerted) {
      notify(`${title(pool)}: the demo pool's daily budget is spent`, `${fmtEth(b.spent)} ETH spent today (PERP_REPLAY_DAILY_ETH ${fmtEth(DAILY_WEI)}${wei < MIN_WEI ? `; the key has ${fmtEth(wei)} ETH` : ""}): no new demo day opens until tomorrow (UTC). Requests to it are refused until then.`, `perp-replay-budget-${pool.label}-${b.state.date}`, 1440);
      budgetAlerted(b);
    }
  }
  return {};
}

/** Consecutive failed ticks of one pool: after FAIL_ALERT_SECS in a row one Telegram every 6 h; ends on a good tick. */
function failStreak(pool, dataDir, err) {
  const f = path.join(poolDir(pool, dataDir), "failing-replay.json");
  if (!err) { try { fs.unlinkSync(f); } catch {} return; }
  const st = readJson(f)?.since ? readJson(f) : { since: Math.floor(Date.now() / 1000) };
  st.last = noUrl(err); writeAtomic(f, JSON.stringify(st));
  const mins = Math.round((Date.now() / 1000 - st.since) / 60);
  if (mins * 60 >= FAIL_ALERT_SECS) notify(`${title(pool)}: the replay job failing for ${mins} min`, `${st.last}\n(the demo pool's job: its log on the site host, perp-replay-base-sepolia.log)`, `perp-replay-failing-${pool.label}`, 360);
}

async function status(pool) {
  const st = await readState(pool), now = await chainNow(), out = [];
  for (let d = Math.max(1, st.lastScheduled - 3); d <= st.lastScheduled; d++) { const e = await readEpoch(pool, d); out.push(`${d}:${["", "scheduled", "proposed", "settled", "skipped"][e.state]}@${iso(e.cutoff)}`); }
  return `last settled ${st.lastSettled} (${Number(st.lastValue) / 1e8}), dispute ${st.disputeWindowSecs} s, days ${out.join(" ") || "none"}, chain time ${iso(now)}`;
}

async function main() {
  guardProcess((...a) => log(null, ...a));
  const mode = process.argv[2] ?? "run";
  const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
  assertReplayConfig();
  const pools = selectedReplayPools();
  if (!pools.length) throw new Error(`chains.json ${CHAIN_KEY}: no replay pool (replayPools)`);
  if (mode === "status") { for (const p of pools) log(p, await status(p)); return; }
  const wallet = walletFor(process.env.PERP_REPLAY_OPERATOR_KEY_FILE);
  const fx = new Map(pools.map((p) => [p.address, loadFixture(p.replay.fixture)]));
  if (mode === "open") { for (const p of pools) log(p, JSON.stringify(await replayTick(p, wallet, dataDir, fx.get(p.address), { onlyOpen: true }))); return; }
  if (mode !== "run") throw new Error(`unknown mode ${mode} (run, open, status)`);
  const until = Date.now() + RUN_SECS * 1000;
  for (;;) {
    for (const pool of pools) {
      try { await replayTick(pool, wallet, dataDir, fx.get(pool.address)); failStreak(pool, dataDir, null); }
      catch (e) { log(pool, `FAILED: ${noUrl(e)}`); try { failStreak(pool, dataDir, e); } catch {} }
    }
    if (Date.now() + TICK_SECS * 1000 >= until) return;
    await sleep(TICK_SECS * 1000);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // a run that hangs (an RPC that stops answering) must not hold the flock past the next minute's start for long
  const deadline = setTimeout(() => { log(null, "FAILED: the run passed its deadline; stopping"); notifyFlush().finally(() => process.exit(3)); }, (RUN_SECS + 50) * 1000);
  deadline.unref();
  main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => { log(null, `FAILED: ${noUrl(e)}`); await notifyFlush(); process.exit(1); });
}
