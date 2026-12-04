// The token value both perp jobs propose and both verifiers recompute (Base: server/evm/perp.mjs, Solana:
// server/solana-perp/value.mjs): the last settled value times each session's total-return move since, the same for
// every stock and every issuer — whatever an issuer does with a dividend (xStocks raise their multiplier on the
// payment date, weeks after the ex-date) never enters it.
//   move of a session = (close + dividend going ex that session − previous close) / previous close, closes in
//   1/10,000 $ on today's share basis (Yahoo restates earlier closes after a split), what Yahoo calls the adjusted close.
//   * one session since the last settled one: closeMove (prices.mjs) with the official rule — its move in ppm, floored —
//     and value = lastValue × (1e6 + ppm) / 1e6, floored;
//   * days skipped in between (a data problem, or a closure the NYSE table cannot know about): every daily bar that
//     exists from the last settled close to this one, value = lastValue × Π (close + dividend) / previous close,
//     floored per step (gapMove); a session with no bar is a day that never traded — on Solana only once the day was
//     skipped on-chain and Nasdaq lacks it too (`closedSessions`, as closeMove checks it);
//   * the first settlement of a pool (no value yet): the close itself, 8 decimals.
// Only the target close is official (Yahoo on one cent with Alpaca's SIP close, Nasdaq a third check: officialClose);
// the previous close must be the one this host recorded when that day settled (`knownCloses`, unless a split that day
// explains the difference); every dividend — "none" included — is confirmed by a second source (confirmDividends) or
// set by a human (`dividendOverrides`, the pool's dividends.json); a dividend above MAX_DIVIDEND_YIELD of the close
// waits for a human. This module was Base's valueFor (2026-12-03); Solana uses it from 2026-12-04 on.
import fs from "node:fs";
import path from "node:path";
import { closeMove, yahooDaily, nasdaqClose, officialClose, confirmDividends, addDays, SECOND_SOURCE_GRACE_SECS } from "./prices.mjs";

export const SCALE = 100_000_000n;   // token values carry 8 decimals
export const PPM = 1_000_000n;
const c4 = (x) => BigInt(Math.round(x * 10_000));
const r4 = (x) => Math.round(x * 10_000) / 10_000;
// A dividend adds to the move (confirmed by a second source first: confirmDividends); a large one waits for a human
// even then (these stocks pay well under 1 % a quarter)
export const MAX_DIVIDEND_YIELD = Number(process.env.PERP_MAX_DIVIDEND_PCT ?? 2) / 100;

/** Floored total-return move in ppm, the same integer arithmetic as closeMove (prices.mjs). */
export const movePpmOf = (prevClose, close, dividend) => {
  const p0 = BigInt(Math.round(prevClose * 10_000)), p1 = BigInt(Math.round((close + dividend) * 10_000)), num = (p1 - p0) * PPM, q = num / p0;
  return num % p0 !== 0n && num < 0n ? q - 1n : q;
};
/** One step of a gap: value × (close + dividend) / previous close, in 1/10,000 $, floored. */
export const gapStep = (value, step) => (value * c4(step.close + step.dividend)) / c4(step.prevClose);
/** A hold as valueFor returns it: the reason and what the caller needs to act on it (alert now, what it waits for,
 *  whether the sources now contradict a value, whether only a human can settle the day). */
export const heldBy = (x, prefix = "") => ({ ok: false, reason: prefix + x.reason, alert: !!x.alert, wait: x.wait ?? null, conflict: !!x.conflict, dispute: !!x.dispute });

/**
 * The total-return move of `symbol` from the close of `fromDate` to the close of `toDate` over the daily bars that
 * exist, with the same guards as closeMove on the target close (final bar, the official close rule). `cal` =
 * { sessions(from, to) } (the NYSE table, or a local test's fake one). `closedSessions` (Solana): when given, a session
 * of the table between the two with no bar is accepted only if it is in that list (skipped on-chain) AND Nasdaq's table
 * has no row for it while carrying the bar before the gap — both sources agree the day never traded (closeMove's rule);
 * otherwise the day holds. Without it (Base) the bars that exist are taken as they are.
 */
