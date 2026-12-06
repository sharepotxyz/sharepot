// Price sources. Official daily closes come from Yahoo Finance's chart API (no key), confirmed by Nasdaq's official
// close (no key) and, for the perp pools, by Alpaca's SIP daily bar (officialClose below: the owner's paper account,
// market data only, its key read from the file ALPACA_ENV_FILE names). Token prices come from Jupiter.
// Pyth Hermes needs a paid key since 2026-08-26, so nothing here depends on it.
//
// Corporate actions: markets settle on the TOTAL-RETURN close-to-close move.
//   * splits / reverse splits: Yahoo reports every close on today's share basis (NVDA's 2024-06-07 close comes back as
//     120.888, not 1,208.88), so a split never shows up as a −90 % day;
//   * dividends: a dividend going ex on the predicted session is added back to that session's close, so the mechanical
//     ex-dividend drop never decides a market (SPY 2026-06-18: price +0.78 %, with the $1.904 dividend +1.04 %). Yahoo
//     adds the ex-dividend event only in its end-of-day rebuild, hours after the bell: the perp pools confirm every
//     dividend with a second source first (confirmDividends).
import fs from "node:fs";

// The primary daily series. Alpaca SIP used to be selectable here (PRICE_SOURCE=alpaca, split- and dividend-adjusted
// bars, keys from the environment); it is now a confirming source only, with its key from a file (officialClose).
const SOURCE = "yahoo";

/** Metric tag. "<SYMBOL>.close:<YYYY-MM-DD>" = the New York session whose official close is being predicted (stocks).
 *  "<SYMBOL>.day:<YYYY-MM-DD>" = a UTC day whose on-chain close is being predicted (pre-IPO tokens, memes): the close
 *  of a day is the median of the Jupiter quotes sampled every minute during its last hour (23:00–24:00 UTC), and the
 *  move is measured against the previous day's close, stored on the market as its baseline (see chainMove). */
export function parseMetric(tag) {
  const m = String(tag).match(/^([A-Za-z0-9$_\-]{1,20})\.(close|day):(\d{4}-\d{2}-\d{2})$/);
  return m ? { symbol: m[1], kind: m[2], date: m[3] } : null;
}

