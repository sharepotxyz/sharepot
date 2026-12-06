// SharePot Perp daily job on Solana. One idempotent tick, run from cron every 10 minutes under flock, for every pool of
// the network (server/solana-perps.json, SOLANA_PERP_NET), one after the other; a pool that fails is reported and the
// next one still runs. The same three steps as the Base job (server/evm/perp.mjs):
//   1. schedule — keeps the next PERP_AHEAD_DAYS of NYSE sessions scheduled on-chain (cutoff = that day's closing bell,
//      early closes included), one Day account per session (the operator pays its rent).
//   2. propose — once a session's close is official (prices.mjs officialClose: Yahoo's final close on the same cent as
//      Alpaca's SIP daily close, readable 15 min after the bell, with Nasdaq's official close a third check; Yahoo and
//      Nasdaq to the cent when Alpaca cannot answer) and its dividend confirmed (confirmDividends: a dividend going ex,
//      or none, needs a second source), proposes the day's token value with the sha256 of the evidence file it came
//      from: the last settled value times the stock's total-return move since — (close + dividend going ex − previous
//      close) / previous close, what Yahoo calls the adjusted close — the Base pools' rule, the same for every issuer
//      (value.mjs, server/total-return.mjs). The issuer's multiplier is not read (it was until 2026-12-04).
//   3. settle — after the dispute window (anyone may; the operator key pays the fee).
// Nothing is ever paid out on a user's behalf: a filled entry is the user's position, a filled exit waits for its owner.
//
// `node server/solana-perp/perp.mjs verify` is the independent check (run it on the other host): it recomputes a
// proposed value from the same public sources and, with PERP_GUARDIAN_KEY_FILE (the guardian key: it can only reject a
// proposal), rejects a value that differs; the operator's next tick proposes again from its own reading.
// `PERP_SYMBOL=SPY … perp.mjs skip <day>` skips a day that never traded (the next day's move then spans it). A move of
// more than the pool's daily cap (50 %) is beyond the operator key: the job holds the day and sends a Telegram, and
// `PERP_SYMBOL=SPY PERP_ADMIN_KEY_FILE=<admin key> perp.mjs admin-propose <day>` (by hand) proposes it. A dividend the
// sources cannot settle (they disagree, or Yahoo never posts it) holds the day for a human: the same command with
// PERP_DIVIDEND=<dollars> PERP_DIVIDEND_REASON="<why>" proposes it with that dividend (the admin's dividend override,
// as on Base: written into dividends.json in its data folder and in PERP_DIVIDEND_ALSO_DATA_DIRS — the verifier's — and
// into the evidence; the move must stay within the daily cap); PERP_DIVIDEND_DATE=<date> when the disputed dividend
// goes ex on a skipped day the move spans (the held Telegram names it).
// A day that cannot be priced must be skipped before the next day's cutoff (the contract refuses later); past that,
// `PERP_SYMBOL=SPY PERP_ADMIN_KEY_FILE=<admin key> perp.mjs admin-rescue <day>` (by hand, Tokyo: the wrapper
// solana-perp-admin-propose.sh rescue SPY <day>) carries the last settled value over and settles at once;
// the next day's move then starts from that day's close (that day's own move is not caught up, as on Base).
// `perp.mjs status` prints each pool's state.
// `perp.mjs replay` runs the demo replay pools (chain.mjs REPLAY_POOLS, replay.mjs) and nothing else — `run` and `verify`
// never touch them: every PERP_REPLAY_TICK_SECS (10) for PERP_REPLAY_RUN_SECS (50; cron starts the next run every
// minute under flock) it runs the pool's on-demand clock (replay.mjs onDemandPlan): with no open day it opens one whose
// cutoff is `idleSecs` (24 h) ahead; when a request lands in the open day it moves that cutoff earlier, to `daySecs`
// (5 min) from then (reschedule, which only the pool's admin may: the replay pool's admin and operator are this job's
// own key, PERP_REPLAY_OPERATOR_KEY_FILE, never the SPY pool's); it proposes each day right after its cutoff at the
// value its replayed session gives (with its evidence file) and settles it after the pool's dispute window. Spending:
// each day opened is a Day account's rent (~0.0079 SOL); no new day once today's spend (UTC, from the key's balance,
// top-ups not counted) would pass PERP_REPLAY_DAILY_SOL (0.4) or the balance is under PERP_REPLAY_MIN_SOL (0.05) — one
// Telegram a day then; under PERP_REPLAY_LOW_SOL (0.3), one every 6 h. Days already open still close and settle.
// Both the job and `verify` also check the whole on-chain schedule ahead (every unsettled day's cutoff must be its
// date's NYSE closing bell, and no upcoming session may be blocked by a later cutoff) and send a Telegram if not.
// A `run` or `verify` still going after PERP_RUN_DEADLINE_SECS stops itself (log, Telegram, exit 3).
//   env: SOLANA_PERP_NET (devnet), CLUSTER_RPC, SOLANA_PERP_OPERATOR_KEY_FILE (the operator key), DATA_DIR,
//        PERP_SYMBOL, PERP_AHEAD_DAYS (14), PERP_PROPOSE_DELAY_SECS (1800), PERP_HOLD_ALERT_SECS (8 h),
//        PERP_MAX_DIVIDEND_PCT (2: a dividend above it waits for a human), PERP_DIVIDEND + PERP_DIVIDEND_REASON +
//        PERP_DIVIDEND_ALSO_DATA_DIRS, PERP_DIVIDEND_DATE (admin-propose only: the dividend override),
//        PERP_RUN_DEADLINE_SECS (480; the crontab's `timeout` is a minute longer),
//        SECOND_SOURCE_GRACE_SECS (prices.mjs; the crontab sets 6 h), ALPACA_ENV_FILE (the Alpaca paper data key's file:
//        without it the close waits for Nasdaq, the rule before Alpaca), SOLANA_PERP_FAKE_FILE (localnet only: fake sessions and closes, see sources.mjs)
import fs from "node:fs";
import path from "node:path";
import { CHAIN_KEY, POOLS, State, chainNow, conn, coder, currentDay, dataDir, ix, keypairFrom, readDay, readDays, readPool, selectedPools, selectedReplayPools, send } from "./chain.mjs";
import { budgetAlerted, hasRequests, loadFixture, onDemandPlan, replayBudget, replayEvidence, replayValue } from "./replay.mjs";
import { sourcesFor } from "./sources.mjs";
import { evidenceBytes, overCap, valueFor } from "./value.mjs";
import { knownClosesIn, recordCloseIn, forgetCloseIn, dividendOverridesIn, writeDividendOverrideIn, dividendOverrideFromEnv } from "../total-return.mjs";
import { guardProcess, firstLine } from "../retry.mjs";
import { assertPaperKey } from "../prices.mjs";
import { verifyAction } from "../perp-verify.mjs";
import { notify, notifyFlush } from "../notify.mjs";

