// The token value of a session for the Solana perp pool: the official close times the issuer's multiplier in effect
// at that close, 8-decimal fixed point (SPY 732.92 x 1.007474126658766 = 738.39793691… → 73_839_793_691).
//
// Why close x multiplier (Base chains a total-return move instead): everyone's stake IS the token, so the pool must move
// exactly as the token's dollar value does. xStocks fold a dividend into the multiplier on its payment date, not its
// ex-date: the ex-date drop and the payment-date rise both happen to every SPYx holder, and with this value they happen
// to the pool's sides the same way — a total-return chain would hand the shorts' dividend to the longs weeks early.
// Each day's value is absolute (not chained from the last one), so a skipped day needs no gap arithmetic.
import crypto from "node:crypto";
import { scaleDecimal } from "./sources.mjs";

export const SCALE = 100_000_000n;   // 8 decimals

/** close (a dollar number with at most 4 decimals, as prices.mjs gives it) x multiplier (a decimal string), floored. */
export function valueOf(close, multiplier) {
  const c4 = BigInt(Math.round(close * 10_000));
  if (c4 <= 0n) throw new Error(`bad close ${close}`);
  const m = scaleDecimal(multiplier, 18);
  if (m <= 0n) throw new Error(`bad multiplier ${multiplier}`);
  return (c4 * 10_000n * m) / 10n ** 18n;
}

/** The signed move from `last` to `value` in bps when it is past `capBps` (the program's test for a proposal only the
 *  admin may send), else null. Nothing is past the cap before the first settlement. */
export function overCap(last, value, capBps) {
  if (!last) return null;
  const d = value > last ? value - last : last - value;
  return d * 10_000n > last * BigInt(capBps) ? Number(((value - last) * 10_000n) / last) : null;
}

/**
 * The value of `pool`'s token at the session on `date` (closing bell `cutoff`). { ok: true, value, doc } or
 * { ok: false, reason, alert }. The close must be official before a value goes on-chain (prices.mjs officialClose,
 * the same rule as Base's): Yahoo's final close on the same cent as Alpaca's SIP daily close, Nasdaq's official close
 * a third check when it has the day; Yahoo and Nasdaq to the cent when Alpaca cannot answer; never one source alone.
 * The value is close x multiplier, so a dividend never enters it (the issuer folds it into the multiplier).
 * `doc` is the evidence: the close, the multiplier and the raw responses (Yahoo's, Alpaca's bar, the mint's); its
 * sha256 goes on-chain.
 * `closedSessions`: the sessions skipped on-chain since the last settled day. The primary's bars may lack them (an
 * unscheduled closure the NYSE table cannot know) only if Nasdaq lacks them too (closeMove); anything else holds.
 */
export async function valueFor(pool, date, cutoff, now, sources, { closedSessions = [] } = {}) {
  const m = await sources.closeOf(pool.symbol, date, now, { closedSessions });
  // `conflict`: Nasdaq's official close is on another cent (prices.mjs officialClose): a verifier rejects on it
  if (!m.ok) return { ok: false, reason: m.reason, alert: !!m.alert, conflict: !!m.conflict, wait: m.wait ?? null };
  if (m.detail?.official?.agreed !== true) {
    return { ok: false, alert: true, reason: `the ${date} close is not confirmed as official (${m.detail?.official?.rule ?? m.detail?.crossCheck?.note ?? "no confirming source"}) — holding until two sources agree to the cent` };
  }
  const close = m.detail.close;
  if (!(close > 0)) return { ok: false, alert: true, reason: `${date}: the close ${close} is not a price` };
  let mult;
  try { mult = await sources.multiplierAt(pool, cutoff); }
  catch (e) { return { ok: false, alert: false, reason: `the issuer multiplier could not be read: ${String(e?.message ?? e).split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 160)}` }; }
  let value;
  try { value = valueOf(close, mult.multiplier); } catch (e) { return { ok: false, alert: true, reason: `${date}: ${e.message}` }; }
  const doc = {
    symbol: pool.symbol, token: pool.tokenSymbol, mainnetMint: pool.mainnetMint, date, cutoff, close, multiplier: mult.multiplier, multiplierRule: mult.rule, multiplierConfig: mult.config ?? null,
    value: value.toString(), formula: "floor(round(close x 1e4) x 1e4 x floor(multiplier x 1e18) / 1e18)", sessions: [m.detail], evidence: [m.evidence, ...(m.moreEvidence ?? []), mult.evidence],
  };
  return { ok: true, value, doc };
}

/** The evidence file's bytes and their sha256 (the 32 bytes proposed on-chain). */
export function evidenceBytes(doc) {
  const text = JSON.stringify(doc);
  return { text, hash: crypto.createHash("sha256").update(text).digest() };
}
