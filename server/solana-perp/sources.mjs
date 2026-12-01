// Where the Solana perp job gets its sessions, closes and the issuer's multiplier. Production: the NYSE calendar and
// the official close of server/prices.mjs (Yahoo's final daily close, matched to the cent by Nasdaq's official close)
// and the real issuer mint's ScaledUiAmount multiplier read from Solana mainnet. A local test run (SOLANA_PERP_NET=
// localnet only) can swap in a fake calendar and fake closes from a JSON file, so days are seconds long.
import fs from "node:fs";
import { sessions, closeMove, nyDate, addDays } from "../prices.mjs";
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
  /** `opts.closedSessions`: sessions skipped on-chain since the last settled day (see closeMove: an unscheduled closure). */
  closeOf: (symbol, date, now, opts = {}) => closeMove(symbol, date, now, null, opts),
  multiplierAt: (pool, ts) => mainnetMultiplierAt(pool.mainnetMint, ts),
};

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
      return { ok: true, value: 0, detail: { symbol, source: "fake", date, close, crossCheck: { source: "fake", agreed: true, close } }, evidence: { source: `fake:${file}`, response: JSON.stringify({ date, close }) } };
    },
    multiplierAt: async (pool, ts) => ({ multiplier: String(read().multiplier ?? "1"), rule: "fake multiplier", config: null, evidence: { source: "fake", response: "{}" } }),
  };
}

/** The sources this process uses: fake ones only on a local test network and only when asked for. */
export function sourcesFor() {
  const fake = process.env.SOLANA_PERP_FAKE_FILE;
  if (!fake) return realSources;
  if (NET !== "localnet") throw new Error(`SOLANA_PERP_FAKE_FILE is set on ${NET}: fake prices are for a local test network only`);
  return fakeSources(fake);
}