const AHEAD_DAYS = Number(process.env.PERP_AHEAD_DAYS ?? 14);
const PROPOSE_DELAY = Number(process.env.PERP_PROPOSE_DELAY_SECS ?? 1800);
const REJECT_UNVERIFIED_SECS = Number(process.env.PERP_REJECT_UNVERIFIED_SECS ?? 3600);
const FAIL_ALERT_SECS = Number(process.env.PERP_FAIL_ALERT_SECS ?? 3600);
// a day still unproposed this long after its bell is worth a human look; without Alpaca, Solana waits for Nasdaq (hours after the bell)
const HOLD_ALERT_SECS = Number(process.env.PERP_HOLD_ALERT_SECS ?? 8 * 3600);
// a cron run (job or verify) that is still going after this stops itself; cron starts the next one every 10 min
const RUN_DEADLINE_SECS = Number(process.env.PERP_RUN_DEADLINE_SECS ?? 480);
const SCHEDULE_PER_TX = 4;
// unsettled days whose cutoffs are checked each run (the job keeps ~10 ahead; more than this is itself reported)
const SCAN_MAX = 200;
const log = (pool, ...a) => console.log(new Date().toISOString(), `[perp ${CHAIN_KEY}${pool ? " " + pool.symbol : ""}]`, ...a);
const pct = (bps) => `${bps > 0 ? "+" : ""}${(bps / 100).toFixed(2)} %`;
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
const title = (pool) => `Perp ${CHAIN_KEY} ${pool.symbol}`;
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const iso = (ts) => new Date(ts * 1000).toISOString();
const spct = (a, b) => { const x = (Number(b) / Number(a) - 1) * 100; return `${x >= 0 ? "+" : ""}${x.toFixed(4)} %`; };

/** The NY date of the last day that settled with a value (skipped days carry none), or null before the first — the day
 *  the next value chains from (the pool's lastValue is that day's) — and the dates of the days skipped since (newest
 *  first): the next value's move spans them, and they are the only sessions whose missing bars the price check may
 *  accept as an unscheduled closure (value.mjs, total-return.mjs). `read` is readDay (tests pass their own). */
export async function settledContext(pool, st, src, read = readDay) {
  const skipped = [];
  for (let d = st.lastSettled; d >= 1; d--) {
    const e = await read(pool, d);
    if (e?.state === State.Settled) return { lastDate: src.dateOf(e.cutoff), skipped };
    if (e?.state === State.Skipped) skipped.push(src.dateOf(e.cutoff));
  }
  return { lastDate: null, skipped };
}
/** A day the operator could legitimately have scheduled: a session after the last settled one, its cutoff that
 *  session's closing bell. Anything else can never be right, whatever the sources say. */
export async function realSession(src, date, cutoff, lastDate) {
  const s = await src.sessionOn(date);
  if (!s) return `${date} is not an NYSE session`;
  if (s.close !== cutoff) return `its cutoff ${iso(cutoff)} is not the ${date} close (${iso(s.close)})`;
  if (lastDate && date <= lastDate) return `${date} is not after the last settled session ${lastDate}`;
  return null;
}

/** What a value is chained from: the pool's last settled value and day, the days skipped since, the closes this host
 *  recorded (its evidence files and closes.json) and a human's dividend decisions (dividends.json), all in this pool's
 *  data folder. `ctx` = settledContext(). */
export const chainInputs = (pool, st, ctx, dataRoot) => {
  const dir = dataDir(pool, dataRoot);
  // the last settled day too: if it never traded (a rescued closure), the next move starts from the bar before it
  return { lastValue: st.lastValue, lastDate: ctx.lastDate, closedSessions: ctx.lastDate ? [...ctx.skipped, ctx.lastDate] : ctx.skipped, knownCloses: knownClosesIn(dir), dividendOverrides: dividendOverridesIn(dir) };
};

/** Consecutive failed ticks of one pool in one mode: after FAIL_ALERT_SECS in a row one Telegram every 6 h. */
function failStreak(pool, dataRoot, mode, err) {
  const f = path.join(dataDir(pool, dataRoot), `failing-${mode}.json`);
  if (!err) { try { fs.unlinkSync(f); } catch {} return; }
  let st = null; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const now = Math.floor(Date.now() / 1000);
  if (!st?.since) st = { since: now };
  st.last = noUrl(err);
  writeAtomic(f, JSON.stringify(st));
  if (now - st.since >= FAIL_ALERT_SECS) notify(`${title(pool)}: ${mode} failing for ${Math.round((now - st.since) / 60)} min`, `${st.last}\n(看 log:VPS ~/logs/perp-${CHAIN_KEY}.log 或東京 logs/verify-cron-solana-perp.log)`, `perp-failing-${mode}-${pool.label}`, 360);
}

// ---------------------------------------------------------------- the schedule
/** The Day accounts after the last settled one (at most SCAN_MAX), oldest first. */
export async function unsettledDays(pool, st) {
  const ds = [];
  for (let d = st.lastSettled + 1; d <= Math.min(st.lastScheduled, st.lastSettled + SCAN_MAX); d++) ds.push(d);
  return ds.length ? readDays(pool, ds) : [];
}

/**
 * What is wrong with the on-chain schedule: a cutoff that is not its date's NYSE closing bell (no source can price
 * that day: it is held when it comes up and has to be skipped), and an upcoming session that can no longer be
 * scheduled because a later cutoff is already on-chain (the program only takes increasing cutoffs, up to 30 days
 * ahead: one far-future day stops the job from scheduling any real session before it). Only the operator key
 * schedules, and nothing can unschedule a day, so this is reported, never acted on.
 * `days`: the Day accounts after the last settled one (unsettledDays), or null when not read: then only the last
 * cutoff is checked. `cal`: the upcoming sessions (src.upcoming). Returns [{ day, text }], lowest day first.
 */