/** New York calendar date (YYYY-MM-DD) of a unix timestamp. */
export const nyDate = (ts) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ts * 1000));
export const addDays = (date, n) => new Date(Date.parse(date + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);

/** Unix seconds of a New York wall-clock time ("HH:MM" on YYYY-MM-DD), DST-correct. */
export function nyToUnix(date, hhmm) {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const wall = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  return Math.floor((2 * guess - wall) / 1000);
}

// NYSE calendar: years read off the exchange's published holiday list are kept here as they were published; any other
// year is generated from the exchange's standing rules (nyseYearByRule), so nothing has to be added by hand each year.
const NYSE = {
  2026: {
    holidays: ["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25"],
    earlyCloses: { "2026-11-27": "13:00", "2026-12-24": "13:00" },
  },
  // nyse.com/markets/hours-calendars, read 2026-09-17. Juneteenth (Sat) is kept on Fri 06-18, Independence Day (Sun)
  // on Mon 07-05, Christmas (Sat) on Fri 12-24; the only early close is the day after Thanksgiving.
  2027: {
    holidays: ["2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"],
    earlyCloses: { "2027-11-26": "13:00" },
  },
};
/**
 * A year's scheduled NYSE holidays and early closes from the exchange's standing rules (Rule 7.2), for any year the
 * table above does not list, so the calendar never runs out. A holiday on a Saturday is kept on the Friday before and
 * one on a Sunday on the Monday after — except New Year's Day on a Saturday, which is not kept at all (the Friday is a
 * year-end session). Early closes (13:00): the day after Thanksgiving, and July 3 and December 24 when they are
 * weekdays and not themselves a holiday. The generator reproduces the published lists of 2022 and 2024–2027
 * (prices.test.mjs). Unscheduled closures cannot be known in advance by any table: the opener's live Nasdaq check and
 * the resolver's "no close for that day" path handle those.
 */
export function nyseYearByRule(year) {
  const iso = (m, d) => `${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const dow = (m, d) => new Date(Date.UTC(year, m - 1, d)).getUTCDay();
  const nth = (m, weekday, n) => { let d = 1 + ((weekday - dow(m, 1) + 7) % 7) + (n - 1) * 7; return iso(m, d); };
  const last = (m, weekday) => { const end = new Date(Date.UTC(year, m, 0)).getUTCDate(); return iso(m, end - ((dow(m, end) - weekday + 7) % 7)); };
  const observed = (m, d, skipSaturday = false) => { const w = dow(m, d); return w === 6 ? (skipSaturday ? null : addDays(iso(m, d), -1)) : w === 0 ? addDays(iso(m, d), 1) : iso(m, d); };
  // Good Friday: two days before Easter Sunday (anonymous Gregorian algorithm)
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const em = Math.floor((h + l - 7 * m + 114) / 31), ed = ((h + l - 7 * m + 114) % 31) + 1;
  const thanksgiving = nth(11, 4, 4);
  const holidays = [observed(1, 1, true), nth(1, 1, 3), nth(2, 1, 3), addDays(iso(em, ed), -2), last(5, 1), observed(6, 19), observed(7, 4), nth(9, 1, 1), thanksgiving, observed(12, 25)].filter(Boolean);
  const earlyCloses = { [addDays(thanksgiving, 1)]: "13:00" };
  for (const [mo, da] of [[7, 3], [12, 24]]) { const w = dow(mo, da); if (w >= 1 && w <= 5 && !holidays.includes(iso(mo, da))) earlyCloses[iso(mo, da)] = "13:00"; }
  return { holidays, earlyCloses };
}
const nyseYear = (year) => NYSE[year] ?? (NYSE[year] = nyseYearByRule(year));

/** Trading sessions between two dates (inclusive), oldest first: { date, open, close } with unix-second times. */
export async function sessions(startDate, endDate) {
  const out = [];
  for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
    const y = nyseYear(Number(d.slice(0, 4)));
    const dow = new Date(d + "T12:00:00Z").getUTCDay();
    if (dow === 0 || dow === 6 || y.holidays.includes(d)) continue;
    out.push({ date: d, open: nyToUnix(d, "09:30"), close: nyToUnix(d, y.earlyCloses[d] ?? "16:00") });
  }
  return out;
}

// Network errors, 429 and 5xx are retried in-process (3 attempts, 2 s / 4 s apart; PRICES_RETRY_MS scales the wait, for
// tests); anything else, or a still-failing third attempt, throws and the caller's next cron run tries again. An error
// carries the status, the URL without its query and the start of the body — never a request header.
const RETRY_MS = Number(process.env.PRICES_RETRY_MS ?? 2000);
async function getJson(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      const raw = await r.text();
      if (!r.ok) { const e = new Error(`${r.status} ${url.split("?")[0]}: ${raw.slice(0, 200)}`); e.status = r.status; e.retryable = r.status === 429 || r.status >= 500; throw e; }
      return { json: JSON.parse(raw), raw };
    } catch (e) {
      if (attempt >= 3 || e.retryable === false || (e.retryable === undefined && !(e instanceof TypeError || e.name === "TimeoutError" || e.name === "AbortError"))) throw e;
      await new Promise((r) => setTimeout(r, RETRY_MS * attempt));
    }
  }
}
const iso = (ts) => new Date(ts * 1000).toISOString().replace(".000Z", "Z");

// ---------- daily closes (bars: { date, close, dividend, split }) ----------
/** Daily bars (exported for the perp pool, which spans skipped days with the bars that actually exist). */
export async function yahooDaily(symbol, start, end) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?period1=${nyToUnix(start, "00:00")}&period2=${nyToUnix(addDays(end, 1), "00:00")}&interval=1d&events=div%2Csplit`;
  const { json, raw } = await getJson(url, { "user-agent": "Mozilla/5.0 (SharePot resolver)" });
  const r = json.chart?.result?.[0]; if (!r) throw new Error("yahoo: empty chart result");
  const divs = {}, splits = {};
  for (const d of Object.values(r.events?.dividends ?? {})) { const k = nyDate(d.date); divs[k] = (divs[k] ?? 0) + d.amount; }
  for (const s of Object.values(r.events?.splits ?? {})) splits[nyDate(s.date)] = s.splitRatio ?? `${s.numerator}:${s.denominator}`;
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const bars = (r.timestamp ?? []).map((t, i) => { const date = nyDate(t); return { date, close: closes[i], dividend: divs[date] ?? 0, split: splits[date] ?? null }; })
    .filter((b) => typeof b.close === "number");
  // meta.regularMarketTime = time of the last regular-session trade Yahoo has seen; before it reaches the closing bell
  // the newest bar is still a live intraday price, not the official close.
  // meta.regularMarketPrice = that last regular-session trade (the vault desk's live price, server/solana-vault)
  return { bars, raw, url, lastTradeTs: Number(r.meta?.regularMarketTime ?? 0) || null, lastTradePrice: Number(r.meta?.regularMarketPrice ?? 0) || null };
}

// ---------- Alpaca: the owner's PAPER account, market data only ----------
// Free plan: SIP (the consolidated tape) only 15 min or more after the fact — a request that reaches into the last 15
// minutes is refused with 403 "subscription does not permit querying recent SIP data" — and IEX in real time.
// Measured before use (2026-12-03, 60 sessions 2026-09-09…12-02, raw SIP daily bars against Yahoo's daily closes):
// SPY, NVDA and TSLA identical to 1/10,000 $ on 60/60; META on the same cent 60/60, identical on 57: on 09-21, 09-22
// and 10-16 Nasdaq's closing cross printed a sub-penny price (10-16: 709.325, trade conditions 6/M at 16:00:00.43)
// that Yahoo rounds half-up to the cent (709.33). So closes are compared on the cent, half-up (centsOf). IEX daily bars
// are one venue's trades, not the close (they differed on 4 of 85 SPY sessions): never used for a close.
// The key: read from the file ALPACA_ENV_FILE names (ALPACA_KEY_ID= and ALPACA_SECRET_KEY= lines) inside this process,
// never from the environment or a command line; it goes into request headers only, and every Alpaca error message is
// masked before it leaves this module. Only a PAPER key is taken (its id starts with PK): a live trading key uses the
// same two names (another project on the Tokyo host keeps one) and starts with AK; it is refused before any request,
// and the perp jobs refuse to start with it (assertPaperKey). No message names the file: a reason can end up in an
// evidence file, which is published and hashed on-chain; the path goes to this process's own log (stderr) only.
const ALPACA = "https://data.alpaca.markets";
export const ALPACA_SIP_DELAY_SECS = 15 * 60;
/** Seconds past bell + 15 min before Alpaca's SIP is asked for a close (the 403 window, plus clocks that differ). */
export const ALPACA_SIP_MARGIN_SECS = Number(process.env.ALPACA_SIP_MARGIN_SECS ?? 120);
const PAPER_KEY_ID = /^PK[A-Z0-9]{8,}$/;
let keyLogged = null;
const keyError = (msg, refused = false, local = null) => {
  if (local && keyLogged !== local) { keyLogged = local; console.error(`[prices] Alpaca key: ${local}`); }   // local log only
  return Object.assign(new Error(`no Alpaca key: ${msg}`), { refused });
};
function alpacaKey() {
  const file = process.env.ALPACA_ENV_FILE;
  if (!file) throw keyError("ALPACA_ENV_FILE is not set");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { throw keyError(`the key file cannot be read (${e.code ?? "error"})`, false, `${file}: ${e.code ?? "error"}`); }
  const kv = {};
  for (const line of text.split("\n")) { const m = line.match(/^\s*(ALPACA_KEY_ID|ALPACA_SECRET_KEY)\s*=\s*["']?([^"'\s]+)["']?\s*$/); if (m) kv[m[1]] = m[2]; }
  if (!kv.ALPACA_KEY_ID || !kv.ALPACA_SECRET_KEY) throw keyError("the key file has no ALPACA_KEY_ID / ALPACA_SECRET_KEY value", false, `${file}: names missing`);
  if (!PAPER_KEY_ID.test(kv.ALPACA_KEY_ID)) throw keyError("the key file's ALPACA_KEY_ID is not a paper key id (PK…): refused, it may be a live trading key", true, `${file}: not a paper key id, refused`);
  return kv;
}
/** For the jobs' start: throws when ALPACA_ENV_FILE names a key that is not a paper key (it must never be used);
 *  a missing or unreadable file is not an error here (the close then waits for Nasdaq, the rule before Alpaca). */
export function assertPaperKey() {
  if (!process.env.ALPACA_ENV_FILE) return;
  try { alpacaKey(); } catch (e) { if (e.refused) throw new Error(`refusing to start: ${e.message}`); }
}
/** An Alpaca read: { json, raw, url } or throws an Error whose message cannot contain the key (masked, belt and braces). */
async function alpacaGet(url) {
  const k = alpacaKey();
  try { return { ...(await getJson(url, { "APCA-API-KEY-ID": k.ALPACA_KEY_ID, "APCA-API-SECRET-KEY": k.ALPACA_SECRET_KEY })), url }; }
  catch (e) {
    let msg = String(e?.message ?? e);
    for (const v of [k.ALPACA_KEY_ID, k.ALPACA_SECRET_KEY]) msg = msg.split(v).join("<key>");
    throw Object.assign(new Error(msg.replace(/\s+/g, " ").slice(0, 200)), { status: e?.status });
  }
}
// the host is dropped (these reasons can end up in an evidence file, whose hash goes on-chain), the API path kept
const alpacaWhy = (e) => String(e?.message ?? e).replace(/https?:\/\/[^/\s]+/g, "").replace(/\s+/g, " ").slice(0, 160);
/** Evidence of an Alpaca read: the source's name and the request's path and query (no host, no key), and the answer. */
const alpacaEvidence = (source, url, raw) => ({ source, request: url.replace(ALPACA, ""), response: raw });

/**
 * Alpaca's SIP daily bar close of `symbol` for exactly the session `sessionDate`, raw (no split or dividend
 * adjustment: the price printed that day, like Yahoo's). Asked only from the bell + 15 min + ALPACA_SIP_MARGIN_SECS on
 * (a half day's bell is 13:00); before that nothing is sent. The request ends 16 min before now (the earlier of `now`
 * and this host's clock), outside the refused window; the day's bar comes back whole all the same (NVDA 2026-12-02
 * asked with end 16:14 New York: the same bar, volume and trade count as asked the next morning). Never throws:
 *   { ok: true, close, evidence } | { ok: false, early: true, from, reason } (too soon: wait)
 *   | { ok: false, reason } (unavailable: no key, refused, unreachable, or no bar for that day).
 */
export async function alpacaClose(symbol, sessionDate, now = Math.floor(Date.now() / 1000)) {
  const [s] = await sessions(sessionDate, sessionDate);
  if (!s) return { ok: false, reason: `${sessionDate} is not an NYSE session` };
  const from = s.close + ALPACA_SIP_DELAY_SECS + ALPACA_SIP_MARGIN_SECS;
  if (now < from) return { ok: false, early: true, from, reason: `Alpaca serves the ${sessionDate} SIP close from ${iso(from)} (15 min after the bell)` };
  const end = Math.min(now, Math.floor(Date.now() / 1000)) - ALPACA_SIP_DELAY_SECS - 60;
  const url = `${ALPACA}/v2/stocks/bars?symbols=${symbol}&timeframe=1Day&start=${iso(nyToUnix(sessionDate, "00:00"))}&end=${iso(end)}&adjustment=raw&feed=sip&limit=10`;
  try {
    const { json, raw } = await alpacaGet(url);
    const bar = (json?.bars?.[symbol] ?? []).find((b) => typeof b?.t === "string" && nyDate(Date.parse(b.t) / 1000) === sessionDate);
    if (!bar || !(Number(bar.c) > 0)) return { ok: false, reason: `Alpaca has no SIP daily bar of ${symbol} for ${sessionDate}` };
    return { ok: true, close: Number(bar.c), evidence: alpacaEvidence("alpaca-sip", url, raw) };
  } catch (e) { return { ok: false, reason: `Alpaca unavailable (${alpacaWhy(e)})` }; }
}

/** A per-share cash amount that can be used: a finite number above zero (null, "", 0 and junk are not amounts). */
const usableAmount = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v)) && Number(v) > 0;
/**
 * What Alpaca's corporate actions (declared dividends are listed weeks ahead) say about cash dividends of `symbol`
 * going ex on `date`. The window reaches 400 days back (the API filters on the payment date), so a symbol that pays
 * dividends has entries in it whatever the day: an empty answer then means Alpaca has no record of its dividends at all.
 *   { ok: true, status: "dividend", amount }  entries on that day, every rate usable (their sum)
 *   { ok: true, status: "unknown", reason }   an entry on that day without a usable rate: something goes ex, amount unknown
 *   { ok: true, status: "none" }              entries for the symbol, none on that day: Alpaca says no dividend
 *   { ok: true, status: "empty" }             no entry for the symbol in 13 months: no record (not "none" by itself)
 *   { ok: false, reason }                     no answer (no key, refused, unreachable, not a corporate-actions answer)
 * The `ok: true` ones carry `evidence`. Never throws.
 */
