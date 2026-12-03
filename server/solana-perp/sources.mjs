// Where the Solana perp job gets its sessions, closes and the issuer's multiplier. Production: the NYSE calendar and
// the official close of server/prices.mjs (officialClose: Yahoo's final daily close on the same cent as Alpaca's SIP
// daily close, Nasdaq's official close a third check; Yahoo and Nasdaq to the cent when Alpaca cannot answer) and the
// real issuer mint's ScaledUiAmount multiplier read from Solana mainnet. A local test run (SOLANA_PERP_NET=localnet
// only) can swap in a fake calendar and fake closes from a JSON file, so days are seconds long.
import fs from "node:fs";
import { sessions, closeMove, nyDate, addDays, yahooDaily, alpacaLatestTrade, alpacaClose } from "../prices.mjs";
import { withRetry } from "../retry.mjs";
import { NET, cfg } from "./chain.mjs";

const MAINNET_RPC = process.env.MAINNET_RPC || cfg.mainnetRpc || "https://api.mainnet-beta.solana.com";

/** A decimal string ("1.007474126658766") as a fixed-point bigint with `digits` decimals, truncated (never rounded up). */
export function scaleDecimal(str, digits = 18) {
  const m = String(str ?? "").trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`not a plain positive decimal: ${str}`);
  return BigInt(m[1]) * 10n ** BigInt(digits) + BigInt(((m[2] ?? "") + "0".repeat(digits)).slice(0, digits) || "0");
}

/** The multiplier in effect at `ts` from a ScaledUiAmount config as getAccountInfo(jsonParsed) shows it:
 *  newMultiplier from its effective timestamp on, multiplier before. The config keeps only the current change, so a
 *  close is read correctly as long as at most one change took effect between that close and now (xStocks change it on
 *  a dividend's payment date, a few times a year; the job proposes within hours of the bell). */
export function multiplierFromConfig(c, ts) {
  if (!c) return { multiplier: "1", rule: "no ScaledUiAmount extension: 1" };
  const eff = Number(c.newMultiplierEffectiveTimestamp ?? 0);
  return ts >= eff
    ? { multiplier: String(c.newMultiplier), rule: `close ${ts} >= newMultiplierEffectiveTimestamp ${eff}: newMultiplier` }
    : { multiplier: String(c.multiplier), rule: `close ${ts} < newMultiplierEffectiveTimestamp ${eff}: multiplier` };
}

async function mainnetMultiplierAt(mint, ts) {
  if (!mint) throw new Error("this pool has no mainnetMint: its token value has no issuer multiplier to read");
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed", commitment: "finalized" }] });
  const raw = await withRetry(async () => {
    const r = await fetch(MAINNET_RPC, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) });
    const t = await r.text(); if (!r.ok) throw new Error(`${r.status} mainnet getAccountInfo: ${t.slice(0, 120)}`); return t;
  }, 4, "mainnet multiplier");
  const v = JSON.parse(raw)?.result?.value;
  if (!v) throw new Error(`mainnet mint ${mint} not found`);
  const ext = (v.data?.parsed?.info?.extensions ?? []).find((e) => e.extension === "scaledUiAmountConfig")?.state ?? null;
  const config = ext ? { multiplier: String(ext.multiplier), newMultiplier: String(ext.newMultiplier), newMultiplierEffectiveTimestamp: Number(ext.newMultiplierEffectiveTimestamp) } : null;
  return { ...multiplierFromConfig(config, ts), config, evidence: { source: `solana-mainnet getAccountInfo ${mint} (jsonParsed, finalized)`, response: raw } };
}

export const realSources = {
  kind: "real",
  dateOf: (cutoff) => nyDate(cutoff),
  /** NYSE sessions from today through `aheadDays` days ahead: [{ date, close }] (close = the closing bell, unix). */
  upcoming: async (now, aheadDays) => (await sessions(nyDate(now), addDays(nyDate(now), aheadDays))).map((s) => ({ date: s.date, close: s.close })),
  /** The session on `date`, or null when the NYSE does not trade that day. */
  sessionOn: async (date) => { const [s] = await sessions(date, date); return s ? { date: s.date, close: s.close } : null; },
  /** `opts.closedSessions`: sessions skipped on-chain since the last settled day (see closeMove: an unscheduled closure).
   *  The perp pools' official close rule (prices.mjs officialClose). */
  closeOf: (symbol, date, now, opts = {}) => closeMove(symbol, date, now, null, { ...opts, official: true }),
  multiplierAt: (pool, ts) => mainnetMultiplierAt(pool.mainnetMint, ts),
  liveOf: (symbol, lastDate) => confirmedLive(symbol, lastDate),
};