export async function scheduleProblems(st, days, cal, now, src) {
  const out = [];
  const notClose = async (cutoff) => {
    const date = src.dateOf(cutoff), s = await src.sessionOn(date);
    return !s ? `${iso(cutoff)} is on ${date}, not an NYSE session` : s.close !== cutoff ? `${iso(cutoff)} is not the ${date} close (${iso(s.close)})` : null;
  };
  const seen = new Set();
  for (const e of days ?? []) {
    if (!e) continue;
    seen.add(e.day);
    if (e.state !== State.Scheduled && e.state !== State.Proposed) continue;
    const why = await notClose(e.cutoff);
    if (why) out.push({ day: e.day, text: `day ${e.day}: cutoff ${why}` });
  }
  if (st.lastCutoff > now && !seen.has(st.lastScheduled)) {
    const why = await notClose(st.lastCutoff);
    if (why) out.push({ day: st.lastScheduled, text: `day ${st.lastScheduled} (the last scheduled): cutoff ${why}; no session closing before it can be scheduled any more` });
  }
  if (days) {
    const onChain = days.filter(Boolean), cutoffs = new Set(onChain.map((e) => e.cutoff));
    const top = onChain.length ? Math.max(...onChain.map((e) => e.cutoff)) : 0;
    const blocked = cal.filter((s) => s.close > now + 60 && s.close < top && !cutoffs.has(s.close));
    if (blocked.length) {
      const by = onChain.find((e) => e.cutoff > blocked[0].close);
      out.push({ day: by.day, text: `${blocked.length} upcoming session(s) can no longer be scheduled (${blocked.map((s) => s.date).join(", ")}): day ${by.day}'s cutoff ${iso(by.cutoff)} comes after them` });
    }
    if (st.lastScheduled - st.lastSettled > SCAN_MAX) out.push({ day: st.lastSettled + SCAN_MAX + 1, text: `${st.lastScheduled - st.lastSettled} days are scheduled after the last settled one (the job keeps about ${AHEAD_DAYS} days ahead); only the first ${SCAN_MAX} were checked` });
  }
  return out.sort((a, b) => a.day - b.day);
}

/** Logs every schedule problem and sends one Telegram per pool for them (keyed by the first day, every 6 h at most). */
function reportSchedule(pool, mode, problems) {
  if (!problems.length) return;
  for (const p of problems) log(pool, `SCHEDULE: ${p.text}`);
  const first = problems[0].day, shown = problems.slice(0, 6).map((p) => p.text).join("\n");
  notify(`${title(pool)}: the on-chain schedule is wrong from day ${first}${mode === "verify" ? " (seen by verify)" : ""}`,
    `${shown}${problems.length > 6 ? `\n… and ${problems.length - 6} more (see the log)` : ""}\n` +
    `Only the operator key schedules days and nothing can unschedule one. If our job did not do this, treat the operator key as leaked. ` +
    `A day that is not a session is held when it comes up (skip it then); the admin can move a future day's cutoff (reschedule). Until then entries and exits wait for it.`,
    `perp-${mode === "verify" ? "verify-" : ""}schedule-${pool.label}-${first}`, 360);
}

// ---------------------------------------------------------------- steps
/** Keeps the next AHEAD_DAYS of sessions scheduled (several Day accounts per transaction), after checking (and
 *  reporting) the schedule already on-chain. `days`: unsettledDays(pool, st), or null to check the last cutoff only. */
export async function scheduleAhead(pool, operator, st, now, src, days = null) {
  const cal = await src.upcoming(now, AHEAD_DAYS);
  reportSchedule(pool, "run", await scheduleProblems(st, days, cal, now, src));
  const todo = cal.map((s) => s.close).filter((c) => c > st.lastCutoff && c > now + 60).sort((a, b) => a - b);
  let d = st.lastScheduled, n = 0;
  for (let i = 0; i < todo.length; i += SCHEDULE_PER_TX) {
    const chunk = todo.slice(i, i + SCHEDULE_PER_TX), ixs = [];
    for (const c of chunk) ixs.push(await ix.schedule(pool, ++d, operator.publicKey, c));
    const sig = await send(ixs, [operator]);
    n += chunk.length;
    log(pool, `scheduled day ${d - chunk.length + 1}…${d} through ${src.dateOf(chunk[chunk.length - 1])} (${sig})`);
  }
  return n;
}

/** Proposes or settles the next day in line. Returns what it did. */
/** Pure: the Telegrams for a held day (audit F007). `next` is the following day's cutoff or null. The first one (after
 *  HOLD_ALERT_SECS, or at once for an alert-worthy reason) now names the skip deadline — the contract refuses to skip a
 *  day once the next day's cutoff has passed — and what to run before and after it; a second one comes in the last 4 h
 *  before that deadline; past it, a third says the pool is stuck until the admin rescues the day. */
export function holdAlerts({ label, symbol, chainTitle, day, date, reason, alert, dispute = false, disputeDate = null, cutoff, next, now, holdAlertSecs = HOLD_ALERT_SECS }) {
  const out = [];
  const skipCmd = `PERP_SYMBOL=${symbol} node server/solana-perp/perp.mjs skip ${day}(或東京:/root/stocklana/solana-perp-admin-propose.sh skip ${symbol} ${day})`;
  const rescueCmd = `/root/stocklana/solana-perp-admin-propose.sh rescue ${symbol} ${day}`;
  // a dividend only a human can settle (`dispute`): the admin's dividend override, not a skip (the next day would span
  // this one and ask for the same dividend)
  // the disputed dividend may go ex on a skipped day the move spans, not on this day's own date (audit 2026-12-04 L1)
  const overrideCmd = `PERP_DIVIDEND=<amount> PERP_DIVIDEND_REASON="<why>" ${disputeDate && disputeDate !== date ? `PERP_DIVIDEND_DATE=${disputeDate} ` : ""}/root/stocklana/solana-perp-admin-propose.sh ${symbol} ${day}`;
  const fix = dispute ? `\n這天的股利只能由人決定。查清楚正確金額後在東京跑:${overrideCmd}(金額和理由寫進證據、東京核對器也照用;不能超過每日上限)。跳過沒用:下一天會跨過這天,一樣要這筆股利。` : "";
  const deadline = next == null ? `${fix}\n後面沒有排好的日子:先排程,才能跳過這天。`
    : now < next ? (dispute ? `${fix}\n期限:${iso(next)}(下一個收盤;之後合約拒絕跳過,後面所有進場、出場都等這天)。` : `\n跳過期限:${iso(next)}(下一個收盤;合約之後拒絕跳過)。休市或價格確定拿不到就在期限前跳過:${skipCmd}\n過了期限只能由管理員救援(沿用上次結算值、立即結算):${rescueCmd}`)
    : "";
  if (next != null && now >= next) {
    out.push({ title: `${chainTitle}: day ${day} (${date}) is past its skip deadline — the pool is stuck`, body: `${reason}${fix}\n${iso(next)} 起這天已不能跳過,所有進場、出場都在排隊。在東京跑:${rescueCmd}(沿用上次結算值、立即結算;能算出收盤價的話改用 solana-perp-admin-propose.sh ${symbol} ${day})`, key: `perp-stuck-${label}-${day}`, minutes: 360 });
    return out;
  }
  if (alert || now - cutoff > holdAlertSecs) out.push({ title: `${chainTitle}: day ${day} (${date}) held`, body: reason + deadline, key: `perp-hold-${label}-${day}`, minutes: 360 });
  if (next != null && now >= next - 4 * 3600) out.push({ title: `${chainTitle}: day ${day} (${date}) still held — ${((next - now) / 3600).toFixed(1)} h left to skip it`, body: reason + deadline, key: `perp-skipdeadline-${label}-${day}`, minutes: 120 });
  return out;
}

