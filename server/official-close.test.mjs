// node --test server/official-close.test.mjs — the perp pools' official close rule (prices.mjs officialClose, closeMove
// with `official`, confirmDividends, the Alpaca readers) and the Base job's value under it, against responses recorded
// on 2026-12-03 (server/fixtures/prices: Yahoo's NVDA chart as published in the evidence of Base NVDA day 10, Alpaca's
// SIP bars / corporate actions / IEX latest trade / its 403 body, Nasdaq's historical table and dividend history).
// No network: fetch is answered from here and anything unexpected fails; Chainlink's feed on Base mainnet is answered
// as a JSON-RPC call with the price that feed had at the 2026-12-02 bell. The Alpaca key is a fake one in a temp file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-official-"));
const KEYFILE = path.join(tmp, "alpaca-data.env"), KEY_ID = "PKTESTKEY0123456", KEY_SECRET = "TESTSECRETvalue4567";
fs.writeFileSync(KEYFILE, `ALPACA_KEY_ID=${KEY_ID}\nALPACA_SECRET_KEY=${KEY_SECRET}\n`, { mode: 0o600 });
Object.assign(process.env, { ALPACA_ENV_FILE: KEYFILE, PRICES_RETRY_MS: "1", EVM_CHAIN: "base-sepolia",
  // the Base crontab's 30-minute wait for Nasdaq, under which the incident happened
  SECOND_SOURCE_GRACE_SECS: "1800" });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const P = await import("./prices.mjs");
const { valueFor: baseValueFor, holdAlerts, dividendOverrides, dividendOverrideFromEnv, poolDir } = await import("./evm/perp.mjs");
const { verifyAction } = await import("./perp-verify.mjs");
const c4 = (x) => BigInt(Math.round(x * 10_000));
const { nyToUnix, centsOf } = P;

const FX = (n) => fs.readFileSync(new URL(`./fixtures/prices/${n}`, import.meta.url), "utf8");
const respond = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// Yahoo's NVDA chart after its end-of-day rebuild (the $0.25 dividend going ex 2026-12-02 is in it), and the same
// response as it stood at 21:30Z: the incident's first proposal is exactly this response without that event — its value
// 151.71937919 = 156.669509 x 151.72 / 156.67 (floored ppm), the re-proposal 151.96942373 = 156.669509 x 151.97 / 156.67.
const YAHOO_AFTER = FX("yahoo-NVDA-2026-12-02.json");
const YAHOO_BEFORE = (() => { const j = JSON.parse(YAHOO_AFTER); delete j.chart.result[0].events; return JSON.stringify(j); })();
const yahooWith = (closeOn1202) => { const j = JSON.parse(YAHOO_AFTER); const q = j.chart.result[0].indicators.quote[0].close; q[q.length - 1] = closeOn1202; return JSON.stringify(j); };
// Nasdaq's table publishes the day after the after-hours session: before that it ends at 12/01
const NASDAQ_AFTER = FX("nasdaq-hist-NVDA-2026-12-02.json");
const NASDAQ_BEFORE = (() => { const j = JSON.parse(NASDAQ_AFTER); j.data.tradesTable.rows = j.data.tradesTable.rows.filter((r) => r.date !== "12/02/2026"); return JSON.stringify(j); })();
const nasdaqWith = (close) => { const j = JSON.parse(NASDAQ_AFTER); j.data.tradesTable.rows.find((r) => r.date === "12/02/2026").close = `$${close}`; return JSON.stringify(j); };
const SIP_NVDA = FX("alpaca-sip-NVDA-2026-12-02.json"), CA_NVDA = FX("alpaca-div-NVDA-2026-12-02.json"), NASDAQ_DIV = FX("nasdaq-div-NVDA.json");
const sipWith = (close) => { const j = JSON.parse(SIP_NVDA); j.bars.NVDA[0].c = close; return JSON.stringify(j); };
const SIP_403 = FX("alpaca-403-recent-sip.json");

// Chainlink NVDA/USD on Base mainnet at the 2026-12-02 bell (from the evidence): 151.49595185, updated 20:58:38Z
const FEED = "0x04689a41629776563E6822F76f2e57D148d28513";
const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0");
const ROUND = (1n << 64n) | 500n;
const latestRound = "0x" + [ROUND, 15149595185n, 1796245118n, 1796245118n, ROUND].map(word).join("");
const chainlinkRpc = async (_u, init) => {
  const body = JSON.parse(init.body), one = (r) => ({ jsonrpc: "2.0", id: r.id, result: r.method === "eth_call" ? latestRound : "0x2105" });
  return respond(Array.isArray(body) ? body.map(one) : one(body));
};