/**
 * The stock's price now and its close on `lastDate` (the session of the pool's last settled value), both from Yahoo's
 * chart (read-only, no key) — the vault desk quotes last value × price / lastClose (server/solana-vault/strategy.mjs
 * deskValue). While a NYSE session is open: the last regular trade and its time (the caller checks its age). While the
 * market is closed: the last session's final regular price, only if Yahoo's last trade reached that session's bell
 * (a stale feed is refused, not taken as the close). Wall clock, not the chain's. { ok, price, at, lastClose, open } or
 * { ok: false, reason }.
 */
export async function yahooLive(symbol, lastDate, wall = Math.floor(Date.now() / 1000)) {
  const today = nyDate(wall), cal = await sessions(addDays(today, -10), today);
  const open = cal.find((s) => s.open <= wall && wall < s.close) ?? null;
  const y = await yahooDaily(symbol, addDays(lastDate, -4), today);
  const last = y.bars.find((b) => b.date === lastDate);
  if (!last || !(last.close > 0)) return { ok: false, reason: `Yahoo has no ${symbol} close for ${lastDate}` };
  if (!(y.lastTradePrice > 0) || !y.lastTradeTs) return { ok: false, reason: `Yahoo gave no regular-market ${symbol} price` };
  if (open) return { ok: true, price: y.lastTradePrice, at: y.lastTradeTs, lastClose: last.close, open: true };
  const prev = cal.filter((s) => s.close <= wall).pop();
  if (!prev || y.lastTradeTs < prev.close - 120) return { ok: false, reason: `the market is closed and Yahoo's last ${symbol} trade (${new Date(y.lastTradeTs * 1000).toISOString()}) is not the ${prev?.date ?? "last"} session's close` };
  return { ok: true, price: y.lastTradePrice, at: wall, lastClose: last.close, open: false };
}

/** The age a live quote may have while a session is open (the keeper's VAULT_LIVE_MAX_AGE_SECS, 120 s by default). */
const LIVE_MAX_AGE_SECS = Number(process.env.VAULT_LIVE_MAX_AGE_SECS ?? 120);
/** How far apart Yahoo's and Alpaca's prices may be for the desk to trade: 0.2 %. */
export const LIVE_MAX_APART = 0.002;
/**
 * The vault desk's live price: Yahoo's (yahooLive) confirmed by Alpaca, or no price — and then no trade, with the
 * reason, which goes into the vault plan. While a NYSE session is open: Yahoo's last regular trade and Alpaca's latest
 * IEX trade, each at most `maxAgeSecs` old, within 0.2 % of each other. While the market is closed: Yahoo's final price
 * of the last session and Alpaca's SIP close of that session (readable 15 min after the bell; until then, no trade),
 * within 0.2 %. Yahoo's price is the one traded at; `at` is the older quote's time, so the keeper's own age check
 * (strategy.mjs deskValue) covers both. Never throws.
 */
export async function confirmedLive(symbol, lastDate, wall = Math.floor(Date.now() / 1000), { maxAgeSecs = LIVE_MAX_AGE_SECS, maxApart = LIVE_MAX_APART } = {}) {
  let y;
  try { y = await yahooLive(symbol, lastDate, wall); } catch (e) { return { ok: false, reason: `Yahoo failed: ${String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 100)}` }; }
  if (!y.ok) return y;
  const pctApart = (a) => Math.abs(a - y.price) / y.price;
  const fmt = (x) => `${(x * 100).toFixed(3)} %`;
  if (y.open) {
    if (wall - y.at > maxAgeSecs) return { ok: false, reason: `Yahoo's last ${symbol} trade is ${wall - y.at} s old (at most ${maxAgeSecs} s)` };
    const a = await alpacaLatestTrade(symbol);
    if (!a.ok) return { ok: false, reason: `no second live price: ${a.reason}` };
    if (wall - a.at > maxAgeSecs) return { ok: false, reason: `Alpaca's last IEX ${symbol} trade is ${wall - a.at} s old (at most ${maxAgeSecs} s)` };
    if (pctApart(a.price) > maxApart) return { ok: false, reason: `Yahoo ${y.price} and Alpaca IEX ${a.price} are ${fmt(pctApart(a.price))} apart (at most ${fmt(maxApart)})` };
    return { ...y, at: Math.min(y.at, a.at), check: { source: "alpaca-iex", price: a.price, at: a.at } };
  }
  const today = nyDate(wall), prev = (await sessions(addDays(today, -10), today)).filter((s) => s.close <= wall).pop();
  if (!prev) return { ok: false, reason: "no session before now in the calendar" };
  const a = await alpacaClose(symbol, prev.date, wall);
  if (!a.ok) return { ok: false, reason: a.early ? `the market is closed and ${a.reason}: no trade until it confirms Yahoo's ${y.price}` : `no second price: ${a.reason}` };
  if (pctApart(a.close) > maxApart) return { ok: false, reason: `the market is closed: Yahoo's final ${symbol} price ${y.price} and Alpaca's SIP close ${a.close} of ${prev.date} are ${fmt(pctApart(a.close))} apart (at most ${fmt(maxApart)})` };
  return { ...y, check: { source: "alpaca-sip-close", date: prev.date, price: a.close } };
}