export async function advance(pool, operator, st, now, dataRoot, src) {
  const day = st.lastSettled + 1;
  if (day > st.lastScheduled) return "nothing scheduled";
  const e = await readDay(pool, day);
  if (!e) return `day ${day} has no account`;
  const date = src.dateOf(e.cutoff);
  if (e.state === State.Scheduled) {
    if (now < e.cutoff + PROPOSE_DELAY) return `day ${day} (${date}) closes at ${iso(e.cutoff)}`;
    const ctx = await settledContext(pool, st, src), fake = await realSession(src, date, e.cutoff, ctx.lastDate);
    if (fake) {
      notify(`${title(pool)}: day ${day} (${date}) is not a real session`, `${fake}. Nothing is proposed for it; skip it: PERP_SYMBOL=${pool.symbol} node server/solana-perp/perp.mjs skip ${day}`, `perp-fake-${pool.label}-${day}`, 360);
      return `day ${day} (${date}) held: not a real session (${fake})`;
    }
    let r;
    try { r = await valueFor(pool, date, e.cutoff, now, src, chainInputs(pool, st, ctx, dataRoot)); }
    catch (err) { r = { ok: false, reason: `the price sources failed: ${noUrl(err)}` }; }
    if (!r.ok) {
      const nx = day + 1 <= st.lastScheduled ? await readDay(pool, day + 1) : null;
      for (const a of holdAlerts({ label: pool.label, symbol: pool.symbol, chainTitle: title(pool), day, date, reason: r.reason, alert: r.alert, dispute: r.dispute, disputeDate: r.disputeDate, cutoff: e.cutoff, next: nx?.cutoff ?? null, now })) notify(a.title, a.body, a.key, a.minutes);
      return `day ${day} (${date}) held: ${r.reason}`;
    }
    const mv = overCap(st.lastValue, r.value, st.maxMoveBps);
    if (mv !== null) {
      const cap = `${st.maxMoveBps / 100} %`;
      notify(`${title(pool)}: day ${day} (${date}) moved ${pct(mv)}, past the ${cap} cap — needs the admin`,
        `單日 ${pct(mv)} 超過合約上限 ${cap}，營運鑰匙送不出這個收盤價。送出前這個池子不會對帳：所有進場、出場都在排隊。\n` +
        `先確認這個漲跌是真的（不是拆股或資料錯誤），再在東京跑：\n/root/stocklana/solana-perp-admin-propose.sh ${pool.symbol} ${day}`,
        `perp-overcap-${pool.label}-${day}`, 360);
      return `day ${day} (${date}) held: ${pct(mv)} is past the operator's ${cap} cap; the admin has to propose it (Telegram sent)`;
    }
    const { text, hash } = evidenceBytes(r.doc);
    writeAtomic(path.join(dataDir(pool, dataRoot), `evidence-${day}.json`), text);
    const sig = await send([await ix.propose(pool, day, operator.publicKey, r.value, hash)], [operator]);
    return { did: "proposed", text: `day ${day} (${date}) proposed ${Number(r.value) / 1e8} (close ${r.doc.close}${st.lastValue ? `, ${spct(st.lastValue, r.value)} on the ${r.doc.from} value` : ", the first close"}) (${sig})` };
  }
  if (e.state === State.Proposed) {
    if (now < e.proposedAt + st.disputeWindowSecs) return `day ${day} (${date}) in dispute window until ${iso(e.proposedAt + st.disputeWindowSecs)}`;
    const sig = await send([await ix.settle(pool, day, operator.publicKey)], [operator]);
    return { did: "settled", text: `day ${day} (${date}) settled at ${Number(e.value) / 1e8} (${sig})` };
  }
  return `day ${day} in unexpected state ${e.state}`;
}

const verifiedFile = (pool, dataRoot) => path.join(dataDir(pool, dataRoot), "verified.json");
const sameProposal = (m, e) => !!m && m.day === e.day && m.proposedAt === e.proposedAt && m.value === e.value.toString();
const readVerified = (pool, dataRoot) => { try { return JSON.parse(fs.readFileSync(verifiedFile(pool, dataRoot), "utf8")); } catch { return null; } };

/** Independent check: recompute the proposed value; reject (with the guardian key) or alert on any difference. Then
 *  the schedule ahead: every day not yet due must close at a real session's bell (alert only: nothing can unschedule). */
export async function verify(pool, dataRoot, src) {
  const st = await readPool(pool), now = await chainNow();
  const res = await verifyProposal(pool, dataRoot, src, st, now);
  try { reportSchedule(pool, "verify", await scheduleProblems(st, await unsettledDays(pool, st), await src.upcoming(now, AHEAD_DAYS), now, src)); }
  catch (e) { log(pool, res); throw new Error(`schedule check failed: ${noUrl(e)}`); }
  return res;
}