export async function gapMove(symbol, fromDate, toDate, now, cal, { closedSessions = null } = {}) {
  const [s] = await cal.sessions(toDate, toDate);
  if (!s) return { ok: false, alert: true, reason: `${toDate} is not a session` };
  const { bars, raw, url, lastTradeTs } = await yahooDaily(symbol, addDays(fromDate, -7), toDate);
  let i0 = bars.findIndex((b) => b.date === fromDate);
  // the last settled day never traded (a closure the admin rescued): chain from the bar before it, once Nasdaq agrees (below)
  if (i0 < 0 && closedSessions?.includes(fromDate)) i0 = bars.findLastIndex((b) => b.date < fromDate);
  const i1 = bars.findIndex((b) => b.date === toDate);
  if (i0 < 0) return { ok: false, alert: true, reason: `no ${symbol} bar for the last settled close ${fromDate}` };
  if (i1 <= i0) return { ok: false, wait: "yahoo", reason: `no ${symbol} daily close for ${toDate} yet` };
  if (lastTradeTs != null && lastTradeTs < s.close) return { ok: false, reason: `the ${toDate} bar is not final yet` };
  const cur = bars[i1];
  let nasdaq;
  try { nasdaq = { value: await nasdaqClose(symbol, toDate) }; } catch (e) { nasdaq = { error: e }; }
  let closed = null;
  if (closedSessions) {
    const have = new Set(bars.slice(i0, i1 + 1).map((b) => b.date));
    const missing = (await cal.sessions(addDays(bars[i0].date, 1), addDays(toDate, -1))).map((x) => x.date).filter((d) => !have.has(d));
    if (missing.length) {
      const pastGrace = now >= s.close + SECOND_SOURCE_GRACE_SECS;
      const unskipped = missing.filter((d) => !closedSessions.includes(d));
      if (unskipped.length) return { ok: false, alert: true, reason: `yahoo has no bar for ${unskipped.join(", ")}, which was not skipped on-chain — a session is missing from the response` };
      const nd = nasdaq.value;
      if (nasdaq.error) return { ok: false, alert: pastGrace, reason: `second source unreachable (${String(nasdaq.error?.message ?? nasdaq.error).replace(/https?:\/\/\S+/g, "<url>").slice(0, 80)}): it has to confirm that ${missing.join(", ")} did not trade` };
      if (!nd) return { ok: false, alert: pastGrace, reason: `yahoo has no bar for ${missing.join(", ")} (skipped as closed); waiting for Nasdaq's ${toDate} close to confirm that it did not trade either` };
      const traded = missing.filter((d) => nd.dates?.includes(d));
      if (traded.length) return { ok: false, alert: true, reason: `yahoo has no bar for ${traded.join(", ")} but Nasdaq has a close for it — a session is missing from the yahoo response, not a closure` };
      const before = bars.filter((b) => b.date < missing[0]).pop()?.date;
      if (!before || !nd.dates?.includes(before)) return { ok: false, alert: true, reason: `Nasdaq's table does not reach back to ${before ?? fromDate}, the bar before the closed ${missing.join(", ")}: it cannot confirm the closure` };
      closed = missing;
    }
  }
  const o = await officialClose(symbol, toDate, cur.close, now, nasdaq);
  if (!o.ok) return o;
  // each session's step (chainValue chains them, floor per step, with each one's confirmed dividend)
  const steps = bars.slice(i0 + 1, i1 + 1).map((b, k) => ({ date: b.date, prevClose: r4(bars[i0 + k].close), close: r4(b.close), dividend: r4(b.dividend) }));
  return {
    ok: true,
    detail: { symbol, source: "yahoo", date: toDate, close: r4(cur.close), prevDate: bars[i0].date, prevClose: r4(bars[i0].close), dividend: r4(cur.dividend), gapSteps: steps, lastTradeTs, crossCheck: o.crossCheck, official: o.official, ...(closed ? { closedSessions: closed } : {}) },
    evidence: { source: url, response: raw },
    moreEvidence: o.evidence,
  };
}