let calls = [];
/** fetch answered from `routes` ([regex, handler]); every request is recorded with its headers. */
function serve(routes) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ url: u, headers: { ...(init.headers ?? {}) } });
    for (const [re, fn] of routes) if (re.test(u)) return fn(u, init);
    throw new Error(`unexpected fetch ${u}`);
  };
}
const R = {
  yahoo: (body) => [/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/NVDA\?/, () => respond(body)],
  nasdaq: (body) => [/api\.nasdaq\.com\/api\/quote\/NVDA\/historical\?/, () => respond(body)],
  nasdaqDiv: (body = NASDAQ_DIV) => [/api\.nasdaq\.com\/api\/quote\/NVDA\/dividends\?/, () => respond(body)],
  sip: (body = SIP_NVDA, status = 200) => [/data\.alpaca\.markets\/v2\/stocks\/bars\?symbols=NVDA&/, () => respond(body, status)],
  ca: (body = CA_NVDA, status = 200) => [/data\.alpaca\.markets\/v1\/corporate-actions\?symbols=NVDA&/, () => respond(body, status)],
  chainlink: () => [/mainnet\.base\.org/, chainlinkRpc],
};
const alpacaCalls = () => calls.filter((c) => c.url.includes("data.alpaca.markets"));

const BELL = nyToUnix("2026-12-02", "16:00");                 // 21:00Z
const PROPOSED = BELL + 1800;                                  // 21:30Z: the job's first try (PERP_PROPOSE_DELAY_SECS)
const NVDA = { symbol: "NVDA", label: "NVDA", feed: FEED, mainnetToken: null };
const LAST_VALUE = 15666950900n;                               // day 9 (2026-12-01), settled
const KNOWN = { "2026-11-30": 152.55, "2026-12-01": 156.67 };   // what the verifier recorded (closes.json)
const base = (now, opts = {}) => baseValueFor(NVDA, "2026-12-02", LAST_VALUE, "2026-12-01", now, { knownCloses: KNOWN, ...opts });

// ---------------------------------------------------------------- the incident (Base, NVDA day 10, 2026-12-02)
test("NVDA 2026-12-02 at 21:30Z, as the job and the verifier saw it: no dividend in Yahoo's response yet — held, never 151.71937919", async () => {
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.nasdaqDiv(), R.chainlink()]);
  const r = await base(PROPOSED);
  assert.equal(r.ok, false, `proposed ${r.value} (the incident's value was 15171937919)`);
  assert.equal(r.alert, false, "Yahoo catching up is a wait, not an alarm");
  assert.match(r.reason, /NVDA dividend going ex on 2026-12-02 is listed \(Alpaca: \$0\.25; Nasdaq: \$0\.25\); Yahoo's response has none yet/);
  // the close itself was right at 21:30Z: Yahoo and Alpaca SIP on one cent, 30 min after the bell, no Nasdaq needed
  const m = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
  assert.equal(m.ok, true, m.reason);
  assert.equal(m.detail.close, 151.72);
  assert.deepEqual(m.detail.official, { rule: "yahoo+alpaca-sip", agreed: true, close: 151.72, alpaca: { source: "alpaca-sip", feed: "sip", adjustment: "raw", close: 151.72, agreed: true }, nasdaq: null });
  assert.equal(m.detail.crossCheck.agreed, null);
});

test("NVDA 2026-12-02 after Yahoo's rebuild: the total return with the confirmed $0.25 dividend, 151.96942373", async () => {
  for (const nasdaq of [NASDAQ_BEFORE, NASDAQ_AFTER]) {
    serve([R.yahoo(YAHOO_AFTER), R.nasdaq(nasdaq), R.sip(), R.ca(), R.chainlink()]);
    const r = await base(PROPOSED);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.value, 15196942373n);
    assert.equal(r.doc.sessions[0].official.rule, "yahoo+alpaca-sip");
    assert.equal(r.doc.sessions[0].crossCheck.agreed, nasdaq === NASDAQ_AFTER ? true : null);
    assert.deepEqual(r.doc.dividends, [{ date: "2026-12-02", yahoo: 0.25, source: "alpaca-corporate-actions", amount: 0.25, agreed: true }]);
    assert.ok(r.doc.chainlink.diffBps < 100, "Chainlink still checked (a sanity check: 20 bps with the issuer multiplier, 14 without)");
    // every number is in the evidence: Yahoo's response, Alpaca's bar and its corporate actions; never the key
    const sources = r.doc.evidence.map((e) => e.source.split("?")[0]);
    assert.deepEqual(sources, ["https://query1.finance.yahoo.com/v8/finance/chart/NVDA", "alpaca-sip", "alpaca-corporate-actions"]);
    const text = JSON.stringify(r.doc);
    assert.ok(!text.includes(KEY_ID) && !text.includes(KEY_SECRET));
  }
});