async function verifyProposal(pool, dataRoot, src, st, now) {
  const day = st.lastSettled + 1;
  if (day > st.lastScheduled) return "nothing scheduled";
  const e = await readDay(pool, day);
  if (!e || e.state !== State.Proposed) return `day ${day} not proposed (state ${e?.state})`;
  const date = src.dateOf(e.cutoff), ctx = await settledContext(pool, st, src), { lastDate } = ctx;
  const deadline = iso(e.proposedAt + st.disputeWindowSecs);
  const key = `perp-verify-${pool.label}-${day}`, keyFile = process.env.PERP_GUARDIAN_KEY_FILE;
  const reject = async (why) => {
    let sig;
    // a close this host recorded when the proposal matched must not stay the record a later value chains from (M2)
    forgetCloseIn(dataDir(pool, dataRoot), date);
    try { const g = keypairFrom(keyFile); sig = await send([await ix.reject(pool, day, g.publicKey)], [g]); }
    catch (err) {
      notify(`${title(pool)}: day ${day} (${date}) could NOT be rejected`, `${why}; the reject failed: ${noUrl(err)}. Reject it by hand before ${deadline}.`, `perp-rejectfail-${pool.label}-${day}`, 30);
      throw err;
    }
    notify(`${title(pool)}: day ${day} (${date}) rejected`, `${why}; rejected on-chain (${sig}). The operator proposes again on its next run.`, `perp-reject-${pool.label}-${day}`, 30);
    return `day ${day} ${why} → rejected (${sig})`;
  };
  const fake = await realSession(src, date, e.cutoff, lastDate);
  if (fake) {
    if (keyFile) return reject(`proposed ${Number(e.value) / 1e8} for a day that is not a real session: ${fake}`);
    notify(`${title(pool)}: day ${day} (${date}) is not a real session — reject it`, `${fake}; proposed ${Number(e.value) / 1e8}; reject before ${deadline}`, key, 30);
    return `day ${day} NOT A SESSION: ${fake}`;
  }
  let r;
  try { r = await valueFor(pool, date, e.cutoff, now, src, chainInputs(pool, st, ctx, dataRoot)); }
  catch (err) { r = { ok: false, reason: `the price sources failed: ${noUrl(err)}` }; }
  // every run until the day settles, also after a match: Nasdaq publishes hours after a 30-minute proposal (perp-verify.mjs)
  const seen = readVerified(pool, dataRoot), matched = sameProposal(seen, e);
  const act = verifyAction({ r, proposed: e.value, matched, now, windowEnd: e.proposedAt + st.disputeWindowSecs, canReject: !!keyFile, rejectUnverifiedSecs: REJECT_UNVERIFIED_SECS });
  if (act.act === "reject") return reject(`proposed ${Number(e.value) / 1e8}: ${act.why}`);
  if (act.act === "wrong") {
    forgetCloseIn(dataDir(pool, dataRoot), date);
    notify(`${title(pool)}: day ${day} (${date}) WRONG — reject it`, `proposed ${e.value}: ${act.why}; reject before ${deadline}`, key, 30);
    return `day ${day} WRONG: ${act.why}`;
  }
  if (act.act === "quiet") return `day ${day} (${date}) not recomputable right now (${r.reason}); this proposal already matched at ${seen.at}: not alerting`;
  if (act.act === "unverifiable") {
    notify(`${title(pool)}: cannot verify day ${day} (${date})`, `${r.reason}\nproposed ${Number(e.value) / 1e8}; reject before ${deadline} if in doubt`, `${key}-${e.proposedAt}`, 360);
    return `day ${day} unverifiable: ${r.reason}`;
  }
  recordCloseIn(dataDir(pool, dataRoot), date, r.doc);   // the next day's previous close is checked against it
  writeAtomic(verifiedFile(pool, dataRoot), JSON.stringify({ day, proposedAt: e.proposedAt, value: e.value.toString(), at: new Date().toISOString() }));
  return `day ${day} (${date}) verified ${Number(e.value) / 1e8}`;
}

/** The date a dividend override is for: PERP_DIVIDEND_DATE when set (a dividend going ex on a skipped day the move to
 *  `date` spans: after the last settled `lastDate`, up to `date`), else `date` itself. Throws on anything else. */
export function overrideDate(env, date, lastDate) {
  const d = String(env.PERP_DIVIDEND_DATE ?? "").trim();
  if (!d) return date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`PERP_DIVIDEND_DATE=${d} is not a date (YYYY-MM-DD)`);
  if (d > date || (lastDate && d <= lastDate)) throw new Error(`PERP_DIVIDEND_DATE=${d} is not inside this day's move (after ${lastDate ?? "the start"}, up to ${date})`);
  return d;
}

/** By hand, with the admin key: proposes a day the operator cannot because its move is past the daily cap, recomputed
 *  here under the same rules (a day within the cap is refused: the operator's job proposes it). The dividend override
 *  (a dividend the sources cannot settle: they disagree, or Yahoo never posts it), as on Base:
 *  PERP_DIVIDEND=<dollars> PERP_DIVIDEND_REASON="<why>" sets that day's dividend by hand. It is written, with the reason
 *  and the time, into dividends.json in this data folder and in PERP_DIVIDEND_ALSO_DATA_DIRS (comma-separated DATA_DIRs:
 *  Tokyo's verifier, so it recomputes the same value) and into the evidence; the move must stay within the daily cap
 *  (the override never lifts it). The dispute window, the verifier and the settle then run as on any day. */
async function adminPropose(pool, day, dataRoot, src) {
  const admin = keypairFrom(process.env.PERP_ADMIN_KEY_FILE);
  const st = await readPool(pool), now = await chainNow();
  if (st.admin !== admin.publicKey.toBase58()) throw new Error(`PERP_ADMIN_KEY_FILE is ${admin.publicKey.toBase58()}, not the pool's admin ${st.admin}`);
  if (day !== st.lastSettled + 1) throw new Error(`day ${day} is not next in line (the next is ${st.lastSettled + 1})`);
  const e = await readDay(pool, day);
  if (e?.state !== State.Scheduled) throw new Error(`day ${day} is not waiting for a proposal (state ${e?.state})`);
  const date = src.dateOf(e.cutoff);
  if (now < e.cutoff + PROPOSE_DELAY) throw new Error(`day ${day} (${date}): too soon after the bell`);
  const ov = dividendOverrideFromEnv(), ctx = await settledContext(pool, st, src);
  const odate = ov ? overrideDate(process.env, date, ctx.lastDate) : date;
  const inputs = chainInputs(pool, st, ctx, dataRoot);
  inputs.knownCloses = null;   // no record of its own here: the close the move starts from is confirmed instead (M2)
  if (ov) inputs.dividendOverrides = { ...inputs.dividendOverrides, [odate]: { ...ov, at: new Date().toISOString() } };
  const r = await valueFor(pool, date, e.cutoff, now, src, inputs);
  if (!r.ok) throw new Error(`day ${day} (${date}) has no value on this host: ${r.reason}`);
  const mv = overCap(st.lastValue, r.value, st.maxMoveBps);
  if (ov) {
    if (!r.doc.dividends?.some((d) => d.date === odate && d.source === "human")) throw new Error(`day ${day} (${date}): the dividend override was not used (the day's move does not span ${odate})`);
    if (mv !== null) throw new Error(`day ${day} (${date}): with the dividend override the move is ${pct(mv)}, past the ${st.maxMoveBps / 100} % daily cap: the override does not lift the cap`);
    const dirs = [dataRoot, ...String(process.env.PERP_DIVIDEND_ALSO_DATA_DIRS ?? "").split(",").map((d) => d.trim()).filter(Boolean)];
    for (const d of dirs) log(pool, `dividend override for ${odate} ($${ov.amount}) written to ${writeDividendOverrideIn(dataDir(pool, d), odate, inputs.dividendOverrides[odate])}`);
  } else if (mv === null) throw new Error(`day ${day} (${date}) moved within the operator's ${st.maxMoveBps / 100} % cap: the VPS job proposes it, not the admin (a dividend the sources cannot settle: PERP_DIVIDEND + PERP_DIVIDEND_REASON)`);
  const { text, hash } = evidenceBytes(r.doc), file = path.join(dataDir(pool, dataRoot), `evidence-${day}.json`);
  writeAtomic(file, text);
  const sig = await send([await ix.propose(pool, day, admin.publicKey, r.value, hash)], [admin]);
  return `day ${day} (${date}) proposed by the admin at ${Number(r.value) / 1e8}${mv !== null ? `, ${pct(mv)}` : ""}${ov ? ` with the dividend override $${ov.amount}` : ""} (${sig}); evidence ${file}`;
}