/**
 * The value of `symbol` for the session on `date`, chained from `lastValue` (8 decimals) settled on `lastDate` — or
 * the close itself when there is none yet. `cal` = { sessions(from, to) }. Options: `knownCloses` ({ date: close } this
 * host recorded), `dividendOverrides` ({ date: { amount, reason } }, a human's), `maxDividendYield`, `closedSessions`
 * (Solana: the sessions skipped on-chain since the last settled one; see gapMove and closeMove).
 * { ok: true, value, details, dividends, evidence } — `details`: each close's detail (prevClose, close, dividend,
 * movePpm or gapSteps, crossCheck, official), `dividends`: how each dividend was confirmed, `evidence`: the raw source
 * responses — or a hold { ok: false, reason, alert, wait, conflict, dispute }. The caller checks `official` last.
 */
export async function chainValue(symbol, date, lastValue, lastDate, now, { cal, knownCloses = null, dividendOverrides = {}, maxDividendYield = MAX_DIVIDEND_YIELD, closedSessions = null, confirmPrevClose = false } = {}) {
  const evidence = [], details = [], cs = closedSessions ?? [];
  let value, steps = null, single = null;
  if (lastValue === 0n || lastDate === null) {
    const m = await closeMove(symbol, date, now, null, { official: true, closedSessions: cs });
    if (!m.ok) return heldBy(m);
    details.push(m.detail); evidence.push(m.evidence, ...(m.moreEvidence ?? []));
    value = BigInt(Math.round(m.detail.close * 10_000)) * (SCALE / 10_000n);
  } else {
    const between = await cal.sessions(addDays(lastDate, 1), date);
    if (!between.length || between[between.length - 1].date !== date) return { ok: false, alert: true, reason: `${date} is not a session after ${lastDate}` };
    if (between.length === 1) {
      const m = await closeMove(symbol, date, now, null, { official: true, closedSessions: cs });
      if (!m.ok) return heldBy(m, `${date}: `);
      details.push({ ...m.detail, movePpm: m.value }); evidence.push(m.evidence, ...(m.moreEvidence ?? []));
      single = m;
      steps = [{ date: m.detail.date, prevClose: m.detail.prevClose, close: m.detail.close, dividend: m.detail.dividend }];
    } else {
      // Skipped days in between — a data problem, or a closure the rule-based calendar cannot know about: take the
      // move from the last settled close straight to this one over the daily bars that actually exist, so a day that
      // never traded is simply not there (closeMove would wait forever for its bar).
      const g = await gapMove(symbol, lastDate, date, now, cal, { closedSessions });
      if (!g.ok) return heldBy(g);
      details.push(g.detail); evidence.push(g.evidence, ...(g.moreEvidence ?? []));
      steps = g.detail.gapSteps;
    }
  }
  // Inputs the close's confirmation never sees (audit 11-22 F003): the move is (close + dividend) / previous close, and
  // only the close is checked against Alpaca and Nasdaq. The previous close must be the one this host recorded when that
  // day settled — Yahoo rewriting it (a split, a data error) waits for a human; a dividend over the cap waits too, and
  // every dividend, "none" included, needs confirming (confirmDividends; the NVDA 2026-12-02 incident).
  // `from`: the session whose close the move starts from — the last settled one, or (Solana) the bar before it when it
  // never traded (a closure the admin rescued: gapMove, closeMove with `closedSessions`)
  const prev = details[0], from = prev?.prevDate ?? lastDate;
  // Yahoo restates every earlier close on the new share basis from a split's day on: the split it reports for this
  // session explains a difference exactly (10:1 → the old close is a tenth)
  const sm = String(prev?.split ?? "").match(/^(\d+(?:\.\d+)?)[:/](\d+(?:\.\d+)?)$/), ratio = sm ? Number(sm[1]) / Number(sm[2]) : NaN;
  if (knownCloses && lastDate && knownCloses[from] != null && prev?.prevClose != null && Math.abs(prev.prevClose - knownCloses[from]) > 0.005) {
    const bySplit = Number.isFinite(ratio) && ratio > 0 && Math.abs(prev.prevClose * ratio - knownCloses[from]) <= 0.005 * Math.max(1, ratio);
    if (!bySplit) return { ok: false, alert: true, reason: `Yahoo now gives ${prev.prevClose} for the ${from} close, but ${knownCloses[from]} was recorded when that day settled, and no split on ${date} explains it: holding until Yahoo agrees again (a human who has checked the right close can write it into closes.json in this pool's data folder on both hosts)` };
  }
  // `confirmPrevClose` (Solana): a close this host has no record of — a day the admin rescued (settled at once, never
  // proposed with its close nor verified), the verifier's first day, a lost data folder — must be official itself
  // before a value is chained from it: the same rule as any close (officialClose: Yahoo on one cent with Alpaca's SIP
  // close, Nasdaq a third check), on Yahoo's close as it stood that day (a split on `date` restated it: undone first).
  // Nasdaq on another cent is a conflict: a verifier rejects a proposal chained from that close.
  if (confirmPrevClose && lastDate && from && prev?.prevClose != null && knownCloses?.[from] == null) {
    let nd; try { nd = { value: await nasdaqClose(symbol, from) }; } catch (e) { nd = { error: e }; }
    const asThen = Number.isFinite(ratio) && ratio > 0 ? prev.prevClose * ratio : prev.prevClose;
    const o = await officialClose(symbol, from, asThen, now, nd);
    if (!o.ok) return { ok: false, reason: `the ${from} close the move starts from (${r4(asThen)}) has no record on this host and is not confirmed: ${o.reason}`, alert: !!o.alert, wait: o.wait ?? null, conflict: !!o.conflict, dispute: false };
    details[0] = { ...details[0], prevOfficial: o.official, prevCrossCheck: o.crossCheck };
    evidence.push(...o.evidence);
  }
  // The dividend each session of the move adds back: Yahoo's once confirmed, or a human's where an override stands
  const divs = steps ? await confirmDividends(symbol, steps, { now, overrides: dividendOverrides }) : { ok: true, checks: [], evidence: [], amounts: {} };
  if (!divs.ok) return heldBy(divs, steps.length === 1 ? `${date}: ` : "");
  evidence.push(...divs.evidence);
  const used = steps ? steps.map((s) => ({ ...s, dividend: divs.amounts[s.date] ?? s.dividend })) : null;
  for (const step of used ?? details) {
    if (!Number.isFinite(step.dividend) || step.dividend < 0 || !(step.close > 0)) {
      return { ok: false, alert: true, reason: `${step.date}: a dividend of ${step.dividend} on a close of ${step.close} — not a usable number: holding for a human` };
    }
    if (step.dividend > 0 && step.dividend / step.close > maxDividendYield) {
      return { ok: false, alert: true, reason: `${step.date}: a dividend of ${step.dividend}, ${((step.dividend / step.close) * 100).toFixed(2)} % of the close — over the ${maxDividendYield * 100} % this job takes without a human (if it is real, raise PERP_MAX_DIVIDEND_PCT on both hosts for that day)` };
    }
  }
  if (single) {
    const s = used[0], ppm = s.dividend === steps[0].dividend ? BigInt(single.value) : movePpmOf(s.prevClose, s.close, s.dividend);
    if (s.dividend !== steps[0].dividend) details[0] = { ...details[0], dividend: s.dividend, movePpm: Number(ppm), yahooDividend: steps[0].dividend };
    value = lastValue * (PPM + ppm) / PPM; // floor; a move is always > −100 %
  } else if (used) {
    value = used.reduce(gapStep, lastValue);   // floor per step
    details[0] = { ...details[0], gapSteps: used };
  }
  return { ok: true, value, details, dividends: divs.checks, evidence };
}