test("Chainlink is no second source: Yahoo alone with Chainlink 20 bps off (the old Base fallback) holds the day", async () => {
  delete process.env.ALPACA_ENV_FILE;   // no Alpaca, Nasdaq not published, Nasdaq's 30-minute grace over
  try {
    serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.ca(), R.nasdaqDiv(), R.chainlink()]);
    const r = await base(PROPOSED + 3600);
    assert.equal(r.ok, false, `proposed ${r.value}`);
    assert.match(r.reason, /ALPACA_ENV_FILE is not set.*waiting for Yahoo and Nasdaq to agree to the cent/);
    assert.equal(alpacaCalls().length, 0);
  } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
});

// ---------------------------------------------------------------- when Alpaca is asked, and what if it cannot answer
test("Alpaca is not asked before the bell + 15 min + margin: the day waits; it never falls back for that", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER), R.sip()]);
  const early = BELL + 15 * 60 + 60;   // inside the 120 s margin
  const m = await P.closeMove("NVDA", "2026-12-02", early, null, { official: true });
  assert.equal(m.ok, false);
  assert.match(m.reason, /waiting for Alpaca's SIP close: Alpaca serves the 2026-12-02 SIP close from 2026-12-02T21:17:00Z/);
  assert.equal(alpacaCalls().length, 0, "nothing is sent to Alpaca inside its 403 window");
  const a = await P.alpacaClose("NVDA", "2026-12-02", BELL + 15 * 60 + 120);
  assert.equal(a.ok, true); assert.equal(a.close, 151.72);
  const u = alpacaCalls()[0].url;
  // the whole day from midnight New York, ending 16 min before now: never inside the 403 window
  assert.match(u, /timeframe=1Day&start=2026-12-02T05:00:00Z&end=2026-12-02T21:01:00Z&adjustment=raw&feed=sip/);
  assert.doesNotMatch(u, /feed=iex|adjustment=all/);
});

test("a 403 (SIP newer than 15 min) is Alpaca unavailable: the rule before Alpaca — wait for Nasdaq, then Yahoo + Nasdaq", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(SIP_403, 403)]);
  const waiting = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
  assert.equal(waiting.ok, false); assert.ok(!waiting.alert);
  assert.match(waiting.reason, /Alpaca unavailable \(403 .*subscription does not permit querying recent SIP data.*Nasdaq had no close for the day yet.*waiting for Yahoo and Nasdaq/);
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER), R.sip(SIP_403, 403)]);
  const m = await P.closeMove("NVDA", "2026-12-02", PROPOSED + 4 * 3600, null, { official: true });
  assert.equal(m.ok, true, m.reason);
  assert.equal(m.detail.official.rule, "yahoo+nasdaq");
  assert.match(m.detail.official.alpaca.unavailable, /403/);
  assert.equal(m.detail.crossCheck.agreed, true);
  assert.deepEqual(m.moreEvidence, []);
});

// (this SPY response was recorded without an `end`, so it also carries the days after: the reader must take the
// session's own bar)
test("half day: 2026-11-27 rang at 13:00, so Alpaca's SIP close is asked from 13:17 New York on", async () => {
  serve([[/data\.alpaca\.markets\/v2\/stocks\/bars\?symbols=SPY&/, () => respond(FX("alpaca-sip-SPY-2026-11-27.json"))]]);
  const early = await P.alpacaClose("SPY", "2026-11-27", nyToUnix("2026-11-27", "13:16"));
  assert.equal(early.ok, false); assert.equal(early.early, true); assert.equal(alpacaCalls().length, 0);
  const a = await P.alpacaClose("SPY", "2026-11-27", nyToUnix("2026-11-27", "13:17"));
  assert.equal(a.ok, true, a.reason); assert.equal(a.close, 728.32);   // the day's bar, not a later one in the answer
  assert.match(alpacaCalls()[0].url, /start=2026-11-27T05:00:00Z/);
  // a full day at the same wall time is still inside its window
  assert.equal((await P.alpacaClose("SPY", "2026-11-30", nyToUnix("2026-11-30", "16:16"))).early, true);
});

test("no bar for the day in Alpaca's answer: unavailable, the rule before Alpaca", async () => {
  for (const body of ['{"bars":{},"next_page_token":null}', JSON.stringify({ bars: { NVDA: [{ ...JSON.parse(SIP_NVDA).bars.NVDA[0], t: "2026-12-01T05:00:00Z" }] } })]) {
    serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(body)]);
    const m = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
    assert.equal(m.ok, false); assert.match(m.reason, /Alpaca has no SIP daily bar of NVDA for 2026-12-02/);
    serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER), R.sip(body)]);
    const n = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
    assert.equal(n.ok, true, n.reason); assert.equal(n.detail.official.rule, "yahoo+nasdaq");
  }
});