/** By hand, with the admin key (audit F007): a day that cannot be priced and can no longer be skipped (the next day's
 *  cutoff has passed) carries the last settled value over — a day with no move: entries and exits of that day fill at
 *  that value and nobody gains or loses on it — with an evidence file that says why, and is settled at once (the
 *  admin may). The value is chained: the next day's move starts from this day's close, so this day's own move is not
 *  caught up later (as on Base, where such a day is proposed at the last value by hand). Refuses while the day can still be skipped, or when this host can price it (propose that instead);
 *  FORCE=1 overrides both, for a value the sources give but that is known to be wrong. */
async function adminRescue(pool, day, dataRoot, src) {
  const admin = keypairFrom(process.env.PERP_ADMIN_KEY_FILE);
  const st = await readPool(pool), now = await chainNow(), force = process.env.FORCE === "1";
  if (st.admin !== admin.publicKey.toBase58()) throw new Error(`PERP_ADMIN_KEY_FILE is ${admin.publicKey.toBase58()}, not the pool's admin ${st.admin}`);
  if (day !== st.lastSettled + 1) throw new Error(`day ${day} is not next in line (the next is ${st.lastSettled + 1})`);
  if (!st.lastSettled || !st.lastValue) throw new Error(`no settled value to carry over yet: day ${day} has to be priced or skipped`);
  const e = await readDay(pool, day);
  if (e?.state !== State.Scheduled) throw new Error(`day ${day} is not waiting for a proposal (state ${e?.state})`);
  const date = src.dateOf(e.cutoff);
  if (now < e.cutoff + PROPOSE_DELAY) throw new Error(`day ${day} (${date}): too soon after the bell`);
  const nx = day + 1 <= st.lastScheduled ? await readDay(pool, day + 1) : null;
  if (nx && now < nx.cutoff && !force) throw new Error(`day ${day} (${date}) can still be skipped until ${iso(nx.cutoff)}: skip it instead (solana-perp-admin-propose.sh skip ${pool.symbol} ${day})`);
  let r; try { r = await valueFor(pool, date, e.cutoff, now, src, chainInputs(pool, st, await settledContext(pool, st, src), dataRoot)); } catch (err) { r = { ok: false, reason: `the price sources failed: ${noUrl(err)}` }; }
  if (r.ok && !force) throw new Error(`day ${day} (${date}) has a value on this host (${Number(r.value) / 1e8}): propose it (solana-perp-admin-propose.sh ${pool.symbol} ${day} if past the cap), do not rescue`);
  const doc = { kind: "rescue", chain: CHAIN_KEY, pool: pool.address, symbol: pool.symbol, day, date, cutoff: e.cutoff, value: st.lastValue.toString(), carriedFromDay: st.lastSettled,
    reason: r.ok ? `forced by the admin (sources gave ${Number(r.value) / 1e8})` : r.reason, rescuedAt: iso(now),
    note: "No valid close could be proposed before this day's skip deadline. The last settled value is carried over: no move for this day; entries and exits fill at it. The next day's move starts from this day's close." };
  const { text, hash } = evidenceBytes(doc), file = path.join(dataDir(pool, dataRoot), `evidence-${day}.json`);
  writeAtomic(file, text);
  const sig = await send([await ix.propose(pool, day, admin.publicKey, st.lastValue, hash), await ix.settle(pool, day, admin.publicKey)], [admin]);
  return `day ${day} (${date}) rescued by the admin: last settled value ${Number(st.lastValue) / 1e8} carried over and settled (${sig}); evidence ${file}`;
}

async function runPool(pool, operator, dataRoot, src) {
  const now = await chainNow();
  let st = await readPool(pool);
  if (st.operator !== operator.publicKey.toBase58() && st.admin !== operator.publicKey.toBase58()) throw new Error(`the operator key ${operator.publicKey.toBase58()} is neither the pool's operator ${st.operator} nor its admin`);
  await scheduleAhead(pool, operator, st, now, src, await unsettledDays(pool, st));
  for (let i = 0; i < 4; i++) {
    st = await readPool(pool);
    const r = await advance(pool, operator, st, await chainNow(), dataRoot, src);
    log(pool, typeof r === "string" ? r : r.text);
    if (typeof r === "string" || r.did !== "settled") break;
  }
}

// ---------------------------------------------------------------- the demo replay pools (replay.mjs)
const DAY_LEN = coder.accounts.size("day");
const REPLAY_TICK_SECS = Number(process.env.PERP_REPLAY_TICK_SECS ?? 10);
const REPLAY_RUN_SECS = Number(process.env.PERP_REPLAY_RUN_SECS ?? 50);
const REPLAY_DAILY_SOL = Number(process.env.PERP_REPLAY_DAILY_SOL ?? 0.4);
const REPLAY_MIN_SOL = Number(process.env.PERP_REPLAY_MIN_SOL ?? 0.05), REPLAY_LOW_SOL = Number(process.env.PERP_REPLAY_LOW_SOL ?? 0.3);
/** What opening one more day costs: its Day account's rent and the fee (read once). */
let dayCost = null;
const dayCostSol = async () => (dayCost ??= ((await conn.getMinimumBalanceForRentExemption(DAY_LEN)) + 10_000) / 1e9);
/** Proposes or settles the next day in line of a replay pool: right after its cutoff, the value its replayed session
 *  gives (chained from the last settled value; days skipped on-chain since each add their own session), with its
 *  evidence file; after the dispute window, the settlement. Returns what it did (a string = nothing to do now). */