// ---------------------------------------------------------------- this host's records, in a pool's data folder
const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };

/** The close of each session this host proposed or verified (NY date → close), from the evidence files in `dir` and its
 *  closes.json: chainValue holds a day whose previous close Yahoo now reports differently (audit 11-22 F003). An
 *  evidence file's close is its last session's (a rescue file has none). */
export function knownClosesIn(dir) {
  const out = {};
  let files = []; try { files = fs.readdirSync(dir); } catch { return out; }
  for (const f of files) {
    if (!/^evidence-\d+\.json$/.test(f)) continue;
    try { const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); const last = d.sessions?.[d.sessions.length - 1]; if (d.date && last?.close != null) out[d.date] = last.close; } catch {}
  }
  try { Object.assign(out, JSON.parse(fs.readFileSync(path.join(dir, "closes.json"), "utf8"))); } catch {}
  return out;
}
/** Records the close of a value this host recomputed (the verifier's, which writes no evidence file): closes.json in
 *  `dir`, the newest 90 dates. */
export function recordCloseIn(dir, date, doc) {
  const last = doc?.sessions?.[doc.sessions.length - 1];
  if (last?.close == null) return;
  const f = path.join(dir, "closes.json");
  let m = {}; try { m = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  m[date] = last.close;
  writeAtomic(f, JSON.stringify(Object.fromEntries(Object.keys(m).sort().slice(-90).map((k) => [k, m[k]]))));
}
/** Drops `date` from closes.json in `dir` (a verifier that rejects a proposal it once matched must not keep its close
 *  as the record a later value is chained from: audit 2026-12-04 M2). */
export function forgetCloseIn(dir, date) {
  const f = path.join(dir, "closes.json");
  let m; try { m = JSON.parse(fs.readFileSync(f, "utf8")); } catch { return; }
  if (!m || typeof m !== "object" || !(date in m)) return;
  delete m[date];
  writeAtomic(f, JSON.stringify(m));
}
/** A human's dividend decisions for a pool: dividends.json in `dir`, { "<date>": { amount, reason, at } }, read by the
 *  job, the verifier and the admin alike (chainValue uses them instead of the sources for that day and says so in the
 *  evidence). Entries without a finite amount >= 0 and a reason are ignored. */
export function dividendOverridesIn(dir) {
  let m = null; try { m = JSON.parse(fs.readFileSync(path.join(dir, "dividends.json"), "utf8")); } catch { return {}; }
  return Object.fromEntries(Object.entries(m && typeof m === "object" ? m : {}).filter(([d, o]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && typeof o?.amount === "number" && Number.isFinite(o.amount) && o.amount >= 0 && typeof o?.reason === "string" && o.reason.trim()));
}
/** Writes one day's dividend decision into dividends.json in `dir` (created if missing); returns the file. */
export function writeDividendOverrideIn(dir, date, o) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "dividends.json");
  let m = {}; try { m = JSON.parse(fs.readFileSync(f, "utf8")) ?? {}; } catch {}
  m[date] = o;
  writeAtomic(f, JSON.stringify(m));
  return f;
}
/** The admin's dividend override from the environment: PERP_DIVIDEND (dollars a share, 0 = none) and
 *  PERP_DIVIDEND_REASON (required: it goes into the evidence). null when PERP_DIVIDEND is unset; throws on a bad one. */
export function dividendOverrideFromEnv(env = process.env) {
  if (env.PERP_DIVIDEND == null || env.PERP_DIVIDEND === "") return null;
  if (!/^\d+(\.\d{1,6})?$/.test(env.PERP_DIVIDEND)) throw new Error(`PERP_DIVIDEND=${env.PERP_DIVIDEND} is not an amount in dollars (e.g. 0.25)`);
  const reason = String(env.PERP_DIVIDEND_REASON ?? "").trim();
  if (reason.length < 8) throw new Error("PERP_DIVIDEND needs PERP_DIVIDEND_REASON: why this amount (it is published in the evidence)");
  return { amount: Number(env.PERP_DIVIDEND), reason: reason.slice(0, 300) };
}