test("Alpaca unreachable, or no key file: the rule before Alpaca, never a weaker one", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), [/data\.alpaca\.markets/, () => { throw new TypeError("fetch failed"); }]]);
  const m = await P.closeMove("NVDA", "2026-12-02", PROPOSED + 6 * 3600, null, { official: true });
  assert.equal(m.ok, false, "Yahoo alone is never a close, however long after the bell");
  assert.match(m.reason, /Alpaca unavailable \(fetch failed\)/);
  assert.equal(alpacaCalls().length, 3, "a network error is retried in-process");
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER), [/data\.alpaca\.markets/, () => { throw new TypeError("fetch failed"); }]]);
  const old = await P.closeMove("NVDA", "2026-12-02", PROPOSED + 4 * 3600, null, { official: true });
  assert.equal(old.ok, true, old.reason); assert.equal(old.detail.official.rule, "yahoo+nasdaq");
  for (const file of [undefined, path.join(tmp, "missing.env")]) {
    if (file) process.env.ALPACA_ENV_FILE = file; else delete process.env.ALPACA_ENV_FILE;
    try {
      serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER)]);
      const n = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
      assert.equal(n.ok, true, n.reason); assert.equal(n.detail.official.rule, "yahoo+nasdaq");
      assert.match(n.detail.official.alpaca.unavailable, /no Alpaca key/);
      assert.equal(alpacaCalls().length, 0);
    } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
  }
});

test("disagreement: Yahoo and Alpaca apart waits for Nasdaq, which decides; a third close apart holds for a human", async () => {
  const run = async (yahoo, sip, nasdaq) => { serve([R.yahoo(yahooWith(yahoo)), R.nasdaq(nasdaq), R.sip(sipWith(sip))]); return P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true }); };
  const wait = await run(151.72, 151.75, NASDAQ_BEFORE);
  assert.equal(wait.ok, false); assert.equal(wait.disagree, true); assert.ok(!wait.alert);
  assert.match(wait.reason, /Yahoo 151\.72 and Alpaca SIP 151\.75 are not on one cent .* waiting for Nasdaq's official close to decide/);
  const byNasdaq = await run(151.72, 151.75, NASDAQ_AFTER);   // Nasdaq: 151.72
  assert.equal(byNasdaq.ok, true, byNasdaq.reason);
  assert.equal(byNasdaq.detail.official.rule, "yahoo+nasdaq");
  assert.deepEqual(byNasdaq.detail.official.alpaca, { source: "alpaca-sip", feed: "sip", adjustment: "raw", close: 151.75, agreed: false });
  const yahooOff = await run(151.72, 151.75, nasdaqWith("151.75"));
  assert.equal(yahooOff.ok, false); assert.equal(yahooOff.alert, true); assert.equal(yahooOff.disagree, true);
  const third = await run(151.72, 151.72, nasdaqWith("151.80"));
  assert.equal(third.ok, false); assert.equal(third.alert, true);
  assert.match(third.reason, /Yahoo 151\.72 and Alpaca SIP 151\.72 agree, but Nasdaq's official close of NVDA 2026-12-02 is 151\.8: holding/);
  // a half-cent print (an official cross at a sub-penny price) is the same cent: Yahoo rounds it half-up
  const half = await run(151.72, 151.715, NASDAQ_BEFORE);
  assert.equal(half.ok, true, half.reason);
});

test("the Alpaca key goes into request headers only, never into a URL, an error or a reason", async () => {
  serve([R.sip(JSON.stringify({ message: `forbidden for ${KEY_ID}/${KEY_SECRET}` }), 403)]);
  const a = await P.alpacaClose("NVDA", "2026-12-02", PROPOSED);
  assert.equal(a.ok, false);
  assert.ok(!a.reason.includes(KEY_ID) && !a.reason.includes(KEY_SECRET), a.reason);
  assert.match(a.reason, /forbidden for <key>\/<key>/);
  const c = alpacaCalls()[0];
  assert.equal(c.headers["APCA-API-KEY-ID"], KEY_ID); assert.equal(c.headers["APCA-API-SECRET-KEY"], KEY_SECRET);
  assert.ok(!c.url.includes(KEY_ID) && !c.url.includes(KEY_SECRET));
});