export async function alpacaDividend(symbol, date) {
  const url = `${ALPACA}/v1/corporate-actions?symbols=${symbol}&types=cash_dividend&start=${addDays(date, -400)}&end=${addDays(date, 90)}&limit=1000`;
  try {
    const { json, raw } = await alpacaGet(url);
    // no dividend in the window: the list is absent; anything but an object here is not an answer
    const ca = json?.corporate_actions, list = ca?.cash_dividends ?? [];
    if (!ca || typeof ca !== "object" || !Array.isArray(list)) return { ok: false, reason: "Alpaca's corporate actions answered without a cash_dividends list" };
    if (json.next_page_token) return { ok: false, reason: "Alpaca's corporate actions answered in pages" };
    const evidence = alpacaEvidence("alpaca-corporate-actions", url, raw), mine = list.filter((d) => d?.symbol === symbol);
    const on = mine.filter((d) => d?.ex_date === date);
    if (on.some((d) => !usableAmount(d?.rate))) return { ok: true, status: "unknown", reason: `Alpaca lists a ${symbol} dividend going ex on ${date} without a usable rate`, evidence };
    if (on.length) return { ok: true, status: "dividend", amount: on.reduce((a, d) => a + Number(d.rate), 0), evidence };
    return { ok: true, status: mine.length ? "none" : "empty", evidence };
  } catch (e) { return { ok: false, reason: `Alpaca unavailable (${alpacaWhy(e)})` }; }
}

/** Alpaca's latest IEX trade of `symbol` (real time on the free plan; IEX is one venue, so this is a live check, never a
 *  close). { ok: true, price, at (unix seconds), evidence } | { ok: false, reason }; never throws. */
export async function alpacaLatestTrade(symbol) {
  const url = `${ALPACA}/v2/stocks/trades/latest?symbols=${symbol}&feed=iex`;
  try {
    const { json, raw } = await alpacaGet(url);
    const t = json?.trades?.[symbol], at = Math.floor(Date.parse(t?.t ?? "") / 1000);
    if (!(Number(t?.p) > 0) || !Number.isFinite(at)) return { ok: false, reason: `Alpaca has no IEX trade of ${symbol}` };
    return { ok: true, price: Number(t.p), at, evidence: { source: url, response: raw } };
  } catch (e) { return { ok: false, reason: `Alpaca unavailable (${alpacaWhy(e)})` }; }
}

/** A price in whole cents, half-up, from its 1/10,000-dollar value: Yahoo's 709.3300170898438 and Alpaca's 709.325 are
 *  both 70933. Two closes "agree to the cent" when these are equal. */
export const centsOf = (usd) => Math.floor((Math.round(usd * 10_000) + 50) / 100);