// ---------------------------------------------------------------- fake (local tests only)
// SOLANA_PERP_FAKE_FILE = { "start": unix, "daySecs": 60, "base": "2030-01-01", "closes": { "2030-01-02": 100, … },
// "multiplier": "1" }: session i (1, 2, …) is the date base + i days and closes at start + i × daySecs. The file is
// re-read on every call, so a test can add tomorrow's close while the job runs.
function fakeSources(file) {
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const idxOf = (f, cutoff) => { const k = (cutoff - f.start) / f.daySecs; return Number.isInteger(k) && k >= 1 ? k : null; };
  const dateAt = (f, i) => addDays(f.base, i);
  return {
    kind: "fake",
    dateOf: (cutoff) => { const f = read(), i = idxOf(f, cutoff); return i ? dateAt(f, i) : `not-a-session-${cutoff}`; },
    upcoming: async (now, aheadDays) => {
      const f = read(), out = [], from = Math.max(1, Math.floor((now - f.start) / f.daySecs) + 1);
      for (let i = from; i < from + Math.max(2, aheadDays); i++) out.push({ date: dateAt(f, i), close: f.start + i * f.daySecs });
      return out;
    },
    sessionOn: async (date) => {
      const f = read(), i = Math.round((Date.parse(date + "T12:00:00Z") - Date.parse(f.base + "T12:00:00Z")) / 864e5);
      return i >= 1 && dateAt(f, i) === date ? { date, close: f.start + i * f.daySecs } : null;
    },
    closeOf: async (symbol, date) => {
      const f = read(), close = f.closes?.[date];
      if (!(close > 0)) return { ok: false, reason: `no fake close for ${symbol} ${date} yet` };
      return { ok: true, value: 0, detail: { symbol, source: "fake", date, close, crossCheck: { source: "fake", agreed: true, close }, official: { rule: "fake", agreed: true, close } }, evidence: { source: `fake:${file}`, response: JSON.stringify({ date, close }) } };
    },
    multiplierAt: async (pool, ts) => ({ multiplier: String(read().multiplier ?? "1"), rule: "fake multiplier", config: null, evidence: { source: "fake", response: "{}" } }),
    // the vault desk's live price at chain time `now`: during session i the price is the last close (session i − 1)
    // in the first half of the session and session i's own close in the second half (where the vaults' gap is), so a
    // test's trades after a close are at that close and a gap's at the coming one. `liveAt` (unix, optional) pins the
    // quote's time, to test a stale feed. Fresh otherwise (at = the wall clock now).
    liveOf: async (symbol, lastDate, now) => {
      const f = read(), last = f.closes?.[lastDate];
      if (!(last > 0)) return { ok: false, reason: `no fake close for ${symbol} ${lastDate}` };
      const i = Math.floor((now - f.start) / f.daySecs) + 1, inSecond = now - (f.start + (i - 1) * f.daySecs) >= f.daySecs / 2;
      const price = f.closes?.[dateAt(f, inSecond ? i : i - 1)];
      if (!(price > 0)) return { ok: false, reason: `no fake price for ${symbol} at ${now}` };
      return { ok: true, price, at: f.liveAt ?? Math.floor(Date.now() / 1000), lastClose: last, open: true };
    },
  };
}

/** The sources this process uses: fake ones only on a local test network and only when asked for. */
export function sourcesFor() {
  const fake = process.env.SOLANA_PERP_FAKE_FILE;
  if (!fake) return realSources;
  if (NET !== "localnet") throw new Error(`SOLANA_PERP_FAKE_FILE is set on ${NET}: fake prices are for a local test network only`);
  return fakeSources(fake);
}