// ---------------------------------------------------------------- the comparison behind "to the cent"
test("60 recorded sessions (2026-09-09…12-02): Yahoo and Alpaca SIP are on the same cent every day for SPY, NVDA, TSLA, META", () => {
  const h = JSON.parse(FX("closes-yahoo-alpaca-sip-60.json"));
  for (const s of ["SPY", "NVDA", "TSLA", "META"]) {
    assert.equal(h[s].length, 60, s);
    for (const [d, y, a] of h[s]) assert.equal(centsOf(y), centsOf(a), `${s} ${d}: ${y} vs ${a}`);
  }
  // META 2026-10-16: Nasdaq's closing cross printed 709.325 (SIP conditions 6/M); Yahoo rounds it to 709.33. A plain
  // |difference| <= 0.005 test refuses it (Yahoo's float is 709.3300170898438): the cent comparison does not.
  const [, y, a] = h.META.find(([d]) => d === "2026-10-16");
  assert.equal(a, 709.325); assert.ok(Math.abs(y - a) > 0.005); assert.equal(centsOf(y), 70933);
});

// ---------------------------------------------------------------- dividends
test("confirmDividends: Yahoo and Alpaca on one amount pass; Yahoo not caught up waits; another amount holds for a human", async () => {
  serve([R.ca(), R.nasdaqDiv()]);
  assert.deepEqual((await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }], { now: PROPOSED })).checks, [{ date: "2026-12-02", yahoo: 0.25, source: "alpaca-corporate-actions", amount: 0.25, agreed: true }]);
  const none = await P.confirmDividends("NVDA", [{ date: "2026-12-01", dividend: 0 }], { now: nyToUnix("2026-12-01", "16:30") });
  assert.equal(none.ok, true, none.reason); assert.equal(none.checks[0].source, "alpaca-corporate-actions+nasdaq-dividends");
  const lag = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0 }], { now: PROPOSED });
  assert.equal(lag.ok, false); assert.equal(lag.alert, false); assert.equal(lag.wait, "dividend");
  const yahooOnly = await P.confirmDividends("NVDA", [{ date: "2026-12-01", dividend: 0.25 }], { now: PROPOSED });
  assert.equal(yahooOnly.ok, false); assert.equal(yahooOnly.alert, true); assert.match(yahooOnly.reason, /Alpaca: none; Nasdaq: none/);
  const other = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.3 }], { now: PROPOSED });
  assert.equal(other.ok, false); assert.equal(other.alert, true); assert.match(other.reason, /Alpaca: \$0\.25; Nasdaq: \$0\.25/);
  // Yahoo rounds amounts to 3 decimals (SPY 2026-09-18: 1.889 vs Alpaca's 1.888834): still one amount
  serve([[/corporate-actions\?symbols=SPY&/, () => respond({ corporate_actions: { cash_dividends: [{ symbol: "SPY", ex_date: "2026-09-18", rate: 1.888834 }] }, next_page_token: null })]]);
  assert.equal((await P.confirmDividends("SPY", [{ date: "2026-09-18", dividend: 1.889 }], { now: PROPOSED })).ok, true);
});

test("confirmDividends without Alpaca: Nasdaq's dividend history confirms a listed amount; with neither, the day waits", async () => {
  serve([R.ca(SIP_403, 403), R.nasdaqDiv()]);
  const r = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }], { now: PROPOSED });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.checks[0].source, "nasdaq-dividends"); assert.match(r.checks[0].alpaca, /403/);
  assert.equal((await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0 }], { now: PROPOSED })).alert, false);
  serve([R.ca(SIP_403, 403), [/api\.nasdaq\.com/, () => respond("blocked", 403)]]);
  const none = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }], { now: PROPOSED });
  assert.equal(none.ok, false); assert.equal(none.alert, false); assert.match(none.reason, /no second source yet/);
});

test("a skipped day in between (Base gap move): the official rule on the close, a confirmed dividend for every session", async () => {
  // last settled 2026-11-27 (150.49); 11-30 and 12-01 skipped on-chain; 12-02 priced over the bars that exist
  const from = 15049000000n;
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.nasdaqDiv(), R.chainlink()]);
  const r = await baseValueFor(NVDA, "2026-12-02", from, "2026-11-27", PROPOSED, { knownCloses: { "2026-11-27": 150.49 } });
  assert.equal(r.ok, true, r.reason);
  const want = [[150.49, 152.55], [152.55, 156.67], [156.67, 151.72 + 0.25]].reduce((v, [p, c]) => (v * c4(c)) / c4(p), from);
  assert.equal(r.value, want);
  assert.deepEqual(r.doc.dividends.map((d) => [d.date, d.amount]), [["2026-11-30", 0], ["2026-12-01", 0], ["2026-12-02", 0.25]]);
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.nasdaqDiv(), R.chainlink()]);
  const held = await baseValueFor(NVDA, "2026-12-02", from, "2026-11-27", PROPOSED, { knownCloses: { "2026-11-27": 150.49 } });
  assert.equal(held.ok, false); assert.match(held.reason, /Yahoo's response has none yet/);
});

