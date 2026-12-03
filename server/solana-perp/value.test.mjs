// node --test server/solana-perp/value.test.mjs — the Solana perp job's pure parts: the multiplier rule, the token
// value arithmetic, the operator's cap, the official close rule, the session check. No network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-test-"));
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc: "http://127.0.0.1:1", programId: "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", pools: [] } }));
process.env.SOLANA_PERPS_FILE = path.join(tmp, "perps.json");
process.env.SOLANA_PERP_NET = "localnet";
process.env.PRICES_RETRY_MS = "1";
delete process.env.ALPACA_ENV_FILE;   // no Alpaca unless a test gives it one: the rule before Alpaca (Yahoo + Nasdaq)
const { scaleDecimal, multiplierFromConfig } = await import("./sources.mjs");
const { valueOf, overCap, valueFor, evidenceBytes } = await import("./value.mjs");
const { realSession } = await import("./perp.mjs");

test("scaleDecimal: exact, truncated, refuses anything but a plain positive decimal", () => {
  assert.equal(scaleDecimal("1"), 10n ** 18n);
  assert.equal(scaleDecimal("1.007474126658766"), 1_007_474_126_658_766_000n);
  assert.equal(scaleDecimal("0.5", 2), 50n);
  assert.equal(scaleDecimal("1.23456", 2), 123n);   // truncated, never rounded up
  for (const bad of ["-1", "1e3", "abc", "", "1.2.3", " ", "1,5"]) assert.throws(() => scaleDecimal(bad), /plain positive decimal/, bad);
});

test("multiplier in effect at a close: newMultiplier from its timestamp on, the old one before", () => {
  const c = { multiplier: "1.0057321559499792", newMultiplier: "1.007474126658766", newMultiplierEffectiveTimestamp: 1793454300 };
  assert.equal(multiplierFromConfig(c, 1793454300).multiplier, "1.007474126658766");
  assert.equal(multiplierFromConfig(c, 1793454300 + 86400).multiplier, "1.007474126658766");
  assert.equal(multiplierFromConfig(c, 1793454299).multiplier, "1.0057321559499792");
  assert.equal(multiplierFromConfig(null, 1).multiplier, "1");
});

test("value = floor(close x 1e8 x multiplier)", () => {
  assert.equal(valueOf(100, "1"), 10_000_000_000n);
  assert.equal(valueOf(105, "1"), 10_500_000_000n);
  // SPY's 2026-11-30 close with SPYx's multiplier of that day: 732.92 x 1.007474126658766 = 738.397933…
  assert.equal(valueOf(732.92, "1.007474126658766"), 73_839_793_691n);
  assert.equal(valueOf(732.9249, "1"), 73_292_490_000n);   // 4 decimals of the close are kept
  assert.throws(() => valueOf(0, "1"), /bad close/);
  assert.throws(() => valueOf(100, "0"), /bad multiplier/);
});

test("overCap: only a move strictly past the cap needs the admin; nothing before the first settlement", () => {
  const V = 10_000_000_000n;
  assert.equal(overCap(0n, V, 5000), null);
  assert.equal(overCap(V, V * 3n / 2n, 5000), null);          // +50 % exactly: the operator may
  assert.equal(overCap(V, V * 3n / 2n + 1n, 5000), 5000);      // just past it: the admin
  assert.equal(overCap(V, V / 2n, 5000), null);                // −50 % exactly
  assert.equal(overCap(V, V / 2n - 1n, 5000), -5000);
});