export async function advanceReplay(pool, operator, st, now, dataRoot, fx) {
  const day = st.lastSettled + 1;
  if (day > st.lastScheduled) return "nothing scheduled";
  const e = await readDay(pool, day);
  if (!e) return `day ${day} has no account`;
  if (e.state === State.Scheduled) {
    if (now < e.cutoff) return `day ${day} closes at ${iso(e.cutoff)}`;
    const skipped = []; let lastDay = 0;
    for (let d = st.lastSettled; d >= 1; d--) {
      const x = await readDay(pool, d);
      if (x?.state === State.Settled) { lastDay = d; break; }
      if (x?.state !== State.Skipped) break;
      skipped.unshift(d);
    }
    const r = replayValue(fx, st.lastValue, day, st.lastValue === 0n ? [] : skipped);
    const mv = overCap(st.lastValue, r.value, st.maxMoveBps);
    if (mv !== null) {
      notify(`${title(pool)}: day ${day} would move ${pct(mv)}, past the ${st.maxMoveBps / 100} % cap`, `The replay file ${fx.file} gives a move the operator cannot propose; check the file.`, `perp-overcap-${pool.label}-${day}`, 360);
      return `day ${day} held: ${pct(mv)} is past the operator's cap`;
    }
    const doc = replayEvidence({ pool, fx, day, cutoff: e.cutoff, lastValue: st.lastValue, lastDay, r });
    const { text, hash } = evidenceBytes(doc);
    writeAtomic(path.join(dataDir(pool, dataRoot), `evidence-${day}.json`), text);
    const sig = await send([await ix.propose(pool, day, operator.publicKey, r.value, hash)], [operator]);
    return { did: "proposed", text: `day ${day} proposed ${Number(r.value) / 1e8} (replays ${doc.date}${st.lastValue ? `, ${spct(st.lastValue, r.value)}` : ", the first close"}) (${sig})` };
  }
  if (e.state === State.Proposed) {
    if (now < e.proposedAt + st.disputeWindowSecs) return `day ${day} in dispute window until ${iso(e.proposedAt + st.disputeWindowSecs)}`;
    const sig = await send([await ix.settle(pool, day, operator.publicKey)], [operator]);
    return { did: "settled", text: `day ${day} settled at ${Number(e.value) / 1e8} (${sig})` };
  }
  return `day ${day} in unexpected state ${e.state}`;
}

/** One pass over a replay pool: propose / settle what is due, then the on-demand clock (onDemandPlan): open an idle day
 *  when none is open (within the budget), or move the open day's cutoff earlier once a request is in it. */
export async function replayTick(pool, operator, dataRoot, fx) {
  const me = operator.publicKey.toBase58();
  let st = await readPool(pool);
  if (st.admin !== me) throw new Error(`the replay key ${me} is not the pool's admin (${st.admin}): only the admin can move a day's cutoff earlier`);
  for (let i = 0; i < 6; i++) {
    const r = await advanceReplay(pool, operator, st, await chainNow(), dataRoot, fx);
    // a tick every few seconds: "closes at …" / "in dispute window …" only when it changes
    if (typeof r !== "string" || lastSaid.get(pool.address) !== r) log(pool, typeof r === "string" ? r : r.text);
    if (typeof r === "string") { lastSaid.set(pool.address, r); break; }
    st = await readPool(pool);
  }
  const now = await chainNow(), lamports = await conn.getBalance(operator.publicKey, "confirmed"), sol = lamports / 1e9;
  const b = replayBudget(path.join(dataDir(pool, dataRoot), "replay-budget.json"), lamports, REPLAY_DAILY_SOL);
  if (sol < REPLAY_LOW_SOL) notify(`${title(pool)}: the replay key has ${sol.toFixed(3)} SOL`, `Top up ${me} on devnet: each demo day opened costs ~0.0079 SOL of rent.${sol < REPLAY_MIN_SOL ? " Under the minimum: no new day is opened until then." : ""}`, `perp-replay-sol-${pool.label}`, 360);
  const open = await currentDay(pool, st, now);
  const plan = onDemandPlan({ now, open, requests: !!open && hasRequests(open, st), canOpen: sol >= REPLAY_MIN_SOL && b.leftSol >= (await dayCostSol()), daySecs: pool.replay.daySecs, idleSecs: pool.replay.idleSecs });
  if (plan.open) {
    const day = st.lastScheduled + 1, sig = await send([await ix.schedule(pool, day, operator.publicKey, plan.open)], [operator]);
    log(pool, `opened day ${day}, idle until a request (cutoff ${iso(plan.open)}; ${b.spentSol.toFixed(4)} of ${REPLAY_DAILY_SOL} SOL spent today) (${sig})`);
  } else if (plan.close) {
    const { day, cutoff } = plan.close, sig = await send([await ix.reschedule(pool, day, operator.publicKey, cutoff, day < st.lastScheduled ? day + 1 : null)], [operator]);
    log(pool, `day ${day} has a request: its close moved to ${iso(cutoff)} (${sig})`);
  } else if (plan.held) {
    if (lastSaid.get(`${pool.address}:held`) !== b.state.date) { lastSaid.set(`${pool.address}:held`, b.state.date); log(pool, `no open day: ${plan.held} (${b.spentSol.toFixed(4)} SOL spent today)`); }
    if (!b.state.alerted) { notify(`${title(pool)}: the demo pool's daily budget is spent`, `${b.spentSol.toFixed(4)} SOL spent today (PERP_REPLAY_DAILY_SOL ${REPLAY_DAILY_SOL}${sol < REPLAY_MIN_SOL ? `; the key has ${sol.toFixed(3)} SOL` : ""}): no new demo day opens until tomorrow (UTC). Requests to it are refused until then.`, `perp-replay-budget-${pool.label}-${b.state.date}`, 1440); budgetAlerted(b); }
  }
}
const lastSaid = new Map();