// ================================================================ fix review of 85bc5e8 (2026-12-03), items 1–6
// (item 7, the desk, is in server/solana-perp/sources.test.mjs). Each test failed on 85bc5e8.
const CA_EMPTY = '{"corporate_actions":{},"next_page_token":null}';
const caWith = (entries) => JSON.stringify({ corporate_actions: { cash_dividends: entries }, next_page_token: null });
const ENTRY = JSON.parse(CA_NVDA).corporate_actions.cash_dividends.find((d) => d.ex_date === "2026-12-02");

// 1. "No dividend today" never rests on one source
test("fix 1: Alpaca empty while Nasdaq lists the $0.25 (review P5): held, never 151.71937919", async () => {
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(CA_EMPTY), R.nasdaqDiv(), R.chainlink()]);
  const r = await base(PROPOSED);
  assert.equal(r.ok, false, `proposed ${r.value}`);
  assert.match(r.reason, /is listed \(Alpaca: no dividend on record; Nasdaq: \$0\.25\)/);
});

test("fix 1: an Alpaca entry for the day with rate null is 'unknown', not 0 (review P6): held, never 151.71937919", async () => {
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(caWith([{ ...ENTRY, rate: null }])), [/api\.nasdaq\.com\/api\/quote\/NVDA\/dividends/, () => respond("blocked", 403)], R.chainlink()]);
  const r = await base(PROPOSED);
  assert.equal(r.ok, false, `proposed ${r.value}`);
  assert.match(r.reason, /without a usable rate/);
  for (const rate of ["", 0, -0.25, "x"]) {
    serve([R.ca(caWith([{ ...ENTRY, rate }])), [/api\.nasdaq\.com/, () => respond("blocked", 403)]]);
    assert.equal((await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0 }], { now: PROPOSED })).ok, false, `rate ${JSON.stringify(rate)}`);
  }
});

test("fix 1: 'none' needs two sources — Alpaca alone waits for Nasdaq or for Yahoo's rebuild; TSLA (no dividend on record anywhere) passes", async () => {
  const d = [{ date: "2026-12-01", dividend: 0 }], bell1201 = nyToUnix("2026-12-01", "16:00");
  serve([R.ca(), [/api\.nasdaq\.com/, () => respond("blocked", 403)]]);
  const alone = await P.confirmDividends("NVDA", d, { now: bell1201 + 1800 });
  assert.equal(alone.ok, false, "Alpaca's 'none' alone"); assert.equal(alone.wait, "dividend");
  const later = await P.confirmDividends("NVDA", d, { now: bell1201 + P.YAHOO_REBUILD_SECS });
  assert.equal(later.ok, true, later.reason); assert.equal(later.checks[0].source, "alpaca-corporate-actions+yahoo");
  // Alpaca with no record while Nasdaq has the history: Nasdaq alone until Yahoo's rebuild
  serve([R.ca(CA_EMPTY), R.nasdaqDiv()]);
  assert.equal((await P.confirmDividends("NVDA", d, { now: bell1201 + 1800 })).ok, false);
  assert.equal((await P.confirmDividends("NVDA", d, { now: bell1201 + P.YAHOO_REBUILD_SECS })).checks[0].source, "nasdaq-dividends+yahoo");
  // TSLA: Alpaca has no record in 13 months and Nasdaq no dividend history: both say it pays none (recorded 2026-12-03)
  serve([[/corporate-actions\?symbols=TSLA&/, () => respond(FX("alpaca-div-TSLA-2026-12-02.json"))], [/api\.nasdaq\.com\/api\/quote\/TSLA\/dividends/, () => respond(FX("nasdaq-div-TSLA.json"))]]);
  const tsla = await P.confirmDividends("TSLA", [{ date: "2026-12-02", dividend: 0 }], { now: PROPOSED });
  assert.equal(tsla.ok, true, tsla.reason); assert.equal(tsla.checks[0].source, "alpaca-corporate-actions+nasdaq-dividends");
});

// 2. A dividend disagreement does not freeze a pool: Nasdaq arbitrates, and the admin can override
test("fix 2: Alpaca lists the dividend twice ($0.50, review P7): Nasdaq agrees with Yahoo's $0.25 — two of three, proposed", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(caWith([ENTRY, { ...ENTRY, id: "dup" }])), R.nasdaqDiv(), R.chainlink()]);
  const r = await base(PROPOSED);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, 15196942373n);
  assert.deepEqual(r.doc.dividends[0], { date: "2026-12-02", yahoo: 0.25, source: "nasdaq-dividends", amount: 0.25, agreed: true, alpaca: "$0.5" });
});