// ---------- second source: Nasdaq's official close (no key), used only to confirm the primary ----------
const NASDAQ_HEADERS = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36", accept: "application/json" };
const usDate = (s) => { const m = String(s ?? "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? `${m[3]}-${m[1]}-${m[2]}` : null; };
const usd = (v) => { const n = Number(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) && n > 0 ? n : null; };
/** Official close of `symbol` on `date` per Nasdaq: its historical table, once it carries the day. null when Nasdaq has
 *  nothing for the day yet; throws when Nasdaq is unreachable. Not the quote page's last sale: from 8 pm New York it says
 *  "Closed" and its last sale is the last after-hours print, not the 4 pm close (NVDA 2026-11-24: 151.95 against a
 *  155.38 close), which set the two sources apart every night (2026-11-25). */
const nasdaqClass = new Map(); // symbol → asset class Nasdaq knows it under ("stocks" or "etf"; SPY is an etf)
export async function nasdaqClose(symbol, date) {
  let hist = null;
  for (const ac of nasdaqClass.has(symbol) ? [nasdaqClass.get(symbol)] : ["stocks", "etf"]) {
    const { json } = await getJson(`https://api.nasdaq.com/api/quote/${symbol}/historical?assetclass=${ac}&fromdate=${addDays(date, -7)}&todate=${date}&limit=10`, NASDAQ_HEADERS);
    if (json?.data?.tradesTable) { nasdaqClass.set(symbol, ac); hist = json.data.tradesTable.rows ?? []; break; }
  }
  if (hist === null) throw new Error(`nasdaq: ${symbol} unknown under stocks and etf`);
  const row = hist.find((r) => usDate(r.date) === date);
  // `dates`: every session the table carries (the week up to `date`), so a caller can tell which days Nasdaq has no bar for
  if (row && usd(row.close)) return { close: usd(row.close), via: "historical", dates: hist.map((r) => usDate(r.date)).filter(Boolean) };
  return null;
}
/** Cash dividends of `symbol` going ex on `date` per Nasdaq's dividend history (no key; declared dividends are listed
 *  ahead of their ex-date): { amount (0 = none on that day), history (rows it has for the symbol: 0 = no dividend on
 *  record at all), evidence }. Throws when Nasdaq is unreachable, does not know the symbol, or lists a cash dividend
 *  on that day without a usable amount. */
export async function nasdaqDividend(symbol, date) {
  for (const ac of nasdaqClass.has(symbol) ? [nasdaqClass.get(symbol)] : ["stocks", "etf"]) {
    const url = `https://api.nasdaq.com/api/quote/${symbol}/dividends?assetclass=${ac}`;
    const { json, raw } = await getJson(url, NASDAQ_HEADERS);
    if (!json?.data) continue;
    nasdaqClass.set(symbol, ac);
    // rows: null is "no history" only with Nasdaq's never-paid wording (TSLA); anything else (SPY: "Dividend History for
    // Non-Nasdaq symbols is not available") is no answer, never a "none"
    const rows0 = json.data.dividends?.rows;
    if (rows0 == null && !/never provided a dividend/i.test(String(json.message ?? ""))) throw new Error(`nasdaq: no dividend history for ${symbol} (${String(json.message ?? "no rows").slice(0, 60)})`);
    const all = rows0 ?? [];
    if (!Array.isArray(all)) throw new Error(`nasdaq: an unreadable dividend history for ${symbol}`);
    const rows = all.filter((r) => usDate(r?.exOrEffDate) === date && /^cash$/i.test(String(r?.type ?? "")));
    const amount = rows.reduce((a, r) => a + (usd(r.amount) ?? NaN), 0);
    if (!Number.isFinite(amount)) throw new Error(`nasdaq: an unusable dividend amount for ${symbol} ${date}`);
    return { amount, history: all.length, evidence: { source: url, response: raw } };
  }
  throw new Error(`nasdaq: ${symbol} unknown under stocks and etf`);
}
/** How long after the bell the resolver keeps waiting for the second source before it settles on the primary alone. */
export const SECOND_SOURCE_GRACE_SECS = Number(process.env.SECOND_SOURCE_GRACE_SECS ?? 7200);
const short = (e) => String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").replace(/\s+/g, " ").slice(0, 80);

/**
 * The official close of a perp pool's session — one rule for both chains, for the job that proposes and for the
 * verifier that recomputes. `yahooRaw` = Yahoo's daily close, already final (closeMove: its last regular trade has
 * reached the bell); `nasdaq` = what nasdaqClose gave the caller: { value } (null: no row for the day yet) or { error }.
 *   * Yahoo and Alpaca's SIP daily close on the same cent: that is the close. Nasdaq's historical close, when it has
 *     the day, is a third check: present and on another cent, the day holds for a human (alert).
 *   * Alpaca unavailable (no key, 403, unreachable, no bar for the day): the rule before Alpaca — Yahoo and Nasdaq on
 *     the same cent; until Nasdaq publishes (after the after-hours session, ~20:00 New York) the day waits.
 *   * Yahoo and Alpaca on different cents: Nasdaq decides. On Yahoo's cent, the rule before Alpaca stands (Alpaca's
 *     number is kept in the evidence); on another cent, the day holds (alert); not published yet, the day waits.
 *   * Too soon to ask Alpaca (bell + 15 min + margin): the day waits; that never falls back.
 * Nothing weaker, ever: Yahoo alone is not a close, and no intraday price (a minute bar, a last sale, Yahoo's
 * regularMarketPrice, an IEX trade, Chainlink) is a close or the confirmation of one. The close used is Yahoo's — the
 * series every previous close comes from; the others only confirm it.
 * { ok: true, official, crossCheck, evidence: [Alpaca's bar response] } | { ok: false, reason, alert?, disagree?,
 * conflict?, wait? }. `conflict`: Nasdaq's official close is on another cent than Yahoo's, the close a value would be
 * computed from: a verifier rejects such a proposal even if it matched before (Nasdaq publishes hours later).
 * `wait`: what a hold expects to clear it ("nasdaq": its publication, ~4 h after the bell), so alerts can wait for it.
 * `crossCheck` keeps its meaning (the sites show it as Nasdaq's check): { agreed: true, close } or { agreed: null, note }.
 */
export async function officialClose(symbol, date, yahooRaw, now, nasdaq) {
  const yahooClose = Math.round(yahooRaw * 10_000) / 10_000, y = centsOf(yahooClose);
  const nd = nasdaq?.error ? null : nasdaq?.value ?? null;
  const ndNote = nasdaq?.error ? `Nasdaq unreachable (${short(nasdaq.error)})` : "Nasdaq had no close for the day yet (it publishes after the after-hours session)";
  const nAgrees = nd ? centsOf(nd.close) === y : null;
  const crossCheck = nd ? { source: "nasdaq", via: nd.via, close: nd.close, agreed: nAgrees } : { source: "nasdaq", agreed: null, note: ndNote };
  const a = await alpacaClose(symbol, date, now);
  if (a.early) return { ok: false, wait: "alpaca", reason: `waiting for Alpaca's SIP close: ${a.reason}` };
  const alpaca = a.ok ? { source: "alpaca-sip", feed: "sip", adjustment: "raw", close: a.close, agreed: centsOf(a.close) === y } : { source: "alpaca-sip", unavailable: a.reason };
  const settle = (rule) => ({ ok: true, official: { rule, agreed: true, close: yahooClose, alpaca, nasdaq: nd ? nd.close : null }, crossCheck, evidence: a.ok ? [a.evidence] : [] });
  if (a.ok && alpaca.agreed) {
    if (nAgrees === false) return { ok: false, alert: true, disagree: true, conflict: true, reason: `Yahoo ${yahooClose} and Alpaca SIP ${a.close} agree, but Nasdaq's official close of ${symbol} ${date} is ${nd.close}: holding for a human` };
    return settle("yahoo+alpaca-sip");
  }
  if (nAgrees === true) return settle("yahoo+nasdaq");   // Alpaca unavailable or on another cent: the rule before Alpaca
  if (nd) return { ok: false, alert: true, disagree: true, conflict: true, reason: `Yahoo ${yahooClose}${a.ok ? `, Alpaca SIP ${a.close}` : ""} and Nasdaq ${nd.close} are not on one cent for ${symbol} ${date}${a.ok ? "" : ` (${a.reason})`}: holding for a human` };
  if (a.ok) return { ok: false, disagree: true, wait: "nasdaq", reason: `Yahoo ${yahooClose} and Alpaca SIP ${a.close} are not on one cent for ${symbol} ${date}: waiting for Nasdaq's official close to decide (${ndNote})` };
  return { ok: false, wait: "nasdaq", reason: `${a.reason}; ${ndNote}: waiting for Yahoo and Nasdaq to agree to the cent` };
}

/** One dividend amount, within $0.0005: Yahoo rounds amounts (SPY 2026-09-18: Yahoo 1.889, Alpaca 1.888834). */
const sameDividend = (a, b) => Math.abs(a - b) <= 0.0005 + 1e-9;
/** How long after the bell Yahoo's daily response is taken to carry the day's ex-dividend event (its end-of-day
 *  rebuild was done by bell + 5 h 43 min on 2026-12-02). Before that, "no event" from Yahoo says nothing. */
export const YAHOO_REBUILD_SECS = Number(process.env.YAHOO_REBUILD_SECS ?? 7 * 3600);
/**
 * The dividends a total-return move adds back, each confirmed before it moves a value — "none" included.
 * `steps` = [{ date, dividend }]: Yahoo's amount for each session of the move (0 when its response has no event that day).
 * Yahoo adds an ex-dividend event only in its end-of-day rebuild, hours after the bell; until then its response says
 * "no dividend" and the move is the price move alone. Base, NVDA 2026-12-02: proposed at −3.1596 % (value 151.71937919);
 * the total return with the $0.25 dividend going ex that day was −3.0000 % (151.96942373); the close, 151.72, was right
 * both times. The verifier matched the first proposal from the same Yahoo response and rejected it after Yahoo's rebuild.
 * The other sources: Alpaca's corporate actions and Nasdaq's dividend history (both list declared dividends ahead).
 *   * Yahoo lists one: Alpaca on the same amount confirms it; otherwise Nasdaq decides (two of three, Yahoo one of
 *     them). No second source on Yahoo's amount: the day holds for a human (alert); no answer from either: it waits.
 *   * Yahoo lists none — which says nothing before its rebuild. Alpaca or Nasdaq listing one (an Alpaca entry without a
 *     usable rate included): Yahoo has not caught up, the day waits; still none after its rebuild (bell +
 *     YAHOO_REBUILD_SECS): a human decides (alert). Nobody listing one: "none" needs two sources that say so — Alpaca
 *     (its entries for the symbol have none that day), Nasdaq (its history has none that day), Yahoo after its rebuild;
 *     an empty Alpaca answer is no record, not a "none", except when Nasdaq has no dividend on record either (the stock
 *     pays none: TSLA). Short of two, the day waits — never the no-dividend value on one source.
 *   * `overrides` ({ [date]: { amount, reason } }, a human's decision: the pool's dividends.json, written by the
 *     admin's dividend override) stand instead of the sources for that day, and say so in the evidence.
 * { ok: true, checks, evidence, amounts: { [date]: the amount the move uses } }
 * | { ok: false, reason, alert, wait?: "dividend", conflict?, dispute? }. `conflict`: two sources other than Yahoo agree
 * on an amount Yahoo's value lacks (a verifier rejects such a proposal, matched before or not); `dispute`: only a
 * human can settle the day now (the alert names the admin's dividend override).
 */
export async function confirmDividends(symbol, steps, { now = Math.floor(Date.now() / 1000), overrides = {} } = {}) {
  const checks = [], evidence = [], amounts = {};
  for (const step of steps) {
    const y = Number(step.dividend ?? 0), o = overrides?.[step.date];
    if (o) { checks.push({ date: step.date, yahoo: y, source: "human", amount: o.amount, reason: o.reason, agreed: true }); amounts[step.date] = o.amount; continue; }
    const r = await oneDividend(symbol, step.date, y, now);
    if (!r.ok) return r;
    checks.push(r.check); evidence.push(...r.evidence); amounts[step.date] = y;
  }
  return { ok: true, checks, evidence, amounts };
}
async function oneDividend(symbol, date, y, now) {
  const A = await alpacaDividend(symbol, date);
  const aAmount = A.ok && A.status === "dividend" ? A.amount : A.ok && A.status === "none" ? 0 : null;   // null: Alpaca cannot say
  const aSays = !A.ok ? A.reason : A.status === "dividend" ? `$${A.amount}` : A.status === "unknown" ? A.reason : A.status === "none" ? "none" : "no dividend on record";
  const evidence = A.ok ? [A.evidence] : [];
  if (y > 0 && aAmount != null && sameDividend(y, aAmount)) return { ok: true, check: { date, yahoo: y, source: "alpaca-corporate-actions", amount: aAmount, agreed: true }, evidence };
  let N = null, nErr = null;
  try { N = await nasdaqDividend(symbol, date); evidence.push(N.evidence); } catch (e) { nErr = e; }
  const nAmount = N ? N.amount : null, nSays = N ? (N.amount > 0 ? `$${N.amount}` : N.history ? "none" : "no dividend on record") : `unreachable (${short(nErr)})`;
  const sources = `Alpaca: ${aSays}; Nasdaq: ${nSays}`, [s] = await sessions(date, date), rebuilt = now >= (s?.close ?? nyToUnix(date, "16:00")) + YAHOO_REBUILD_SECS;
  const override = (amount) => `if the right amount is known, the admin's dividend override proposes it (deploy/alpaca.md: PERP_DIVIDEND=${amount} PERP_DIVIDEND_REASON="…" perp-admin-propose.sh)`;
  if (y > 0) {
    if (nAmount != null && sameDividend(y, nAmount)) return { ok: true, check: { date, yahoo: y, source: "nasdaq-dividends", amount: nAmount, agreed: true, alpaca: aSays }, evidence };
    if (aAmount == null && nAmount == null) return { ok: false, alert: false, wait: "dividend", reason: `Yahoo's $${y} ${symbol} dividend going ex on ${date} has no second source yet (${sources}): waiting` };
    const conflict = aAmount != null && nAmount != null && sameDividend(aAmount, nAmount);
    return { ok: false, alert: true, conflict, dispute: true, reason: `Yahoo's ${symbol} dividend going ex on ${date} is $${y}; no second source agrees (${sources}): holding for a human; ${override(conflict ? aAmount : "<amount>")}` };
  }
  const listed = (A.ok && (A.status === "dividend" || A.status === "unknown")) || nAmount > 0;
  if (listed) {
    const conflict = aAmount > 0 && nAmount > 0 && sameDividend(aAmount, nAmount);   // two sources: a value without it is wrong
    if (rebuilt) return { ok: false, alert: true, conflict, dispute: true, wait: "dividend", reason: `a ${symbol} dividend going ex on ${date} is listed (${sources}) but Yahoo's response still has none after its end-of-day rebuild: holding for a human; ${override(conflict ? aAmount : "<amount>")}` };
    return { ok: false, alert: false, conflict, wait: "dividend", reason: `a ${symbol} dividend going ex on ${date} is listed (${sources}); Yahoo's response has none yet (it adds it in its end-of-day rebuild): waiting, so the move is not taken without it` };
  }
  const says = [];
  if (A.ok && (A.status === "none" || (A.status === "empty" && N && N.history === 0))) says.push("alpaca-corporate-actions");
  if (N) says.push("nasdaq-dividends");
  if (rebuilt) says.push("yahoo");
  if (says.length >= 2) return { ok: true, check: { date, yahoo: 0, source: says.join("+"), amount: 0, agreed: true, ...(A.ok && A.status === "none" ? {} : { alpaca: aSays }) }, evidence };
  return { ok: false, alert: false, wait: "dividend", reason: `no ${symbol} dividend going ex on ${date} is listed, but fewer than two sources can say there is none (${sources}): waiting for Nasdaq, or Yahoo after its end-of-day rebuild` };
}

/**
 * Total-return move of `symbol` for session `date` vs the previous session, in ppm (1 ppm = 0.01 bp):
 * (close + dividend going ex that day) / previous close − 1, closes on today's share basis.
 * Integer math on 1/10,000-dollar prices, floored: a fall of any size stays negative and never rounds up onto a
 * threshold. Returns the raw API response so the caller can publish and hash it as evidence.
 * `closedSessions`: calendar sessions the caller holds no value for (the Solana perp: days skipped on-chain since its
 * last settled one). An unscheduled closure (a national day of mourning, a storm) leaves a gap in the bars that no
 * table can know of; such a gap is accepted only when every missing session is in this list AND Nasdaq's table also
 * has no row for it while carrying the bar before it — both sources agree the day never traded. Otherwise it holds.
 * `official`: the perp pools' close rule (officialClose: Yahoo and Alpaca SIP to the cent, Nasdaq a third check; the
 * rule before Alpaca when Alpaca cannot answer; never the primary alone). Without it, the prediction markets' rule
 * (Nasdaq to the cent or, past SECOND_SOURCE_GRACE_SECS, the primary alone; closes that differ inside one range settle).
 * The official rule's result also carries `detail.official` and `moreEvidence` (Alpaca's bar response).
 */
export async function closeMove(symbol, date, now = Math.floor(Date.now() / 1000), thresholds = null, { closedSessions = [], official = false } = {}) {
  // Which sessions the calendar expects: the predicted one and the one before it.
  const cal = await sessions(addDays(date, -10), date);
  const session = cal.find((x) => x.date === date), prevSession = cal.filter((x) => x.date < date).pop();
  if (!session || !prevSession) return { ok: false, reason: `${date} is not a trading day on the NYSE calendar` };
  const { bars, raw, url, lastTradeTs } = await yahooDaily(symbol, addDays(date, -10), date);
  const i = bars.findIndex((b) => b.date === date);
  // after the bell this is Yahoo blanking the day during its end-of-day rebuild (~bell + 4 h to + 6 h): an expected wait
  if (i < 1) return { ok: false, wait: "yahoo", reason: `no ${symbol} daily close for ${date} yet (${SOURCE})` };
  const prev = bars[i - 1], cur = bars[i];
  // Guards against a stale or garbled primary response — each one holds the market for the next run instead of
  // proposing a wrong number (an alert:true hold is worth a human look):
  //   1. the bar before the target must be the calendar's previous session (a dropped bar would slide "prev" back a day);
  //   2. the target bar must be final: the source's last trade time has reached that session's closing bell;
  //   3. the close must be confirmed: `official` — officialClose; otherwise it must agree with Nasdaq's official close
  //      to the cent, or, if Nasdaq has nothing for the day yet, the bell must be more than SECOND_SOURCE_GRACE_SECS
  //      ago before the primary is trusted alone.
  // The one gap guard 1 lets through: sessions the caller names in `closedSessions`, once Nasdaq confirms (below).
  let closed = null;
  if (prev.date !== prevSession.date) {
    const gap = cal.filter((x) => x.date > prev.date && x.date < date).map((x) => x.date);
    const vouched = gap.length > 0 && cal.some((x) => x.date === prev.date) && gap.every((d) => (closedSessions ?? []).includes(d));
    if (!vouched) return { ok: false, alert: true, reason: `${SOURCE} bar before ${date} is ${prev.date}, calendar expects ${prevSession.date} — a session is missing from the response` };
    closed = gap;
  }
  if (lastTradeTs != null && lastTradeTs < session.close) return { ok: false, reason: `${SOURCE} bar for ${date} is not final yet (last trade ${new Date(lastTradeTs * 1000).toISOString()}, bell ${new Date(session.close * 1000).toISOString()})` };
  const movePpmOf = (close) => { const p0 = BigInt(Math.round(prev.close * 10_000)), p1 = BigInt(Math.round((close + cur.dividend) * 10_000)), num = (p1 - p0) * 1_000_000n, q = num / p0; return Number(num % p0 !== 0n && num < 0n ? q - 1n : q); };
  const pastGrace = now >= session.close + SECOND_SOURCE_GRACE_SECS;
  let nd = null, ndErr = null;
  try { nd = await nasdaqClose(symbol, date); } catch (e) { ndErr = e; }
  if (closed) {
    // a closure is believed only on Nasdaq's word too: its table has this day and the bar before the gap, and none of the gap
    if (ndErr) return { ok: false, alert: pastGrace, reason: `second source unreachable (${String(ndErr?.message ?? ndErr).slice(0, 80)}): it has to confirm that ${closed.join(", ")} did not trade` };
    const traded = nd ? closed.filter((d) => nd.dates?.includes(d)) : [];
    if (!nd) return { ok: false, alert: pastGrace, reason: `${SOURCE} has no bar for ${closed.join(", ")} (skipped as closed); waiting for Nasdaq's ${date} close to confirm that it did not trade either` };
    if (traded.length) return { ok: false, alert: true, reason: `${SOURCE} has no bar for ${traded.join(", ")} but Nasdaq has a close for it — a session is missing from the ${SOURCE} response, not a closure` };
    if (!nd.dates?.includes(prev.date)) return { ok: false, alert: true, reason: `Nasdaq's table does not reach back to ${prev.date}, the bar before the closed ${closed.join(", ")}: it cannot confirm the closure` };
  }
  let crossCheck, officialDetail = null, moreEvidence = [];
  if (official) {
    const o = await officialClose(symbol, date, cur.close, now, ndErr ? { error: ndErr } : { value: nd });
    if (!o.ok) return o;
    crossCheck = o.crossCheck; officialDetail = o.official; moreEvidence = o.evidence;
  } else if (ndErr) {
    if (now < session.close + SECOND_SOURCE_GRACE_SECS) return { ok: false, reason: `second source unreachable (${String(ndErr?.message ?? ndErr).slice(0, 80)}) — retrying until ${new Date((session.close + SECOND_SOURCE_GRACE_SECS) * 1000).toISOString()}` };
    crossCheck = { source: "nasdaq", agreed: null, note: `second source unreachable after the grace period (${String(ndErr?.message ?? ndErr).slice(0, 80)}); primary used alone` };
  } else {
    // The two closes differ. If both put the day in the same range the difference decides nothing: settle on the
    // primary and say so in the evidence. If they do not, hold — and tell the caller this is a disagreement
    // (`disagree`), so it can refund the market once it has lasted a day instead of guessing a winner.
    const differs = nd && Math.abs(nd.close - cur.close) > 0.005;
    const rangeOf = (v) => thresholds.filter((t) => v >= t).length;
    if (differs && thresholds && rangeOf(movePpmOf(cur.close)) === rangeOf(movePpmOf(nd.close))) crossCheck = { source: "nasdaq", via: nd.via, close: nd.close, agreed: false, sameRange: true, note: `closes differ (${cur.close} vs ${nd.close}) but both fall in the same range; primary used` };
    else if (differs) return { ok: false, alert: true, disagree: true, reason: `${SOURCE} close ${cur.close} (${movePpmOf(cur.close)} ppm) and Nasdaq ${nd.close} (${movePpmOf(nd.close)} ppm, ${nd.via}) put ${symbol} ${date} in different ranges` };
    else if (nd) crossCheck = { source: "nasdaq", via: nd.via, close: nd.close, agreed: true };
    else if (now < session.close + SECOND_SOURCE_GRACE_SECS) return { ok: false, reason: `Nasdaq has no close for ${symbol} ${date} yet — waiting for the second source (until ${new Date((session.close + SECOND_SOURCE_GRACE_SECS) * 1000).toISOString()})` };
    else crossCheck = { source: "nasdaq", agreed: null, note: "no second-source close within the grace period; primary used alone" };
  }
  const p0 = BigInt(Math.round(prev.close * 10_000)), p1 = BigInt(Math.round((cur.close + cur.dividend) * 10_000));
  const num = (p1 - p0) * 1_000_000n;
  const q = num / p0, ppm = num % p0 !== 0n && num < 0n ? q - 1n : q; // floor division
  const r4 = (x) => Math.round(x * 10_000) / 10_000;
  return {
    ok: true, value: Number(ppm),
    detail: { symbol, source: SOURCE, prevDate: prev.date, prevClose: r4(prev.close), date: cur.date, close: r4(cur.close), dividend: r4(cur.dividend), split: cur.split, lastTradeTs, crossCheck, ...(officialDetail ? { official: officialDetail } : {}), ...(closed ? { closedSessions: closed } : {}) },
    evidence: { source: url, response: raw },
    ...(official ? { moreEvidence } : {}),
  };
}

// ---------- live check of which day trades next (Nasdaq market-info, no key) ----------
// The hardcoded NYSE table only knows scheduled holidays. Nasdaq's feed also reflects unscheduled closures (a national
// day of mourning, an emergency), so the market opener asks it which session opens next and follows it on a mismatch.
const MONTHS = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
const nasdaqDate = (s) => { const m = String(s ?? "").match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/); return m && MONTHS[m[1]] ? `${m[3]}-${MONTHS[m[1]]}-${m[2].padStart(2, "0")}` : null; };
export async function nasdaqMarketInfo() {
  const { json } = await getJson("https://api.nasdaq.com/api/market-info", { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36", accept: "application/json" });
  const d = json?.data; if (!d) throw new Error("nasdaq market-info: no data");
  return { isBusinessDay: !!d.isBusinessDay, today: d.openRaw ? String(d.openRaw).slice(0, 10) : null, open: d.openRaw ? String(d.openRaw).slice(11, 16) : null, close: d.closeRaw ? String(d.closeRaw).slice(11, 16) : null, previous: nasdaqDate(d.previousTradeDate), next: nasdaqDate(d.nextTradeDate), status: d.mrktStatus ?? d.marketIndicator };
}
/** The next New York session to open, per Nasdaq: { date, open, close } (unix seconds; close is today's published close
 *  when the session is today, else the calendar's close or 16:00) plus the last session that traded. */
export async function nextSessionLive(now = Math.floor(Date.now() / 1000)) {
  const n = await nasdaqMarketInfo();
  const todayNy = nyDate(now);
  const date = n.isBusinessDay && n.today === todayNy && n.open && now < nyToUnix(todayNy, n.open) ? todayNy : n.next;
  if (!date) throw new Error("nasdaq market-info: no next trade date");
  const y = NYSE[Number(date.slice(0, 4))];
  const closeHHMM = date === n.today && n.close ? n.close : y?.earlyCloses[date] ?? "16:00";
  return { date, open: nyToUnix(date, "09:30"), close: nyToUnix(date, closeHHMM), previous: n.previous, raw: n };
}

/** Live token prices (Jupiter) incl. the reference stock price and ScaledUiAmount multiplier. */
export async function xstockPrices(mints) {
  const { json } = await getJson(`https://api.jup.ag/price/v3?ids=${mints.join(",")}`);
  return Object.fromEntries(mints.map((m) => [m, json[m] ? { usd: json[m].usdPrice, stock: json[m].stockData?.price ?? null, multiplier: json[m].scaledUiConfig?.multiplier ?? 1 } : null]));
}

// ---------- on-chain closes (pre-IPO tokens, memes) ----------
// sample-prices.mjs writes one line per minute to data/ticks/<UTC date>.jsonl: {"t":<unix>,"p":{"<mainnet mint>":<usd>}}.
// Prices are handled as integers in picodollars (1e-12 $) so a meme at $0.000004 and a pre-IPO token at $1,000 both
// keep their precision; anything above $9,000 is out of range for the double → integer step and is not listed.
export const PICO = 1_000_000_000_000n;
export const toPico = (usd) => BigInt(Math.round(usd * 1e12));
export const fromPico = (p) => Number(p) / 1e12;
/** Minimum number of one-minute samples in the closing hour before a close is trusted (60 possible). */
export const MIN_CLOSE_SAMPLES = Number(process.env.MIN_CLOSE_SAMPLES ?? 40);
export const utcDate = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
export const utcMidnight = (date) => Math.floor(Date.parse(date + "T00:00:00Z") / 1000);

// One day's tick file, parsed once per process and file version. Lines that do not parse are counted, never the day:
// on 2026-10-19 the host went down right after the 12:59 UTC sample was written (the cron run had finished; the line
// on disk is cut short, most likely lost on its way to the disk), and the one-try read of the whole file ended with
// zero samples for every token: the verifier voided 13 markets over 60 good closing-hour quotes, and could not read
// the baseline of the next day's markets either.
const dayCache = new Map();   // file → { version, rows, skipped }; a few days at most
export function dayLines(dataDir, date) {
  const file = `${dataDir}/ticks/${date}.jsonl`;
  let st; try { st = fs.statSync(file); } catch { return { file, rows: [], skipped: 0 }; }
  const version = `${st.mtimeMs}:${st.size}`, hit = dayCache.get(file);
  if (hit && hit.version === version) return { file, rows: hit.rows, skipped: hit.skipped };
  const rows = []; let skipped = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { skipped++; continue; }
    if (!r || typeof r !== "object" || typeof r.t !== "number") { skipped++; continue; }
    rows.push({ t: r.t, line, r });
  }
  rows.sort((a, b) => a.t - b.t);
  if (dayCache.size >= 8) dayCache.delete(dayCache.keys().next().value);
  dayCache.set(file, { version, rows, skipped });
  return { file, rows, skipped };
}
const inClosingHour = (date) => { const start = utcMidnight(date) + 23 * 3600, end = start + 3600; return (x) => x.t >= start && x.t < end; };
const quoted = (r, key, mint) => typeof r[key]?.[mint] === "number" && r[key][mint] > 0;
// One quote per minute, source and token: among the lines that carry a quote of `mint` from `key`, the earliest line of
// each minute counts and the rest are dropped and counted. 40 samples are 40 minutes, a replayed cron or a run by hand
// cannot add a sample or move the median (review 2026-10-21, #7), and a minute whose first line had no quote (the
// source failed) is still filled by a later run that got one (review 2026-10-21b, #5).
function perMinute(rows, pred) {
  const out = [], seen = new Set(); let duplicates = 0;
  for (const x of rows) { if (!pred(x)) continue; const m = Math.floor(x.t / 60); if (seen.has(m)) { duplicates++; continue; } seen.add(m); out.push(x); }
  return { out, duplicates };
}
/** The sampled quotes of `mint` in the closing hour of UTC day `date`, oldest first, plus the exact bytes they came from.
 *  `key` picks the source inside each line: "p" = Jupiter (primary), "p2" = DexScreener (second source). */
export function closingSamples(dataDir, mint, date, key = "p") {
  const { file, rows, skipped } = dayLines(dataDir, date);
  const { out, duplicates } = perMinute(rows.filter(inClosingHour(date)), (x) => quoted(x.r, key, mint));
  return { samples: out.map((x) => ({ t: x.t, usd: x.r[key][mint] })), raw: out.map((x) => x.line + "\n").join(""), file, skipped, duplicates };
}
/** The closing-hour lines of `date` that a close of `mint` was taken from, for any of `keys`: what a move is published
 *  with, so every number in it (the second source's included) can be recomputed from the evidence alone (review 2026-10-21). */
export function closingEvidence(dataDir, mint, date, keys = ["p", "p2"]) {
  const hour = dayLines(dataDir, date).rows.filter(inClosingHour(date)), used = new Set();
  for (const k of keys) for (const x of perMinute(hour, (x) => quoted(x.r, k, mint)).out) used.add(x);
  return [...used].sort((a, b) => a.t - b.t).map((x) => x.line + "\n").join("");
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
/** Close of `mint` for UTC day `date`: median of its closing-hour samples (one per minute), in USD; not ok until enough exist.
 *  `lines` says how many lines of that day's file were dropped (unparseable, or a second line in a minute). */
export function chainClose(dataDir, mint, date, key = "p") {
  const { samples, raw, file, skipped, duplicates } = closingSamples(dataDir, mint, date, key);
  const lines = { skipped, duplicates };
  if (samples.length < MIN_CLOSE_SAMPLES) return { ok: false, reason: `${samples.length} of ${MIN_CLOSE_SAMPLES} closing-hour samples for ${date}`, samples: samples.length, lines };
  return { ok: true, close: median(samples.map((s) => s.usd)), samples: samples.length, first: samples[0].t, last: samples.at(-1).t, raw, file, lines };
}
/** The hour of the `days` days before `now` in which the primary source left `mint` out the most: minutes in which the
 *  second source quoted it and the primary quoted other tokens but not it (an empty primary is a failed run, not this
 *  token). More than 60 − MIN_CLOSE_SAMPLES such minutes in a closing hour leave a market unresolvable. On Robinhood
 *  Chain DexScreener did this for hours to a day at a time to 9 tokens in 2026-10, BLORB on five days. A token not
 *  sampled in the window has no rows here and so no gap: not proof that it is quoted, only no evidence either way.
 *  Returns { minutes, hour } (hour = unix start of that UTC hour, the latest one on a tie; null when none was missed). */
export function worstPrimaryGap(dataDir, mint, now, days = 3) {
  const from = now - days * 86400, quotedMin = new Set(), missedMin = new Set();
  for (let d = utcDate(from); d <= utcDate(now); d = addDays(d, 1)) {
    for (const x of dayLines(dataDir, d).rows) {
      if (x.t < from || x.t >= now) continue;
      const m = Math.floor(x.t / 60);
      if (quoted(x.r, "p", mint)) quotedMin.add(m);   // a later run in the same minute that got the quote fills it
      else if (quoted(x.r, "p2", mint) && Object.keys(x.r.p ?? {}).length) missedMin.add(m);
    }
  }
  const perHour = new Map();
  for (const m of missedMin) if (!quotedMin.has(m)) { const h = Math.floor(m / 60) * 3600; perHour.set(h, (perHour.get(h) ?? 0) + 1); }
  let worst = { minutes: 0, hour: null };
  for (const [hour, minutes] of [...perHour].sort((a, b) => a[0] - b[0])) if (minutes && minutes >= worst.minutes) worst = { minutes, hour };
  return worst;
}
/** Floored move in ppm between two USD prices. */
export function movePpm(prevUsd, curUsd) {
  const p0 = toPico(prevUsd), p1 = toPico(curUsd);
  const num = (p1 - p0) * 1_000_000n;
  const q = num / p0; return Number(num % p0 !== 0n && num < 0n ? q - 1n : q);
}
/** Same rule as on-chain Market::bucket_of. */
export const bucketOf = (thresholds, value) => thresholds.filter((t) => value >= t).length;
/**
 * Move of `mint` for UTC day `date` vs the previous day's close, in ppm, floored. Both closes come from the sampled
 * quotes (prices.mjs closingSamples), so the evidence is self-contained: the sample lines of both closing hours.
 * Same shape as closeMove(): ok/value/detail/evidence.
 *
 * One settlement source: Jupiter, for both closes — the feed the site shows as "now" and "prev close" and the only one
 * the published rule names. The lines also carry DexScreener's quote of the token's deepest pair; two venues trade at
 * different prices, and a gap between them cannot say which one is off, so that quote is recorded in the evidence for
 * anyone comparing and never decides or holds anything.
 */
/** Names of the two sampled quote sources, for the evidence text: Solana samples Jupiter (p) and DexScreener (p2);
 *  an EVM deployment passes its own pair (server/evm/sample-prices.mjs). */
export const CHAIN_SOURCES = { primary: "jupiter-price-v3", primaryNote: "api.jup.ag/price/v3", secondary: "dexscreener", secondaryNote: "api.dexscreener.com" };
export function chainMove(dataDir, mint, symbol, date, now = Math.floor(Date.now() / 1000), thresholds = null, names = CHAIN_SOURCES) {
  if (now < utcMidnight(date) + 24 * 3600) return { ok: false, reason: `${date} has not ended yet (UTC)` };
  const prevDate = addDays(date, -1);
  const b = chainClose(dataDir, mint, prevDate);
  if (!b.ok) return { ok: false, alert: true, reason: `no previous close: ${b.reason} (${prevDate})` };
  const c = chainClose(dataDir, mint, date);
  if (!c.ok) return { ok: false, reason: `not enough closing-hour quotes: ${c.reason}` };
  const ppm = movePpm(b.close, c.close);
  const b2 = chainClose(dataDir, mint, prevDate, "p2"), c2 = chainClose(dataDir, mint, date, "p2");
  let crossCheck;
  if (b2.ok && c2.ok) {
    const ppm2 = movePpm(b2.close, c2.close);
    const agreed = thresholds ? bucketOf(thresholds, ppm) === bucketOf(thresholds, ppm2) : null;
    crossCheck = { source: names.secondary, role: "reference only, does not settle", baseline: b2.close, close: c2.close, movePpm: ppm2, prevSamples: b2.samples, samples: c2.samples, agreed };
  } else crossCheck = { source: names.secondary, agreed: null, note: `second source short of samples (${prevDate}: ${b2.samples ?? 0}, ${date}: ${c2.samples ?? 0} of ${MIN_CLOSE_SAMPLES}); primary used alone` };
  return {
    ok: true, value: ppm,
    detail: { symbol, source: names.primary, mint, prevDate, baseline: b.close, prevSamples: b.samples, date, close: c.close, samples: c.samples, window: "23:00–24:00 UTC of each day, one quote per minute, median",
      droppedLines: { [prevDate]: b.lines, [date]: c.lines }, crossCheck },
    // every closing-hour line that quotes the token from either source, so the second source's numbers above can be
    // recomputed from the evidence too (the primary's lines are the subset with p)
    evidence: { source: `sampled quotes ${prevDate} and ${date}, 23:00–24:00 UTC (${names.primaryNote} as p, ${names.secondaryNote} as p2, one per minute)`, response: closingEvidence(dataDir, mint, prevDate) + closingEvidence(dataDir, mint, date) },
  };
}
