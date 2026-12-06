// The token value of a session for the Solana perp pool — since 2026-12-04 the Base pools' rule, the same for every
// issuer (server/total-return.mjs): the last settled value times the stock's total-return move since,
//   move = (official close + dividend going ex that session − previous close) / previous close
// from Yahoo's daily bars, the close confirmed by Alpaca's SIP daily close (Nasdaq a third check), the dividend by a
// second source (Alpaca's corporate actions; Nasdaq keeps no dividend history for SPY, so a SPY day's "no dividend" is
// Alpaca's and Yahoo's after its end-of-day update, ~7 h after the bell) — what Yahoo calls the adjusted close.
// 8-decimal fixed point; one session: floor(lastValue × (1e6 + move in ppm, floored) / 1e6); days skipped in between:
// floor per step over every daily bar that exists. The first settlement of a pool proposes the close itself.
//
// Why no longer close × the issuer's multiplier (the rule until 2026-12-04): xStocks raise SPYx's ScaledUiAmount
// multiplier on a dividend's PAYMENT date (2026-10-31 13:45 UTC, +0.17 %, net of withholding), weeks after its ex-date
// (2026-09-18). With value = close × multiplier the pool fell by the dividend on the ex-date and jumped back on the
// payment date — a predictable transfer between the sides (short across the ex-date, long across the multiplier
// change). The owner chose a value that depends on no issuer: the multiplier is not read any more.
// The first value under this rule chains from the pool's last settled value (close × multiplier, as settled until
// then), so there is no jump; the days settled before are untouched. The value is no longer absolute: a skipped day
// is spanned by the next one (its move and dividend included), and a day the admin rescued (the last value carried
// over) is a settled day like any other — the next day's move starts from its close, as on Base.
import crypto from "node:crypto";
import { SCALE } from "../total-return.mjs";

export { SCALE };

/** The signed move from `last` to `value` in bps when it is past `capBps` (the program's test for a proposal only the
 *  admin may send), else null. Nothing is past the cap before the first settlement. */
export function overCap(last, value, capBps) {
  if (!last) return null;
  const d = value > last ? value - last : last - value;
  return d * 10_000n > last * BigInt(capBps) ? Number(((value - last) * 10_000n) / last) : null;
}

/** How `value` follows from the evidence, in words a reader can redo by hand (the case that applied). */
function formulaOf(first, gap) {
  const ppm = "movePpm = floor((round((close + dividend) x 1e4) - round(prevClose x 1e4)) x 1e6 / round(prevClose x 1e4))";
  const div = "; the dividend in it is the one the arithmetic uses (dividends[].used); dividends[] says how each was confirmed, its `amount` being the confirming source's (within $0.0005 of it)";
  if (first) return "the first settlement: value = round(close x 1e4) x 1e4";
  if (gap) return `days skipped since the last settled one: value = lastValue, then for each step of sessions[0].gapSteps in order value = floor(value x round((close + dividend) x 1e4) / round(prevClose x 1e4)), with each step's prevClose, close and dividend${div}`;
  return `one session since the last settled one: value = floor(lastValue x (1e6 + movePpm) / 1e6), ${ppm}, with sessions[0].prevClose, close and dividend${div}`;
}

/**
 * The value of `pool`'s token at the session on `date` (closing bell `cutoff`). { ok: true, value, doc } or
 * { ok: false, reason, alert, conflict, wait, dispute }.
 * `opts.lastValue` / `opts.lastDate`: the pool's last settled value and the NY date of that day (0n / null before the
 * first settlement); `opts.closedSessions`: the sessions skipped on-chain since then (the only sessions whose missing
 * bars may be taken as an unscheduled closure, and only once Nasdaq lacks them too); `opts.knownCloses`: the closes this
 * host recorded (a previous close Yahoo now gives differently holds the day); `opts.dividendOverrides`: a human's
 * dividend for a day (the pool's dividends.json, written by the admin's dividend override).
 * `doc` is the evidence: the previous close, the close, the dividend and the move of every session, how the close was
 * confirmed (official: Yahoo, Alpaca's SIP close, Nasdaq) and each dividend (dividends), and the raw responses (Yahoo's
 * chart, Alpaca's bar and corporate actions, Nasdaq's dividend history); its sha256 goes on-chain.
 */
export async function valueFor(pool, date, cutoff, now, sources, { lastValue = 0n, lastDate = null, closedSessions = [], knownCloses = null, dividendOverrides = {} } = {}) {
  // confirmPrevClose: a close the chain starts from that this host has no record of (a rescued day, the verifier's first
  // day) must be official itself (total-return.mjs; audit 2026-12-04 M2)
  const c = await sources.chainValue(pool.symbol, date, lastValue, lastDate, now, { closedSessions, knownCloses, dividendOverrides, confirmPrevClose: true });
  // `conflict`: the sources now contradict a value (Nasdaq's close on another cent, a dividend two sources list): a
  // verifier rejects on it; `dispute`: only a human can settle a dividend (the admin's dividend override), the one going
  // ex on `disputeDate` — a skipped day's, inside the move, or `date`'s own
  if (!c.ok) {
    const disputeDate = c.dispute ? String(c.reason).match(/going ex on (\d{4}-\d{2}-\d{2})/)?.[1] ?? date : null;
    return { ok: false, reason: c.reason, alert: !!c.alert, conflict: !!c.conflict, wait: c.wait ?? null, dispute: !!c.dispute, disputeDate };
  }
  const last = c.details[c.details.length - 1];
  if (last?.official?.agreed !== true) {
    return { ok: false, alert: true, reason: `the ${date} close is not confirmed as official (${last?.official?.rule ?? last?.crossCheck?.note ?? "no confirming source"}) — holding until two sources agree to the cent` };
  }
  if (!(last.close > 0) || !(c.value > 0n)) return { ok: false, alert: true, reason: `${date}: the close ${last.close} gives the value ${c.value}, not a price` };
  const first = lastValue === 0n || lastDate === null, steps = c.details[0]?.gapSteps ?? null;
  // the dividend each date's arithmetic uses (audit 2026-12-04 L4): over a gap its steps' (a session's own `dividend`
  // there is set to the last step's: the target day's as used, not Yahoo's raw figure); otherwise the session's own
  const sessions = steps ? [{ ...c.details[0], dividend: steps[steps.length - 1].dividend }, ...c.details.slice(1)] : c.details;
  const used = Object.fromEntries((steps ?? sessions).map((x) => [x.date, x.dividend]));
  const doc = {
    rule: "total-return", symbol: pool.symbol, token: pool.tokenSymbol, date, cutoff, from: first ? null : lastDate, lastValue: lastValue.toString(), value: c.value.toString(), close: last.close,
    formula: formulaOf(first, !first && !!steps), sessions, dividends: c.dividends.map((d) => ({ ...d, used: used[d.date] ?? null })), evidence: c.evidence,
  };
  return { ok: true, value: c.value, doc };
}

/** The evidence file's bytes and their sha256 (the 32 bytes proposed on-chain). */
export function evidenceBytes(doc) {
  const text = JSON.stringify(doc);
  return { text, hash: crypto.createHash("sha256").update(text).digest() };
}