test("fix 2: a dispute only a human can settle names the override; the override (dividends.json) prices the day, with its reason in the evidence", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(caWith([{ ...ENTRY, ex_date: "2026-09-10" }])), [/api\.nasdaq\.com\/api\/quote\/NVDA\/dividends/, () => respond('{"data":{"dividends":{"rows":[]}}}')], R.chainlink()]);
  const d = await base(PROPOSED);
  assert.equal(d.ok, false); assert.equal(d.alert, true); assert.equal(d.dispute, true);
  assert.match(d.reason, /PERP_DIVIDEND=/);
  const reason = "NVDA declared $0.25 on 2026-11-17, ex 12-02 (nvidia.com); Alpaca and Nasdaq lag";
  for (const [yahoo, amount, want] of [[YAHOO_BEFORE, 0.25, 15196942373n], [YAHOO_AFTER, 0, 15171937919n]]) {
    serve([R.yahoo(yahoo), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(CA_EMPTY), R.chainlink()]);
    const r = await base(PROPOSED, { dividendOverrides: { "2026-12-02": { amount, reason } } });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.value, want);
    assert.deepEqual(r.doc.dividends, [{ date: "2026-12-02", yahoo: yahoo === YAHOO_AFTER ? 0.25 : 0, source: "human", amount, reason, agreed: true }]);
    assert.equal(r.doc.sessions[0].dividend, amount);
  }
});

test("fix 2: the override file and PERP_DIVIDEND: only an amount with a reason counts", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "data-")), pool = { ...NVDA, address: "0x834412789E5D585f4835670909f64Aaf6dacAC5F" };
  const f = path.join(poolDir(pool, dir), "dividends.json");
  fs.writeFileSync(f, JSON.stringify({ "2026-12-02": { amount: 0.25, reason: "declared, checked" }, "2026-12-03": { amount: -1, reason: "x" }, "2026-12-04": { amount: 0.1 }, bad: { amount: 1, reason: "y" } }));
  assert.deepEqual(dividendOverrides(pool, dir), { "2026-12-02": { amount: 0.25, reason: "declared, checked" } });
  assert.equal(dividendOverrideFromEnv({}), null);
  assert.deepEqual(dividendOverrideFromEnv({ PERP_DIVIDEND: "0.25", PERP_DIVIDEND_REASON: "declared 11-17, ex 12-02" }), { amount: 0.25, reason: "declared 11-17, ex 12-02" });
  assert.throws(() => dividendOverrideFromEnv({ PERP_DIVIDEND: "0.25" }), /PERP_DIVIDEND_REASON/);
  assert.throws(() => dividendOverrideFromEnv({ PERP_DIVIDEND: "-1", PERP_DIVIDEND_REASON: "something long" }), /not an amount/);
  assert.throws(() => dividendOverrideFromEnv({ PERP_DIVIDEND: "1e3", PERP_DIVIDEND_REASON: "something long" }), /not an amount/);
});

// 3. The verifier rejects a proposal the sources contradict, even one it matched before
test("fix 3: Nasdaq publishes another cent after a match — the verifier rejects (conflict), it does not just alert", async () => {
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(nasdaqWith("151.75")), R.sip(), R.ca(), R.chainlink()]);
  const r = await base(PROPOSED + 4 * 3600);
  assert.equal(r.ok, false); assert.equal(r.conflict, true);
  const args = { r, proposed: 15196942373n, matched: true, now: PROPOSED + 4 * 3600, windowEnd: PROPOSED + 6 * 3600, rejectUnverifiedSecs: 3600 };
  assert.equal(verifyAction({ ...args, canReject: true }).act, "reject");
  assert.equal(verifyAction({ ...args, canReject: false }).act, "wrong");
  // the rest of the table, as before: a late source after a match stays quiet; a never-matched one fails closed
  const late = { ok: false, alert: false, reason: "no NVDA daily close for 2026-12-02 yet" };
  assert.equal(verifyAction({ ...args, r: late, canReject: true }).act, "quiet");
  assert.equal(verifyAction({ ...args, r: late, matched: false, canReject: true }).act, "unverifiable");
  assert.equal(verifyAction({ ...args, r: late, matched: false, now: args.windowEnd - 600, canReject: true }).act, "reject");
  assert.equal(verifyAction({ ...args, r: { ok: true, value: 15196942373n }, canReject: true }).act, "verified");
  assert.equal(verifyAction({ ...args, r: { ok: true, value: 15171937919n }, canReject: true }).act, "reject");
});

test("fix 3: a dividend confirmed by Alpaca and Nasdaq that the proposal lacks — rejected even after a match, while Yahoo still lags", async () => {
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_AFTER), R.sip(), R.ca(), R.nasdaqDiv(), R.chainlink()]);
  const r = await base(PROPOSED + 3 * 3600);
  assert.equal(r.ok, false); assert.equal(r.conflict, true);
  assert.equal(verifyAction({ r, proposed: 15171937919n, matched: true, now: PROPOSED + 3 * 3600, windowEnd: PROPOSED + 6 * 3600, canReject: true, rejectUnverifiedSecs: 3600 }).act, "reject");
});

