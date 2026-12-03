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
const KEYFILE = path.join(tmp, "alpaca-data.env"), KEY_ID = "TESTKEYID0123", KEY_SECRET = "TESTSECRETvalue4567";
fs.writeFileSync(KEYFILE, `ALPACA_KEY_ID=${KEY_ID}\nALPACA_SECRET_KEY=${KEY_SECRET}\n`, { mode: 0o600 });
Object.assign(process.env, { ALPACA_ENV_FILE: KEYFILE, PRICES_RETRY_MS: "1", EVM_CHAIN: "base-sepolia",
  // the Base crontab's 30-minute wait for Nasdaq, under which the incident happened
  SECOND_SOURCE_GRACE_SECS: "1800" });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const P = await import("./prices.mjs");
const { valueFor: baseValueFor } = await import("./evm/perp.mjs");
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
  assert.match(r.reason, /\$0\.25 NVDA dividend going ex on 2026-12-02; Yahoo's response has none yet/);
  // the close itself was right at 21:30Z: Yahoo and Alpaca SIP on one cent, 30 min after the bell, no Nasdaq needed
  const m = await P.closeMove("NVDA", "2026-12-02", PROPOSED, null, { official: true });
  assert.equal(m.ok, true, m.reason);
  assert.equal(m.detail.close, 151.72);
  assert.deepEqual(m.detail.official, { rule: "yahoo+alpaca-sip", agreed: true, close: 151.72, alpaca: { feed: "sip", adjustment: "raw", close: 151.72, agreed: true }, nasdaq: null });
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
    assert.deepEqual(sources, ["https://query1.finance.yahoo.com/v8/finance/chart/NVDA", "https://data.alpaca.markets/v2/stocks/bars", "https://data.alpaca.markets/v1/corporate-actions"]);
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
  assert.deepEqual(byNasdaq.detail.official.alpaca, { feed: "sip", adjustment: "raw", close: 151.75, agreed: false });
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
test("confirmDividends: same amount passes; Yahoo not caught up waits; Yahoo alone or another amount holds for a human", async () => {
  serve([R.ca()]);
  assert.deepEqual((await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }])).checks, [{ date: "2026-12-02", yahoo: 0.25, source: "alpaca-corporate-actions", amount: 0.25, agreed: true }]);
  assert.equal((await P.confirmDividends("NVDA", [{ date: "2026-12-01", dividend: 0 }])).ok, true);   // no dividend that day: both say none
  const lag = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0 }]);
  assert.equal(lag.ok, false); assert.equal(lag.alert, false);
  const yahooOnly = await P.confirmDividends("NVDA", [{ date: "2026-12-01", dividend: 0.25 }]);
  assert.equal(yahooOnly.ok, false); assert.equal(yahooOnly.alert, true); assert.match(yahooOnly.reason, /list none/);
  const other = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.3 }]);
  assert.equal(other.ok, false); assert.equal(other.alert, true); assert.match(other.reason, /say \$0\.25/);
  // Yahoo rounds amounts to 3 decimals (SPY 2026-09-18: 1.889 vs Alpaca's 1.888834): still one amount
  serve([[/corporate-actions\?symbols=SPY&/, () => respond({ corporate_actions: { cash_dividends: [{ symbol: "SPY", ex_date: "2026-09-18", rate: 1.888834 }] }, next_page_token: null })]]);
  assert.equal((await P.confirmDividends("SPY", [{ date: "2026-09-18", dividend: 1.889 }])).ok, true);
});

test("confirmDividends without Alpaca: Nasdaq's dividend history confirms; with neither, the day waits", async () => {
  serve([R.ca(SIP_403, 403), R.nasdaqDiv()]);
  const r = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }]);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.checks[0].source, "nasdaq-dividends"); assert.match(r.checks[0].alpaca, /403/);
  assert.equal((await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0 }])).alert, false);
  serve([R.ca(SIP_403, 403), [/api\.nasdaq\.com/, () => respond("blocked", 403)]]);
  const none = await P.confirmDividends("NVDA", [{ date: "2026-12-02", dividend: 0.25 }]);
  assert.equal(none.ok, false); assert.equal(none.alert, false); assert.match(none.reason, /cannot be confirmed/);
});

test("a skipped day in between (Base gap move): the official rule on the close, a confirmed dividend for every session", async () => {
  // last settled 2026-11-27 (150.49); 11-30 and 12-01 skipped on-chain; 12-02 priced over the bars that exist
  const from = 15049000000n;
  serve([R.yahoo(YAHOO_AFTER), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.chainlink()]);
  const r = await baseValueFor(NVDA, "2026-12-02", from, "2026-11-27", PROPOSED, { knownCloses: { "2026-11-27": 150.49 } });
  assert.equal(r.ok, true, r.reason);
  const c4 = (x) => BigInt(Math.round(x * 10_000));
  const want = [[150.49, 152.55], [152.55, 156.67], [156.67, 151.72 + 0.25]].reduce((v, [p, c]) => (v * c4(c)) / c4(p), from);
  assert.equal(r.value, want);
  assert.deepEqual(r.doc.dividends.map((d) => [d.date, d.amount]), [["2026-11-30", 0], ["2026-12-01", 0], ["2026-12-02", 0.25]]);
  serve([R.yahoo(YAHOO_BEFORE), R.nasdaq(NASDAQ_BEFORE), R.sip(), R.ca(), R.chainlink()]);
  const held = await baseValueFor(NVDA, "2026-12-02", from, "2026-11-27", PROPOSED, { knownCloses: { "2026-11-27": 150.49 } });
  assert.equal(held.ok, false); assert.match(held.reason, /Yahoo's response has none yet/);
});