async function runReplay(dataRoot) {
  const pools = selectedReplayPools();
  if (!pools.length) throw new Error(`solana-perps ${CHAIN_KEY}: no replay pool (replayPools)`);
  const operator = keypairFrom(process.env.PERP_REPLAY_OPERATOR_KEY_FILE ?? process.env.SOLANA_PERP_OPERATOR_KEY_FILE);
  const fx = new Map(pools.map((p) => [p.address, loadFixture(p.replay.fixture)]));
  const until = Date.now() + REPLAY_RUN_SECS * 1000;
  for (;;) {
    for (const pool of pools) {
      try { await replayTick(pool, operator, dataRoot, fx.get(pool.address)); failStreak(pool, dataRoot, "replay", null); }
      catch (e) { log(pool, `FAILED: ${noUrl(e)}`); try { failStreak(pool, dataRoot, "replay", e); } catch {} }
    }
    if (Date.now() + REPLAY_TICK_SECS * 1000 >= until) return;
    await new Promise((r) => setTimeout(r, REPLAY_TICK_SECS * 1000));
  }
}

async function status(pool) {
  const st = await readPool(pool), now = await chainNow();
  const next = st.lastSettled + 1 <= st.lastScheduled ? await readDay(pool, st.lastSettled + 1) : null;
  return `last settled ${st.lastSettled} at ${Number(st.lastValue) / 1e8}, scheduled through ${st.lastScheduled} (last cutoff ${iso(st.lastCutoff)}), next ${next ? `day ${next.day} state ${next.state} cutoff ${iso(next.cutoff)}` : "none"}; tiers ${st.tiers.map((t) => `${t.isLong ? "L" : "S"}${t.c}:${Number(t.held) / 1e8}`).join(" ")}; chain now ${iso(now)}`;
}

/** A cron run still going after `secs` (an RPC that stops answering keeps a send polling for its confirmation, with
 *  no end of its own) logs, sends a Telegram (one per 6 h) and exits 3, instead of holding the lock — and with it every
 *  later tick — silently. Nothing is lost by stopping: every run starts over from the chain's state. The crontab wraps
 *  the run in `timeout` a minute longer, for a process too stuck to run this timer. */
export function armDeadline(mode, secs = RUN_DEADLINE_SECS) {
  if (!(secs > 0)) return null;
  return setTimeout(async () => {
    log(null, `FAILED: ${mode} still running after its ${secs} s deadline (PERP_RUN_DEADLINE_SECS) — stopping; the next tick starts over from the chain`);
    try {
      notify(`Perp ${CHAIN_KEY}: ${mode} stopped at its ${secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs} s`} deadline`,
        `A ${mode} run was still going after ${secs} s and stopped itself (exit 3); cron starts the next one. Usually the RPC is not answering (a send waits for its confirmation). Each run that hits the deadline logs it; this alert repeats every 6 h at most.\n(看 log:VPS ~/logs/perp-${CHAIN_KEY}.log 或東京 logs/verify-cron-solana-perp.log)`,
        `perp-deadline-${CHAIN_KEY}-${mode}`, 360);
      await notifyFlush();
    } finally { process.exit(3); }
  }, secs * 1000);
}

async function main() {
  guardProcess((...a) => log(null, ...a));
  assertPaperKey();   // ALPACA_ENV_FILE naming a live trading key: refuse to start (prices.mjs)
  const mode = process.argv[2] ?? "run";
  if (mode === "run" || mode === "verify") armDeadline(mode);
  const dataRoot = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
  if (mode === "replay") { armDeadline(mode, REPLAY_RUN_SECS + 40); return runReplay(dataRoot); }
  const src = sourcesFor();
  const pools = selectedPools();
  if (mode === "status") { for (const p of [...pools, ...selectedReplayPools()]) log(p, await status(p)); return; }
  if (mode === "skip" || mode === "admin-propose" || mode === "admin-rescue") {
    const day = Number(process.argv[3]);
    if (!day) throw new Error(`usage: PERP_SYMBOL=<SYM> perp.mjs ${mode} <day>`);
    if (pools.length !== 1) throw new Error(`${mode} is for one pool: set PERP_SYMBOL to one of ${POOLS.map((p) => p.symbol).join(", ")}`);
    if (mode === "skip") { const op = keypairFrom(process.env.SOLANA_PERP_OPERATOR_KEY_FILE); log(pools[0], `skip day ${day}: ${await send([await ix.skip(pools[0], day, op.publicKey)], [op])}`); }
    else if (mode === "admin-rescue") log(pools[0], await adminRescue(pools[0], day, dataRoot, src));
    else log(pools[0], await adminPropose(pools[0], day, dataRoot, src));
    return;
  }
  const operator = mode === "verify" ? null : keypairFrom(process.env.SOLANA_PERP_OPERATOR_KEY_FILE);
  let failed = 0;
  for (const pool of pools) {
    try {
      if (mode === "verify") log(pool, await verify(pool, dataRoot, src));
      else await runPool(pool, operator, dataRoot, src);
      failStreak(pool, dataRoot, mode, null);
    } catch (e) { failed++; log(pool, `FAILED: ${noUrl(e)}`); try { failStreak(pool, dataRoot, mode, e); } catch {} }
  }
  if (failed) throw Object.assign(new Error(`${failed} of ${pools.length} pool(s) failed`), { perPool: true });
}

function runStreak(err) {
  const dir = path.join(process.env.DATA_DIR ?? path.join(process.cwd(), "data"), "perp", CHAIN_KEY);
  const f = path.join(dir, `failing-run-${process.argv[2] ?? "run"}.json`);
  if (!err || err.perPool) { try { fs.unlinkSync(f); } catch {} return; }
  fs.mkdirSync(dir, { recursive: true });
  let st = null; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const now = Math.floor(Date.now() / 1000);
  if (!st?.since) st = { since: now };
  st.last = noUrl(err);
  writeAtomic(f, JSON.stringify(st));
  if (now - st.since >= FAIL_ALERT_SECS) notify(`Perp ${CHAIN_KEY}: every ${process.argv[2] ?? "run"} failing for ${Math.round((now - st.since) / 60)} min`, st.last, `perp-failing-run-${CHAIN_KEY}-${process.argv[2] ?? "run"}`, 360);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(async () => { try { runStreak(null); } catch {} await notifyFlush(); process.exit(0); },
    async (e) => { log(null, `FAILED: ${noUrl(e)}`); try { runStreak(e); } catch {} await notifyFlush(); process.exit(1); });
}