const pool = { symbol: "SPY", tokenSymbol: "SPYx", mainnetMint: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W" };
const src = (over = {}) => ({
  closeOf: async () => ({ ok: true, detail: { close: 732.92, crossCheck: { source: "nasdaq", agreed: true, close: 732.92 }, official: { rule: "yahoo+nasdaq", agreed: true, close: 732.92 } }, evidence: { source: "y", response: "{}" } }),
  multiplierAt: async (_p, ts) => ({ ...multiplierFromConfig({ multiplier: "1.0057321559499792", newMultiplier: "1.007474126658766", newMultiplierEffectiveTimestamp: 1793454300 }, ts), config: {}, evidence: { source: "m", response: "{}" } }),
  ...over,
});

test("valueFor: close x the multiplier at that close, with the evidence", async () => {
  const r = await valueFor(pool, "2026-11-30", 1796072400, 1796080000, src());
  assert.equal(r.ok, true);
  assert.equal(r.value, 73_839_793_691n);
  assert.equal(r.doc.multiplier, "1.007474126658766");
  assert.equal(r.doc.value, "73839793691");
  const before = await valueFor(pool, "2026-10-29", 1793390400, 1793400000, src());
  assert.equal(before.doc.multiplier, "1.0057321559499792");
  const a = evidenceBytes(r.doc), b = evidenceBytes(JSON.parse(a.text));
  assert.equal(a.hash.length, 32);
  assert.deepEqual(a.hash, b.hash);   // the file's bytes re-hash to the same 32 bytes
});

test("valueFor holds a close that is not official (one source), and passes the primary's own hold through", async () => {
  const alone = await valueFor(pool, "2026-11-30", 1796072400, 1796080000, src({ closeOf: async () => ({ ok: true, detail: { close: 732.92, crossCheck: { source: "nasdaq", agreed: null, note: "no second-source close within the grace period" } }, evidence: {} }) }));
  assert.equal(alone.ok, false); assert.equal(alone.alert, true); assert.match(alone.reason, /not confirmed as official/);
  const notYet = await valueFor(pool, "2026-11-30", 1796072400, 1796080000, src({ closeOf: async () => ({ ok: false, reason: "no SPY daily close for 2026-11-30 yet" }) }));
  assert.equal(notYet.ok, false); assert.equal(notYet.alert, false); assert.match(notYet.reason, /no SPY daily close/);
  const multFail = await valueFor(pool, "2026-11-30", 1796072400, 1796080000, src({ multiplierAt: async () => { throw new Error("429 https://api.mainnet-beta.solana.com busy"); } }));
  assert.equal(multFail.ok, false); assert.equal(multFail.alert, false); assert.doesNotMatch(multFail.reason, /https?:\/\//);
});

test("realSession: only the session's own closing bell, after the last settled one", async () => {
  const s = { sessionOn: async (d) => (d === "2026-11-30" ? { date: d, close: 1796072400 } : null) };
  assert.equal(await realSession(s, "2026-11-30", 1796072400, "2026-11-28"), null);
  assert.match(await realSession(s, "2026-11-29", 1796000000, null), /not an NYSE session/);
  assert.match(await realSession(s, "2026-11-30", 1796072400 + 60, null), /is not the 2026-11-30 close/);
  assert.match(await realSession(s, "2026-11-30", 1796072400, "2026-11-30"), /not after the last settled/);
});

// ---------------------------------------------------------------- an unscheduled closure (audit 2026-12-01, R6)
// D is in the NYSE table but the market never opened (a national day of mourning). Yahoo and Nasdaq both go straight
// from D−1 to D+1. Once D is skipped on-chain, D+1 must be priceable; until then, or if either source has D, it holds.
const { realSources } = await import("./sources.mjs");
const { nyToUnix } = await import("../prices.mjs");
const D0 = "2026-12-08", D = "2026-12-09", D1 = "2026-12-10";
const cD1 = nyToUnix(D1, "16:00"), later = cD1 + 7 * 3600;
const closeOn = (d) => 700 + Number(d.slice(8, 10)) / 100;   // a distinct close per date
const sourcesWith = ({ yahoo = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", D0, D1], nasdaq = yahoo, nasdaqClose = {}, nasdaqStatus = 200 } = {}) => async (url, opt) => {
  const u = String(url);
  if (u.includes("finance.yahoo.com")) {
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketTime: cD1 + 60 }, timestamp: yahoo.map((d) => nyToUnix(d, "09:30")), indicators: { quote: [{ close: yahoo.map(closeOn) }] }, events: {} }] } }), { status: 200 });
  }
  if (u.includes("api.nasdaq.com")) {
    if (nasdaqStatus !== 200) return new Response("blocked", { status: nasdaqStatus });
    const rows = [...nasdaq].reverse().map((d) => ({ date: `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`, close: `$${(nasdaqClose[d] ?? closeOn(d)).toFixed(2)}` }));
    return new Response(JSON.stringify({ data: { tradesTable: { rows } } }), { status: 200 });
  }
  if (opt?.method === "POST") return new Response(JSON.stringify({ result: { value: { data: { parsed: { info: { extensions: [{ extension: "scaledUiAmountConfig", state: { multiplier: "1", newMultiplier: "1", newMultiplierEffectiveTimestamp: 0 } }] } } } } } }), { status: 200 });
  throw new Error("unexpected fetch " + u);
};
const priceD1 = async (stub, opts) => { const keep = globalThis.fetch; globalThis.fetch = stub; try { return await valueFor(pool, D1, cD1, later, realSources, opts); } finally { globalThis.fetch = keep; } };

test("closure: with the closed day skipped on-chain and absent from both sources, the next session is priced", async () => {
  const r = await priceD1(sourcesWith(), { closedSessions: [D] });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.value, valueOf(closeOn(D1), "1"));
  assert.deepEqual(r.doc.sessions[0].closedSessions, [D]);
  assert.equal(r.doc.sessions[0].prevDate, D0);
  assert.equal(r.doc.sessions[0].crossCheck.agreed, true);
});