// 4. No local path in the published evidence; Alpaca named by its source
test("fix 4: the evidence carries no key file path and names Alpaca 'alpaca-sip' (no URL)", async () => {
  const secretDir = path.join(tmp, "secret-place-4711");
  process.env.ALPACA_ENV_FILE = path.join(secretDir, "alpaca-data.env");   // missing: Alpaca unavailable
  try {
    serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_AFTER), R.nasdaqDiv(), R.chainlink()]);
    const r = await base(PROPOSED + 4 * 3600);
    assert.equal(r.ok, true, r.reason);
    const text = JSON.stringify(r.doc);
    assert.ok(!text.includes("secret-place") && !text.includes(tmp), "no local path in the evidence");
    assert.match(r.doc.sessions[0].official.alpaca.unavailable, /no Alpaca key: the key file cannot be read \(ENOENT\)/);
    assert.equal(r.doc.sessions[0].official.alpaca.source, "alpaca-sip");
  } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.chainlink()]);
  const r = await base(PROPOSED);
  assert.deepEqual(r.doc.evidence.slice(1).map((e) => [e.source, e.request.split("?")[0]]), [["alpaca-sip", "/v2/stocks/bars"], ["alpaca-corporate-actions", "/v1/corporate-actions"]]);
  assert.ok(!JSON.stringify(r.doc).includes("data.alpaca.markets"));
});

// 5. Only a paper key
test("fix 5: a key id that is not a paper key (AK…, a live trading key) is refused before any request, and the jobs refuse to start", async () => {
  const live = path.join(tmp, "live.env");
  fs.writeFileSync(live, "ALPACA_KEY_ID=AKLIVEKEY0123456\nALPACA_SECRET_KEY=livesecretvalue\n", { mode: 0o600 });
  process.env.ALPACA_ENV_FILE = live;
  try {
    serve([R.sip()]);
    const a = await P.alpacaClose("NVDA", "2026-12-02", PROPOSED);
    assert.equal(a.ok, false); assert.match(a.reason, /not a paper key id/);
    assert.ok(!a.reason.includes("AKLIVE") && !a.reason.includes("livesecret") && !a.reason.includes(live));
    assert.equal(alpacaCalls().length, 0, "nothing is sent with it");
    assert.throws(() => P.assertPaperKey(), /refusing to start: no Alpaca key: the key file's ALPACA_KEY_ID is not a paper key id/);
  } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
  assert.doesNotThrow(() => P.assertPaperKey());
  process.env.ALPACA_ENV_FILE = path.join(tmp, "absent.env");
  try { assert.doesNotThrow(() => P.assertPaperKey(), "a missing file only means: wait for Nasdaq"); } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
});

// 6. Base's "held" alert waits for what the hold waits for
test("fix 6: held alerts come after the expected wait (Nasdaq ~4 h, a dividend ~6 h), a real stall still alerts", async () => {
  delete process.env.ALPACA_ENV_FILE;
  let r;
  try { serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.chainlink()]); r = await base(PROPOSED); } finally { process.env.ALPACA_ENV_FILE = KEYFILE; }
  assert.equal(r.wait, "nasdaq");
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.nasdaqDiv(), R.chainlink()]);
  const lag = await base(PROPOSED);
  assert.equal(lag.wait, "dividend");
  const next = nyToUnix("2026-12-03", "16:00"), at = (h, x) => holdAlerts({ label: "NVDA", chainTitle: "Perp base-sepolia NVDA", day: 10, date: "2026-12-02", reason: x.reason, alert: x.alert, wait: x.wait, dispute: x.dispute, cutoff: BELL, next, now: BELL + h * 3600 });
  assert.equal(at(3, r).length, 0, "3 h waiting for Nasdaq: expected");
  assert.equal(at(5.5, r).length, 1, "5.5 h: Nasdaq is late");
  assert.equal(at(6, lag).length, 0, "6 h waiting for Yahoo's dividend: expected");
  assert.equal(at(8.5, lag).length, 1);
  assert.equal(at(2.5, { reason: "no NVDA daily close for 2026-12-02 yet (yahoo)", alert: false, wait: null }).length, 1, "anything else after 2 h");
  assert.equal(at(0.6, { reason: "a disagreement", alert: true }).length, 1, "flagged for a human: at once");
  const [m] = at(9, { reason: "dispute", alert: true, dispute: true });
  assert.match(m.body, /PERP_DIVIDEND=<amount> PERP_DIVIDEND_REASON="<why>" \/root\/stocklana\/perp-admin-propose\.sh NVDA 10/);
  assert.match(m.body, /2026-12-03T21:00:00\.000Z/);
  assert.match(at(25, { reason: "x", alert: true })[0].title, /past the next cutoff/);
});
