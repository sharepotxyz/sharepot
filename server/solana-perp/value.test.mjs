// node --test server/solana-perp/value.test.mjs — the Solana perp pool's token value since 2026-12-04: the Base pools'
// total-return chain (server/total-return.mjs), no issuer multiplier. Yahoo, Alpaca and Nasdaq are answered from here
// (a stubbed fetch; anything else — the Solana mainnet RPC the old rule read the multiplier from included — fails the
// test). SPY's closes and dividends are Yahoo's real ones (read 2026-12-04); the Alpaca key is a fake one in a temp file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-test-"));
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc: "http://127.0.0.1:1", programId: "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", pools: [] } }));
const KEYFILE = path.join(tmp, "alpaca.env");
fs.writeFileSync(KEYFILE, "ALPACA_KEY_ID=PKTESTKEY0001\nALPACA_SECRET_KEY=TESTSECRET\n", { mode: 0o600 });
Object.assign(process.env, { SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", PRICES_RETRY_MS: "1", ALPACA_ENV_FILE: KEYFILE });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { overCap, valueFor, evidenceBytes } = await import("./value.mjs");
const { realSources } = await import("./sources.mjs");
const { realSession } = await import("./perp.mjs");
const { knownClosesIn, forgetCloseIn } = await import("../total-return.mjs");
const { verifyAction } = await import("../perp-verify.mjs");
const { nyToUnix, addDays } = await import("../prices.mjs");

// ---------------------------------------------------------------- arithmetic, by hand (not total-return.mjs's own)
const c4 = (x) => BigInt(Math.round(x * 10_000));
const floorDiv = (a, b) => { const q = a / b; return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q; };
/** floor(((close + dividend) − prev) × 1e6 / prev), in 1/10,000 $ */
const ppmOf = (prev, close, div = 0) => floorDiv((c4(close + div) - c4(prev)) * 1_000_000n, c4(prev));
const oneStep = (v, prev, close, div = 0) => (v * (1_000_000n + ppmOf(prev, close, div))) / 1_000_000n;
const gapStep = (v, prev, close, div = 0) => (v * c4(close + div)) / c4(prev);
/** The rule until 2026-12-04: floor(round(close × 1e4) × 1e4 × floor(multiplier × 1e18) / 1e18). */
const oldRule = (close, m18) => (c4(close) * 10_000n * m18) / 10n ** 18n;
const M_BEFORE = 1_005_732_155_949_979_200n, M_AFTER = 1_007_474_126_658_766_000n;   // SPYx's multiplier before / after 2026-10-31 13:45 UTC

// ---------------------------------------------------------------- a stubbed world of sources
const usDate = (d) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
const respond = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
let calls = [];
// What Nasdaq really answers for SPY (asked 2026-12-04): it lists SPY under "etf" ("stocks": "Symbol not exists."), its
// historical table has the closes, and its dividend history is not available for a symbol not listed on Nasdaq (SPY is
// NYSE Arca) — no answer, which must never count as "no dividend" (audit 2026-12-04 H1; TSLA's "never provided a
// dividend" wording is the only "none" Nasdaq gives: server/official-close.test.mjs)
const STOCKS_UNKNOWN = { data: null, message: null, status: { rCode: 400, bCodeMessage: [{ code: 1001, errorMessage: "Symbol not exists." }], developerMessage: null } };
const NON_NASDAQ = { data: { dividendHeaderValues: [{ label: "Ex-Dividend Date", value: "N/A" }, { label: "Dividend Yield", value: "N/A" }, { label: "Annual Dividend", value: "N/A" }, { label: "P/E Ratio", value: "N/A" }], exDividendDate: "N/A", dividendPaymentDate: "N/A", yield: "N/A", annualizedDividend: "N/A", payoutRatio: "N/A", dividends: { asOf: null, headers: null, rows: null } }, message: "Dividend History for Non-Nasdaq symbols is not available", status: { rCode: 200, bCodeMessage: null, developerMessage: null } };
/**
 * fetch answered for SPY: Yahoo's chart (`bars` date → close, `divs` date → amount, last regular trade at the newest
 * bar's bell), Nasdaq's historical table (`nasdaq` dates, `nasdaqClose` overrides; `nasdaqStatus`) and its dividend
 * history as Nasdaq gives it for SPY (not available), Alpaca's SIP daily bars (`sip`, default = Yahoo's) and corporate
 * actions (`ca`; `caMode`: "ok", "empty" — no entry for SPY at all — or an HTTP status). Every other request fails the test.
 */
function world({ bars, divs = {}, nasdaq = Object.keys(bars), nasdaqClose = {}, nasdaqStatus = 200, sip = bars, ca = { "2026-03-20": 1.7, ...divs }, caMode = "ok", caStatus = caMode === "ok" || caMode === "empty" ? 200 : Number(caMode) }) {
  const dates = Object.keys(bars).sort(), bell = (d) => nyToUnix(d, "16:00");
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push(u);
    if (init.method === "POST") throw new Error(`unexpected POST ${u}`);
    let m;
    if ((m = u.match(/^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/SPY\?period1=(\d+)&period2=(\d+)&interval=1d&events=div%2Csplit$/))) {
      const inWin = dates.filter((d) => nyToUnix(d, "09:30") >= Number(m[1]) && nyToUnix(d, "09:30") < Number(m[2]));
      const events = { dividends: Object.fromEntries(Object.entries(divs).filter(([d]) => inWin.includes(d)).map(([d, a]) => [nyToUnix(d, "09:30"), { amount: a, date: nyToUnix(d, "09:30") }])) };
      return respond({ chart: { result: [{ meta: { regularMarketTime: bell(inWin.at(-1)), regularMarketPrice: bars[inWin.at(-1)] }, timestamp: inWin.map((d) => nyToUnix(d, "09:30")), indicators: { quote: [{ close: inWin.map((d) => bars[d]) }] }, events }] } });
    }
    if ((m = u.match(/^https:\/\/api\.nasdaq\.com\/api\/quote\/SPY\/historical\?assetclass=(\w+)&fromdate=([\d-]+)&todate=([\d-]+)&limit=10$/))) {
      if (nasdaqStatus !== 200) return respond("blocked", nasdaqStatus);
      if (m[1] !== "etf") return respond(STOCKS_UNKNOWN);
      const rows = nasdaq.filter((d) => d >= m[2] && d <= m[3]).sort().reverse().map((d) => ({ date: usDate(d), close: `$${(nasdaqClose[d] ?? bars[d]).toFixed(2)}` }));
      return respond({ data: { tradesTable: { rows } } });
    }
    if ((m = u.match(/^https:\/\/api\.nasdaq\.com\/api\/quote\/SPY\/dividends\?assetclass=(\w+)$/))) {
      if (nasdaqStatus !== 200) return respond("blocked", nasdaqStatus);
      return respond(m[1] === "etf" ? NON_NASDAQ : STOCKS_UNKNOWN);
    }
    if ((m = u.match(/^https:\/\/data\.alpaca\.markets\/v2\/stocks\/bars\?symbols=SPY&timeframe=1Day&start=([^&]+)&/))) {
      const d = Object.keys(sip).find((x) => new Date(nyToUnix(x, "00:00") * 1000).toISOString().replace(".000Z", "Z") === m[1]);
      return respond({ bars: { SPY: d ? [{ c: sip[d], t: new Date(nyToUnix(d, "00:00") * 1000).toISOString().replace(".000Z", "Z") }] : [] }, next_page_token: null });
    }
    if (/^https:\/\/data\.alpaca\.markets\/v1\/corporate-actions\?symbols=SPY&types=cash_dividend&/.test(u)) {
      if (caStatus !== 200) return respond('{"message":"forbidden."}', caStatus);
      if (caMode === "empty") return respond({ corporate_actions: {}, next_page_token: null });
      return respond({ corporate_actions: { cash_dividends: Object.entries(ca).map(([d, rate]) => ({ symbol: "SPY", ex_date: d, rate })) }, next_page_token: null });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
}
const SPY = { symbol: "SPY", tokenSymbol: "SPYx" };
/** valueFor at `date` (its bell + `after` seconds), chained from `lastValue` settled on `lastDate`. */
const price = (date, lastValue, lastDate, opts = {}, after = 1800) => valueFor(SPY, date, nyToUnix(date, "16:00"), nyToUnix(date, "16:00") + after, realSources, { lastValue, lastDate, ...opts });
const held = (r, re, alert) => { assert.equal(r.ok, false, `proposed ${r.value}`); assert.match(r.reason, re); if (alert !== undefined) assert.equal(!!r.alert, alert, r.reason); };
// "no dividend" needs two sources and, for SPY, Nasdaq has none to give: Alpaca's "none" and Yahoo's after its
// end-of-day update (prices.mjs YAHOO_REBUILD_SECS, bell + 7 h) — so a SPY day with no dividend is priced from here on
const LATE = 7 * 3600 + 300;

// SPY around the June 2026 dividend (Yahoo: 1.904 going ex 2026-06-18)
const JUNE = { "2026-06-12": 741.75, "2026-06-15": 754.8300170898438, "2026-06-16": 750.3300170898438, "2026-06-17": 740.9600219726562, "2026-06-18": 746.739990234375 };
const V0617 = oldRule(740.96, M_BEFORE);   // the value settled on 06-17 under the old rule (any value would do)

test("overCap: only a move strictly past the cap needs the admin; nothing before the first settlement", () => {
  const V = 10_000_000_000n;
  assert.equal(overCap(0n, V, 5000), null);
  assert.equal(overCap(V, V * 3n / 2n, 5000), null);          // +50 % exactly: the operator may
  assert.equal(overCap(V, V * 3n / 2n + 1n, 5000), 5000);      // just past it: the admin
  assert.equal(overCap(V, V / 2n, 5000), null);                // −50 % exactly
  assert.equal(overCap(V, V / 2n - 1n, 5000), -5000);
});

test("realSession: only the session's own closing bell, after the last settled one", async () => {
  const s = { sessionOn: async (d) => (d === "2026-11-30" ? { date: d, close: 1796072400 } : null) };
  assert.equal(await realSession(s, "2026-11-30", 1796072400, "2026-11-28"), null);
  assert.match(await realSession(s, "2026-11-29", 1796000000, null), /not an NYSE session/);
  assert.match(await realSession(s, "2026-11-30", 1796072400 + 60, null), /is not the 2026-11-30 close/);
  assert.match(await realSession(s, "2026-11-30", 1796072400, "2026-11-30"), /not after the last settled/);
});

// ---------------------------------------------------------------- an ex-dividend day
test("ex-dividend day (SPY 2026-06-18): the move includes the $1.904 dividend — +1.04 %, not the price's +0.78 %", async () => {
  world({ bars: JUNE, divs: { "2026-06-18": 1.904 }, ca: { "2026-03-20": 1.7, "2026-06-18": 1.903978 } });
  const r = await price("2026-06-18", V0617, "2026-06-17", { knownCloses: { "2026-06-17": 740.96 } });   // the operator: its record of 06-17
  assert.equal(r.ok, true, r.reason);
  assert.equal(ppmOf(740.96, 746.74), 7800n);                 // the price alone: +0.78 %
  assert.equal(ppmOf(740.96, 746.74, 1.904), 10370n);         // with the dividend: +1.04 %
  assert.equal(r.value, oneStep(V0617, 740.96, 746.74, 1.904));
  assert.equal(r.doc.sessions[0].movePpm, 10370);
  assert.deepEqual([r.doc.sessions[0].prevClose, r.doc.sessions[0].close, r.doc.sessions[0].dividend], [740.96, 746.74, 1.904]);
  // the evidence lets anyone redo it: the rule, both closes, the dividend and who confirmed what, the raw answers
  assert.equal(r.doc.rule, "total-return"); assert.equal(r.doc.from, "2026-06-17"); assert.equal(r.doc.lastValue, V0617.toString()); assert.equal(r.doc.close, 746.74);
  assert.match(r.doc.formula, /floor\(lastValue x \(1e6 \+ movePpm\) \/ 1e6\)/);
  assert.equal(r.doc.sessions[0].official.rule, "yahoo+alpaca-sip"); assert.equal(r.doc.sessions[0].official.alpaca.close, 746.739990234375);
  assert.deepEqual(r.doc.dividends, [{ date: "2026-06-18", yahoo: 1.904, source: "alpaca-corporate-actions", amount: 1.903978, agreed: true, used: 1.904 }]);
  assert.deepEqual(r.doc.evidence.map((e) => e.source.split("?")[0]), ["https://query1.finance.yahoo.com/v8/finance/chart/SPY", "alpaca-sip", "alpaca-corporate-actions"]);
  assert.equal(calls.some((u) => /solana|mainnet/.test(u)), false, "nothing asks the issuer's multiplier");
  const a = evidenceBytes(r.doc), b = evidenceBytes(JSON.parse(a.text));
  assert.equal(a.hash.length, 32); assert.deepEqual(a.hash, b.hash);   // the file's bytes re-hash to the same 32 bytes
  // the verifier on its first day (no record of 06-17): the close it chains from is confirmed first, the same value
  const v = await price("2026-06-18", V0617, "2026-06-17");
  assert.equal(v.ok, true, v.reason); assert.equal(v.value, r.value);
  assert.equal(v.doc.sessions[0].prevOfficial.rule, "yahoo+alpaca-sip"); assert.equal(v.doc.sessions[0].prevOfficial.close, 740.96);
  assert.deepEqual(v.doc.evidence.map((e) => e.source.split("?")[0]), ["https://query1.finance.yahoo.com/v8/finance/chart/SPY", "alpaca-sip", "alpaca-sip", "alpaca-corporate-actions"]);
  assert.equal(r.doc.sessions[0].prevOfficial, undefined, "a recorded close is not asked again");
  // a day with no dividend: "none" needs two sources; Nasdaq has no answer for SPY, so Alpaca's "none" (SPY's dividends
  // are listed, none that day) waits for Yahoo's end-of-day update to say none too
  held(await price("2026-06-17", V0617, "2026-06-16"), /fewer than two sources can say there is none \(Alpaca: none; Nasdaq: unreachable \(nasdaq: no dividend history for SPY \(Dividend History for Non-Nasdaq symbols/, false);
  const plain = await price("2026-06-17", V0617, "2026-06-16", {}, LATE);
  assert.equal(plain.ok, true, plain.reason);
  assert.deepEqual(plain.doc.dividends.map((d) => [d.amount, d.source]), [[0, "alpaca-corporate-actions+yahoo"]]);
});

test("a dividend listed by only one source holds the day: never proposed without it, never with it on one word", async () => {
  // Yahoo lists $1.904; Alpaca and Nasdaq have SPY's dividends but none that day: a human decides (alert, dispute)
  world({ bars: JUNE, divs: { "2026-06-18": 1.904 }, ca: { "2026-03-20": 1.7 } });
  const r1 = await price("2026-06-18", V0617, "2026-06-17");
  held(r1, /no second source agrees \(Alpaca: none; Nasdaq: unreachable \(nasdaq: no dividend history for SPY/, true); assert.equal(r1.dispute, true);
  assert.equal(r1.disputeDate, "2026-06-18");
  // Yahoo lists $1.904; neither Alpaca (403) nor Nasdaq (blocked) can say: it waits, quietly
  world({ bars: JUNE, divs: { "2026-06-18": 1.904 }, caStatus: 403, nasdaqStatus: 403 });
  const sip = await price("2026-06-18", V0617, "2026-06-17");
  held(sip, /no second source yet/, false); assert.equal(sip.wait, "dividend");
  // Alpaca lists it, Yahoo has not posted it yet (its end-of-day rebuild): waits — the price-only +0.78 % is never sent
  world({ bars: JUNE, ca: { "2026-03-20": 1.7, "2026-06-18": 1.903978 } });
  const r3 = await price("2026-06-18", V0617, "2026-06-17");
  held(r3, /is listed \(Alpaca: \$1\.903978; Nasdaq: unreachable .*\); Yahoo's response has none yet/, false);
  // still none from Yahoo after its rebuild (bell + 7 h): a human decides
  held(await price("2026-06-18", V0617, "2026-06-17", {}, 8 * 3600), /still has none after its end-of-day rebuild/, true);
  // a human's override (the admin's PERP_DIVIDEND, dividends.json) settles it, and says so in the evidence
  const o = await price("2026-06-18", V0617, "2026-06-17", { dividendOverrides: { "2026-06-18": { amount: 1.904, reason: "SPY Q2 2026, State Street's notice" } } });
  assert.equal(o.ok, true, o.reason); assert.equal(o.value, oneStep(V0617, 740.96, 746.74, 1.904));
  assert.deepEqual(o.doc.dividends[0], { date: "2026-06-18", yahoo: 0, source: "human", amount: 1.904, reason: "SPY Q2 2026, State Street's notice", agreed: true, used: 1.904 });
});

// ---------------------------------------------------------------- the payment date
// SPYx's multiplier went 1.0057321… → 1.0074741… at 2026-10-31 13:45 UTC (a Saturday), the Q3 dividend's payment date.
const OCT = { "2026-10-27": 769.6599731445312, "2026-10-28": 772.3099975585938, "2026-10-29": 769.3599853515625, "2026-10-30": 755.719970703125, "2026-11-02": 752.0999755859375 };
test("the payment-date multiplier change has no effect: 10-30 → 11-02 moves by SPY's −0.48 %, not +0.17 % more", async () => {
  world({ bars: OCT });
  const V = oldRule(755.72, M_BEFORE);                 // 10-30, settled under the old rule
  const r = await price("2026-11-02", V, "2026-10-30", {}, LATE);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, oneStep(V, 755.72, 752.10));
  assert.equal(calls.some((u) => !/query1\.finance\.yahoo\.com|api\.nasdaq\.com|data\.alpaca\.markets/.test(u)), false, calls.join("\n"));
  const old = oldRule(752.10, M_AFTER);                // what close × multiplier would have proposed
  const jump = Number(old - r.value) / Number(r.value);
  assert.ok(jump > 0.0017 && jump < 0.00175, `the old rule's payment-date jump: ${jump}`);
  assert.equal(JSON.stringify(r.doc).includes("ultiplier"), false, "the evidence names no multiplier");
});

// ---------------------------------------------------------------- skipped days and closures
const SEP = { "2026-09-15": 757.3900146484375, "2026-09-16": 754.0499877929688, "2026-09-17": 762.5999755859375, "2026-09-18": 761.6900024414062, "2026-09-21": 773.5 };
test("a skipped day between two settled days: the next value spans it, its dividend included (SPY 2026-09-18, $1.889)", async () => {
  world({ bars: SEP, divs: { "2026-09-18": 1.889 }, ca: { "2026-03-20": 1.7, "2026-09-18": 1.888834 } });
  const V = 76_826_000_000n;
  const r = await price("2026-09-21", V, "2026-09-17", { closedSessions: ["2026-09-18"] }, LATE);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, gapStep(gapStep(V, 762.60, 761.69, 1.889), 761.69, 773.50));
  assert.deepEqual(r.doc.sessions[0].gapSteps.map((s) => [s.date, s.prevClose, s.close, s.dividend]), [["2026-09-18", 762.6, 761.69, 1.889], ["2026-09-21", 761.69, 773.5, 0]]);
  assert.deepEqual(r.doc.dividends.map((d) => [d.date, d.amount, d.used]), [["2026-09-18", 1.888834, 1.889], ["2026-09-21", 0, 0]]);
  assert.match(r.doc.formula, /gapSteps/); assert.match(r.doc.formula, /dividends\[\]\.used/);
  assert.equal(r.doc.sessions[0].dividend, 0, "over a gap the session's dividend is the target day's as used (L4)");
  // the skipped day's own dividend must be confirmed too: Yahoo alone holds the day
  world({ bars: SEP, divs: { "2026-09-18": 1.889 }, ca: { "2026-03-20": 1.7 } });
  const h = await price("2026-09-21", V, "2026-09-17", { closedSessions: ["2026-09-18"] }, LATE);
  held(h, /dividend going ex on 2026-09-18 is \$1\.889; no second source agrees/, true);
  assert.equal(h.disputeDate, "2026-09-18", "the Telegram's override names the skipped day (L1)");
});

// D is in the NYSE table but the market never opened (a national day of mourning): Yahoo and Nasdaq both go from D−1 to D+1
const D0 = "2026-12-08", D = "2026-12-09", D1 = "2026-12-10";
const DEC = { "2026-12-02": 738.86, "2026-12-03": 739.18, "2026-12-04": 741.2, "2026-12-07": 743.5, [D0]: 744.25, [D1]: 739.4 };
test("an unscheduled closure skipped between two settled days: D−1 → D+1 in one step, once both sources lack D", async () => {
  const V = 74_900_000_000n;
  world({ bars: DEC });
  const r = await price(D1, V, D0, { closedSessions: [D] }, 7 * 3600);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, gapStep(V, 744.25, 739.40));
  assert.deepEqual(r.doc.sessions[0].closedSessions, [D]);
  assert.deepEqual(r.doc.sessions[0].gapSteps.map((s) => s.date), [D1]);
  // holds unless the day was skipped on-chain AND Nasdaq lacks it too; the close is still official
  held(await price(D1, V, D0, { closedSessions: [] }, 7 * 3600), /no bar for 2026-12-09, which was not skipped on-chain/, true);
  world({ bars: DEC, nasdaq: [...Object.keys(DEC), D], nasdaqClose: { [D]: 742 } });
  held(await price(D1, V, D0, { closedSessions: [D] }, 7 * 3600), /Nasdaq has a close for it/, true);
  world({ bars: DEC, nasdaq: Object.keys(DEC).filter((d) => d !== D1) });
  held(await price(D1, V, D0, { closedSessions: [D] }, 7 * 3600), /waiting for Nasdaq's 2026-12-10 close/);
  world({ bars: DEC, nasdaqStatus: 403 });
  held(await price(D1, V, D0, { closedSessions: [D] }, 7 * 3600), /unreachable/);
  world({ bars: DEC, sip: { ...DEC, [D1]: 739.9 }, nasdaqClose: { [D1]: 739.9 } });
  held(await price(D1, V, D0, { closedSessions: [D] }, 7 * 3600), /not on one cent/, true);
  // the day after a closure, chained one session from D+1 (the closure is behind it)
  world({ bars: { ...DEC, "2026-12-11": 741.0 } });
  const next = await price("2026-12-11", r.value, D1, {}, LATE);
  assert.equal(next.ok, true, next.reason); assert.equal(next.value, oneStep(r.value, 739.40, 741.0));
});

// ---------------------------------------------------------------- the first day under this rule
test("the first value under the new rule chains from the last close x multiplier value: no jump", async () => {
  // the pool as settled on 2026-12-03 (day 3): 739.18 x 1.007474126658766 = 744.70472494, its evidence in the old format
  const dir = fs.mkdtempSync(path.join(tmp, "pool-")), V3 = 74_470_472_494n;
  assert.equal(oldRule(739.18, M_AFTER), V3);
  fs.writeFileSync(path.join(dir, "evidence-3.json"), JSON.stringify({ symbol: "SPY", token: "SPYx", date: "2026-12-03", close: 739.18, multiplier: "1.007474126658766", value: V3.toString(), sessions: [{ date: "2026-12-03", close: 739.18, prevDate: "2026-12-02", prevClose: 738.86 }] }));
  const known = knownClosesIn(dir);
  assert.equal(known["2026-12-03"], 739.18);
  world({ bars: DEC });
  const r = await price("2026-12-04", V3, "2026-12-03", { knownCloses: known }, LATE);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, oneStep(V3, 739.18, 741.20));
  // no jump: the old rule (the multiplier unchanged) would have given the same value but for rounding (< 1 ppm), and the
  // bare close — what a restart would give — is 0.74 % below
  const old = oldRule(741.20, M_AFTER), d = Number(r.value > old ? r.value - old : old - r.value);
  assert.ok(d / Number(old) < 1e-6, `${r.value} vs ${old}`);
  assert.notEqual(r.value, c4(741.20) * 10_000n);
  // the previous close it chains from is the one recorded when day 3 settled: Yahoo rewriting it holds the day
  world({ bars: { ...DEC, "2026-12-03": 739.5 } });
  held(await price("2026-12-04", V3, "2026-12-03", { knownCloses: known }), /Yahoo now gives 739\.5 for the 2026-12-03 close, but 739\.18 was recorded/, true);
});

test("the first settlement of a new pool proposes the close itself", async () => {
  world({ bars: DEC });
  const r = await price("2026-12-04", 0n, null);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, 74_120_000_000n);
  assert.equal(r.doc.from, null); assert.match(r.doc.formula, /first settlement/);
});

// ---------------------------------------------------------------- the verifier
test("the verifier rejects a value computed with the old rule (close x multiplier) on an ex-dividend day", async () => {
  world({ bars: JUNE, divs: { "2026-06-18": 1.904 }, ca: { "2026-03-20": 1.7, "2026-06-18": 1.903978 } });
  const r = await price("2026-06-18", V0617, "2026-06-17");
  assert.equal(r.ok, true, r.reason);
  const at = nyToUnix("2026-06-18", "16:30"), args = { r, matched: false, now: at + 600, windowEnd: at + 6 * 3600, canReject: true, rejectUnverifiedSecs: 3600 };
  const oldProposal = oldRule(746.74, M_BEFORE);   // the ex-date drop: 0.26 % below the total return
  assert.ok(oldProposal < r.value);
  const a = verifyAction({ ...args, proposed: oldProposal });
  assert.equal(a.act, "reject"); assert.match(a.why, /MISMATCH/);
  assert.equal(verifyAction({ ...args, proposed: r.value }).act, "verified");
  assert.equal(verifyAction({ ...args, proposed: oldProposal, canReject: false }).act, "wrong");   // no guardian key: a Telegram
});

// ---------------------------------------------------------------- the official close with Alpaca (server/fixtures/prices)
// NVDA 2026-12-02 (recorded responses; see server/official-close.test.mjs): Yahoo's 151.72 and Alpaca's SIP 151.72 on one
// cent 30 min after the bell, Nasdaq not published yet, the $0.25 dividend going ex. The Base incident: before Yahoo's
// end-of-day rebuild its response has no dividend event, and the value without it must never go out.
test("official close via Alpaca, and the Base incident: held until Yahoo posts the $0.25 dividend, then the total return", async () => {
  const FX = (n) => fs.readFileSync(new URL(`../fixtures/prices/${n}`, import.meta.url), "utf8");
  const AFTER = FX("yahoo-NVDA-2026-12-02.json"), BEFORE = (() => { const j = JSON.parse(AFTER); delete j.chart.result[0].events; return JSON.stringify(j); })();
  const nasdaq = (() => { const j = JSON.parse(FX("nasdaq-hist-NVDA-2026-12-02.json")); j.data.tradesTable.rows = j.data.tradesTable.rows.filter((r) => r.date !== "12/02/2026"); return JSON.stringify(j); })();
  const stub = (yahoo) => async (url) => {
    const u = String(url), ok = (b) => new Response(b, { status: 200 });
    if (u.includes("query1.finance.yahoo.com/v8/finance/chart/NVDA")) return ok(yahoo);
    if (u.includes("api.nasdaq.com/api/quote/NVDA/historical")) return ok(nasdaq);
    if (u.includes("api.nasdaq.com/api/quote/NVDA/dividends")) return ok(FX("nasdaq-div-NVDA.json"));
    if (u.includes("data.alpaca.markets/v2/stocks/bars?symbols=NVDA&")) return ok(FX("alpaca-sip-NVDA-2026-12-02.json"));
    if (u.includes("data.alpaca.markets/v1/corporate-actions?symbols=NVDA&")) return ok(FX("alpaca-div-NVDA-2026-12-02.json"));
    throw new Error("unexpected fetch " + u);
  };
  const nv = { symbol: "NVDA", tokenSymbol: "NVDAx" }, bell = nyToUnix("2026-12-02", "16:00"), LAST = 15_666_950_900n;
  const at = (yahoo) => { globalThis.fetch = stub(yahoo); return valueFor(nv, "2026-12-02", bell, bell + 1800, realSources, { lastValue: LAST, lastDate: "2026-12-01" }); };
  held(await at(BEFORE), /Yahoo's response has none yet/, false);
  const r = await at(AFTER);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, 15_196_942_373n);   // 156.669509 x (151.72 + 0.25) / 156.67, as Base re-proposed it
  assert.equal(r.doc.sessions[0].official.rule, "yahoo+alpaca-sip");
  assert.deepEqual(r.doc.evidence.slice(1).map((e) => e.source), ["alpaca-sip", "alpaca-corporate-actions"]);   // named by source, no URL
  delete process.env.ALPACA_ENV_FILE;
  try { held(await at(AFTER), /ALPACA_ENV_FILE is not set.*waiting for Yahoo and Nasdaq/, false); }
  finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
});

// ---------------------------------------------------------------- the local test network's fake sources
test("fake sources (localnet): chained from the last settled value like real ones; without dividends exactly close x 1e8", async () => {
  const { sourcesFor } = await import("./sources.mjs");
  const file = path.join(tmp, "fake.json"), base = "2030-01-01", at = (i) => addDays(base, i);
  fs.writeFileSync(file, JSON.stringify({ start: 1_000_000, daySecs: 60, base, closes: { [at(1)]: 100, [at(2)]: 105, [at(3)]: 99.75, [at(4)]: 101, [at(5)]: 102, [at(7)]: 101 }, dividends: { [at(8)]: 1 } }));
  process.env.SOLANA_PERP_FAKE_FILE = file;
  try {
    const src = sourcesFor(), one = 100_000_000n;
    const v = async (i, last, lastI) => valueFor(SPY, at(i), 1_000_000 + i * 60, 0, src, { lastValue: last, lastDate: lastI ? at(lastI) : null });
    const first = await v(1, 0n, null);
    assert.equal(first.value, 100n * one);
    let last = first.value;
    for (const [i, close] of [[2, 105], [3, 99.75], [4, 101], [5, 102]]) { const r = await v(i, last, i - 1); assert.equal(r.value, c4(close) * 10_000n, `day ${i}`); last = r.value; }
    held(await v(6, last, 5), /no fake close/, false);
    // day 6 rescued (no close: last value carried over); day 7 chains from it over the closes that exist
    assert.equal((await v(7, last, 6)).value, 101n * one);
    // a fake dividend adds to the move like a real one
    const f = JSON.parse(fs.readFileSync(file, "utf8")); f.closes[at(8)] = 100; fs.writeFileSync(file, JSON.stringify(f));
    assert.equal((await v(8, 101n * one, 7)).value, 101n * one);   // 101 → 100 with a $1 dividend: no move
  } finally { delete process.env.SOLANA_PERP_FAKE_FILE; }
});

// ================================================================ fix review of the total-return change (2026-12-04)
// H1: Nasdaq's "not available" for SPY is no answer. SPY's December ex-date: Fri 2026-12-18, say $1.95 (closes made up).
const XD = "2026-12-18", XP = "2026-12-17", XV = 75_000_000_000n, XDIV = 1.95;
const XBARS = { "2026-12-14": 744.10, "2026-12-15": 742.30, "2026-12-16": 745.00, [XP]: 746.20, [XD]: 745.40 };
const xprice = (after, w) => { world({ bars: XBARS, ...w }); return price(XD, XV, XP, { knownCloses: { [XP]: 746.2 } }, after); };
test("H1: an ex-date with Alpaca silent, empty or down is held — never the price-only value — and proposed once the dividend is confirmed", async () => {
  // bell + 30 min: Yahoo has not posted the dividend yet (its end-of-day update), Alpaca lists SPY's earlier dividends
  // but not this one: before the fix this proposed 745.40 / 746.20 with no dividend (the longs −0.26 %)
  held(await xprice(1800, {}), /fewer than two sources can say there is none/, false);
  held(await xprice(1800, { caMode: "empty" }), /fewer than two sources can say there is none \(Alpaca: no dividend on record; Nasdaq: unreachable/, false);
  held(await xprice(1800, { caMode: "403" }), /fewer than two sources can say there is none \(Alpaca: Alpaca unavailable \(403/, false);
  // Yahoo's update late (bell + 7 h 05 min, still no event) with Alpaca down or empty: still held (one source)
  held(await xprice(LATE, { caMode: "403" }), /fewer than two sources/, false);
  held(await xprice(LATE, { caMode: "empty" }), /fewer than two sources/, false);
  // Yahoo's update posts the $1.95 but Alpaca still has nothing: Yahoo alone never sets an amount — a human decides
  const lone = await xprice(6 * 3600, { divs: { [XD]: XDIV }, ca: { "2026-03-20": 1.7 } });
  held(lone, /going ex on 2026-12-18 is \$1\.95; no second source agrees/, true); assert.equal(lone.dispute, true);
  held(await xprice(6 * 3600, { divs: { [XD]: XDIV }, caMode: "empty" }), /no second source yet/, false);
  // Yahoo's update and Alpaca's list on the same $1.95: proposed with it
  const ok = await xprice(6 * 3600, { divs: { [XD]: XDIV }, ca: { "2026-03-20": 1.7, [XD]: XDIV } });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.value, oneStep(XV, 746.20, 745.40, XDIV));
  assert.deepEqual(ok.doc.dividends.map((d) => [d.date, d.source, d.amount, d.used]), [[XD, "alpaca-corporate-actions", XDIV, XDIV]]);
  // a day with no dividend: proposed once Yahoo's update says none too (Alpaca "none" + Yahoo), not with Alpaca alone
  world({ bars: XBARS });
  held(await price("2026-12-17", XV, "2026-12-16", { knownCloses: { "2026-12-16": 745 } }, 6 * 3600), /fewer than two sources/, false);
  const none = await price("2026-12-17", XV, "2026-12-16", { knownCloses: { "2026-12-16": 745 } }, LATE);
  assert.equal(none.ok, true, none.reason); assert.equal(none.doc.dividends[0].source, "alpaca-corporate-actions+yahoo");
});

// M1: a closure D noticed only after its skip deadline is rescued (settled, last value carried, no bar anywhere)
const RD0 = "2026-12-08", RD = "2026-12-09", RD1 = "2026-12-10", RD2 = "2026-12-11", RV = 74_900_000_000n;
const RBARS = { "2026-12-03": 739.18, "2026-12-04": 741.2, "2026-12-07": 743.5, [RD0]: 744.25, [RD1]: 739.4, [RD2]: 741.0 };
test("M1: after a rescued closure the pool moves on — the next day (or the one after a skip) chains from the bar before it", async () => {
  world({ bars: RBARS });
  const known = { [RD0]: 744.25 };
  // chainInputs puts the last settled day into closedSessions (perp.test.mjs): D+1 goes D−1 → D+1, Nasdaq vouching for D
  const a1 = await price(RD1, RV, RD, { closedSessions: [RD], knownCloses: known }, LATE);
  assert.equal(a1.ok, true, a1.reason);
  assert.equal(a1.value, oneStep(RV, 744.25, 739.40));
  assert.deepEqual([a1.doc.sessions[0].prevDate, a1.doc.sessions[0].closedSessions], [RD0, [RD]]);
  // D+1 skipped as the hold advised, then D+2: the gap starts from the bar before D (it was stuck for good before the fix)
  const a2 = await price(RD2, RV, RD, { closedSessions: [RD1, RD], knownCloses: known }, LATE);
  assert.equal(a2.ok, true, a2.reason);
  assert.equal(a2.value, gapStep(gapStep(RV, 744.25, 739.40), 739.40, 741.0));
  assert.deepEqual([a2.doc.sessions[0].prevDate, a2.doc.sessions[0].closedSessions, a2.doc.sessions[0].gapSteps.map((s) => s.date)], [RD0, [RD], [RD1, RD2]]);
  // without the rescued day in closedSessions (as before the fix): held, as reported
  held(await price(RD1, RV, RD, { closedSessions: [] }, LATE), /a session is missing/, true);
  held(await price(RD2, RV, RD, { closedSessions: [RD1] }, LATE), /no SPY bar for the last settled close 2026-12-09/, true);
  // the rescued day did trade per Nasdaq: not a closure, held
  world({ bars: RBARS, nasdaq: [...Object.keys(RBARS), RD], nasdaqClose: { [RD]: 742 } });
  held(await price(RD1, RV, RD, { closedSessions: [RD], knownCloses: known }, LATE), /Nasdaq has a close for it/, true);
});

// M2: a rescued day D (the sources disagreed: Yahoo 745.00, Alpaca and Nasdaq 741.20); D+1 must not chain from Yahoo's 745
test("M2: a rescued day's close is confirmed before the next day chains from it: Yahoo 0.5 % off holds the day and the verifier rejects", async () => {
  const BB = { "2026-12-02": 738.86, "2026-12-03": 739.18, "2026-12-04": 745.0, "2026-12-07": 743.5 }, VB = 74_470_472_494n;
  const dir = fs.mkdtempSync(path.join(tmp, "rescue-"));
  fs.writeFileSync(path.join(dir, "evidence-4.json"), JSON.stringify({ kind: "rescue", date: "2026-12-04", value: VB.toString(), reason: "Yahoo 745 and Nasdaq 741.2 are not on one cent" }));
  const known = knownClosesIn(dir);
  assert.equal(known["2026-12-04"], undefined, "a rescue evidence file records no close");
  world({ bars: BB, sip: { ...BB, "2026-12-04": 741.2 }, nasdaqClose: { "2026-12-04": 741.2 } });
  const r = await price("2026-12-07", VB, "2026-12-04", { knownCloses: known }, LATE);
  held(r, /the 2026-12-04 close the move starts from \(745\) has no record on this host and is not confirmed: Yahoo 745, Alpaca SIP 741\.2 and Nasdaq 741\.2 are not on one cent/, true);
  assert.equal(r.conflict, true);
  // what the unconfirmed close would give (0.5 % off the confirmed one) is rejected, matched before or not
  const wrong = oneStep(VB, 745.0, 743.5), args = { r, now: 0, windowEnd: 1e12, canReject: true, rejectUnverifiedSecs: 3600 };
  assert.ok(Number(oneStep(VB, 741.2, 743.5) - wrong) / Number(wrong) > 0.005);
  assert.equal(verifyAction({ ...args, proposed: wrong, matched: false }).act, "reject");
  assert.equal(verifyAction({ ...args, proposed: wrong, matched: true }).act, "reject");
  // the verifier with no record of 12-04 either (nothing knew it): the same hold
  held(await price("2026-12-07", VB, "2026-12-04", {}, LATE), /has no record on this host and is not confirmed/, true);
  // a rescued day whose Yahoo close the sources do confirm: chained from it, the confirmation in the evidence
  world({ bars: { ...BB, "2026-12-04": 741.2 } });
  const ok = await price("2026-12-07", VB, "2026-12-04", { knownCloses: known }, LATE);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.value, oneStep(VB, 741.2, 743.5));
  assert.equal(ok.doc.sessions[0].prevOfficial.rule, "yahoo+alpaca-sip");
  // a verifier that matched a proposal and later rejected it forgets the close it had recorded (forgetCloseIn)
  fs.writeFileSync(path.join(dir, "closes.json"), JSON.stringify({ "2026-12-03": 739.18, "2026-12-04": 745 }));
  forgetCloseIn(dir, "2026-12-04"); forgetCloseIn(dir, "2026-12-05");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "closes.json"), "utf8")), { "2026-12-03": 739.18 });
});