test("closure: holds unless the day is skipped on-chain AND both sources lack it; two-source agreement still applies", async () => {
  const held = (r, re, alert) => { assert.equal(r.ok, false); assert.match(r.reason, re); if (alert !== undefined) assert.equal(!!r.alert, alert); };
  held(await priceD1(sourcesWith()), /a session is missing/, true);                                       // not skipped
  held(await priceD1(sourcesWith(), { closedSessions: ["2026-12-07"] }), /a session is missing/, true);   // another day skipped
  held(await priceD1(sourcesWith({ nasdaq: ["2026-12-03", "2026-12-04", "2026-12-07", D0, D, D1] }), { closedSessions: [D] }), /Nasdaq has a close for it/, true);
  held(await priceD1(sourcesWith({ nasdaq: ["2026-12-03", "2026-12-04", "2026-12-07", D0] }), { closedSessions: [D] }), /waiting for Nasdaq/);
  held(await priceD1(sourcesWith({ nasdaq: [D1] }), { closedSessions: [D] }), /does not reach back/, true);
  held(await priceD1(sourcesWith({ nasdaqStatus: 403 }), { closedSessions: [D] }), /unreachable/);
  held(await priceD1(sourcesWith({ nasdaqClose: { [D1]: closeOn(D1) + 0.5 } }), { closedSessions: [D] }), /not on one cent/, true);
});

// ---------------------------------------------------------------- the official close with Alpaca (server/fixtures/prices)
// NVDA 2026-12-02 (recorded responses; see server/official-close.test.mjs): Yahoo's 151.72 and Alpaca's SIP 151.72 on
// one cent 30 min after the bell, Nasdaq not published yet. A Solana value is close x multiplier: no dividend enters it,
// so the Base incident (a dividend Yahoo had not posted yet) cannot happen here, and the day is priced at once.
test("official close via Alpaca: priced 30 min after the bell without waiting for Nasdaq; with no Alpaca key it waits", async () => {
  const FX = (n) => fs.readFileSync(new URL(`../fixtures/prices/${n}`, import.meta.url), "utf8");
  const yahoo = (() => { const j = JSON.parse(FX("yahoo-NVDA-2026-12-02.json")); delete j.chart.result[0].events; return JSON.stringify(j); })();
  const nasdaq = (() => { const j = JSON.parse(FX("nasdaq-hist-NVDA-2026-12-02.json")); j.data.tradesTable.rows = j.data.tradesTable.rows.filter((r) => r.date !== "12/02/2026"); return JSON.stringify(j); })();
  const keyFile = path.join(tmp, "alpaca.env"); fs.writeFileSync(keyFile, "ALPACA_KEY_ID=PKTESTKEY0001\nALPACA_SECRET_KEY=TESTSECRET\n", { mode: 0o600 });
  const stub = async (url, opt) => {
    const u = String(url), ok = (b) => new Response(b, { status: 200 });
    if (u.includes("query1.finance.yahoo.com/v8/finance/chart/NVDA")) return ok(yahoo);
    if (u.includes("api.nasdaq.com/api/quote/NVDA/historical")) return ok(nasdaq);
    if (u.includes("data.alpaca.markets/v2/stocks/bars?symbols=NVDA&")) return ok(FX("alpaca-sip-NVDA-2026-12-02.json"));
    if (opt?.method === "POST") return ok(JSON.stringify({ result: { value: { data: { parsed: { info: { extensions: [{ extension: "scaledUiAmountConfig", state: { multiplier: "1", newMultiplier: "1.000537939576369481", newMultiplierEffectiveTimestamp: 1790000000 } }] } } } } } }));
    throw new Error("unexpected fetch " + u);
  };
  const nv = { symbol: "NVDA", tokenSymbol: "NVDAx", mainnetMint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh" };
  const bell = nyToUnix("2026-12-02", "16:00"), keep = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    process.env.ALPACA_ENV_FILE = keyFile;
    const r = await valueFor(nv, "2026-12-02", bell, bell + 1800, realSources);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.doc.close, 151.72);
    assert.equal(r.value, valueOf(151.72, "1.000537939576369481"));
    assert.equal(r.doc.sessions[0].official.rule, "yahoo+alpaca-sip");
    assert.equal(r.doc.evidence[1].source, "alpaca-sip");   // named by its source, no URL (fix review item 4)
    delete process.env.ALPACA_ENV_FILE;
    const w = await valueFor(nv, "2026-12-02", bell, bell + 1800, realSources);
    assert.equal(w.ok, false); assert.equal(w.alert, false); assert.match(w.reason, /ALPACA_ENV_FILE is not set.*waiting for Yahoo and Nasdaq/);
  } finally { globalThis.fetch = keep; delete process.env.ALPACA_ENV_FILE; }
});
