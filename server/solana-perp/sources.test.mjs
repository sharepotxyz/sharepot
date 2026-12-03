// node --test server/solana-perp/sources.test.mjs — the vault desk's live price (sources.mjs yahooLive, confirmedLive),
// Yahoo's chart and Alpaca answered from here (no network): while a NYSE session is open, the last regular trade and
// its time; while the market is closed, the last session's final price — and a feed that stopped before that
// session's bell is refused.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nyToUnix } from "../prices.mjs";
import { yahooLive, confirmedLive } from "./sources.mjs";
import { deskValue } from "../solana-vault/strategy.mjs";

// 2026-12-01 (Tue) closed at 739.05; 2026-12-02 (Wed) is the session under test
const bars = [["2026-11-30", 732.92], ["2026-12-01", 739.05], ["2026-12-02", 738.82]];
const chart = (price, time, upTo = 3) => ({ chart: { result: [{ meta: { regularMarketPrice: price, regularMarketTime: time },
  timestamp: bars.slice(0, upTo).map(([d]) => nyToUnix(d, "09:30")), indicators: { quote: [{ close: bars.slice(0, upTo).map(([, c]) => c) }] } }] } });
const serve = (body) => { globalThis.fetch = async (url) => { assert.match(String(url), /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/SPY/); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; }; };

test("market open: Yahoo's last regular trade with its time (the caller checks its age); the last close from the same chart", async () => {
  const wall = nyToUnix("2026-12-02", "15:45");
  serve(chart(741.2, wall - 8));
  assert.deepEqual(await yahooLive("SPY", "2026-12-01", wall), { ok: true, price: 741.2, at: wall - 8, lastClose: 739.05, open: true });
  serve(chart(741.2, wall - 600));
  assert.equal((await yahooLive("SPY", "2026-12-01", wall)).at, wall - 600, "an old quote is passed on as old (deskValue refuses it)");
});

test("market closed: the last session's final price stands (now), unless the feed stopped before its bell", async () => {
  const wall = nyToUnix("2026-12-02", "21:30"), bell = nyToUnix("2026-12-02", "16:00");
  serve(chart(738.82, bell - 1));
  assert.deepEqual(await yahooLive("SPY", "2026-12-01", wall), { ok: true, price: 738.82, at: wall, lastClose: 739.05, open: false });
  serve(chart(737.5, nyToUnix("2026-12-02", "13:00")));
  const stale = await yahooLive("SPY", "2026-12-01", wall);
  assert.equal(stale.ok, false); assert.match(stale.reason, /not the 2026-12-02 session's close/);
  // before the next open (the morning after), the same final price
  serve(chart(738.82, bell - 1));
  assert.equal((await yahooLive("SPY", "2026-12-02", nyToUnix("2026-12-03", "08:00"))).ok, true);
});

test("no bar for the last close's session, or no price: no live price", async () => {
  const wall = nyToUnix("2026-12-02", "15:45");
  serve(chart(741.2, wall - 8, 1));
  assert.match((await yahooLive("SPY", "2026-12-01", wall)).reason, /no SPY close for 2026-12-01/);
  serve(chart(0, wall - 8));
  assert.equal((await yahooLive("SPY", "2026-12-01", wall)).ok, false);
});

// ---------------------------------------------------------------- the desk's live price needs a second feed (Alpaca)
// confirmedLive: Yahoo as above, confirmed by Alpaca — its latest IEX trade while the market is open (shape recorded
// 2026-12-03: server/fixtures/prices/alpaca-iex-latest-SPY.json), its SIP close of the last session while it is closed.
// Both at most 2 min old, within 0.2 %; otherwise no price, and the reason is what the vault plan shows.

const tmpKey = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sp-live-")), "alpaca.env");
fs.writeFileSync(tmpKey, "ALPACA_KEY_ID=PKTESTKEY0001\nALPACA_SECRET_KEY=TESTSECRET\n", { mode: 0o600 });
process.env.PRICES_RETRY_MS = "1";
const IEX = JSON.parse(fs.readFileSync(new URL("../fixtures/prices/alpaca-iex-latest-SPY.json", import.meta.url), "utf8"));
const SIP = fs.readFileSync(new URL("../fixtures/prices/alpaca-sip-SPY-2026-11-27.json", import.meta.url), "utf8");   // 12-02 SIP close: 738.86
const iexAt = (price, at) => JSON.stringify({ trades: { SPY: { ...IEX.trades.SPY, p: price, t: new Date(at * 1000).toISOString() } } });
let alpacaAsked = 0;
const serveBoth = (yahooBody, { iex = null, iexStatus = 200, sip = SIP } = {}) => {
  alpacaAsked = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/SPY/.test(u)) return new Response(JSON.stringify(yahooBody), { status: 200 });
    alpacaAsked++;
    if (/data\.alpaca\.markets\/v2\/stocks\/trades\/latest\?symbols=SPY&feed=iex/.test(u)) return new Response(iex ?? "{}", { status: iexStatus });
    if (/data\.alpaca\.markets\/v2\/stocks\/bars\?symbols=SPY&.*feed=sip/.test(u)) return new Response(sip, { status: 200 });
    throw new Error("unexpected fetch " + u);
  };
};
const withKey = async (fn) => { process.env.ALPACA_ENV_FILE = tmpKey; try { return await fn(); } finally { delete process.env.ALPACA_ENV_FILE; } };

test("desk, market open: Yahoo and Alpaca IEX within 0.2 % and both fresh — Yahoo's price, at the older quote's time", () => withKey(async () => {
  const wall = nyToUnix("2026-12-02", "15:45");
  serveBoth(chart(741.2, wall - 8), { iex: iexAt(741.9, wall - 5) });   // 0.094 % apart
  const r = await confirmedLive("SPY", "2026-12-01", wall);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.price, 741.2); assert.equal(r.at, wall - 8); assert.equal(r.open, true);
  assert.deepEqual(r.check, { source: "alpaca-iex", price: 741.9, at: wall - 5 });
  assert.equal(deskValue({ lastValue: 73905000000n, live: r, wallNow: wall }).value > 0n, true);
}));

test("desk, market open: apart, old, or no Alpaca at all — no price, and the plan says why", () => withKey(async () => {
  const wall = nyToUnix("2026-12-02", "15:45");
  const why = async (yahooBody, opts) => { serveBoth(yahooBody, opts); const r = await confirmedLive("SPY", "2026-12-01", wall); assert.equal(r.ok, false); return deskValue({ lastValue: 73905000000n, live: r, wallNow: wall }); };
  let d = await why(chart(741.2, wall - 8), { iex: iexAt(743.0, wall - 5) });
  assert.equal(d.value, null); assert.match(d.why, /no live price \(Yahoo 741\.2 and Alpaca IEX 743 are 0\.243 % apart \(at most 0\.200 %\)\)/);
  d = await why(chart(741.2, wall - 8), { iex: iexAt(741.2, wall - 300) });
  assert.match(d.why, /Alpaca's last IEX SPY trade is 300 s old \(at most 120 s\)/);
  d = await why(chart(741.2, wall - 200), { iex: iexAt(741.2, wall - 1) });
  assert.match(d.why, /Yahoo's last SPY trade is 200 s old/); assert.equal(alpacaAsked, 0, "Alpaca is not asked for a stale Yahoo price");
  d = await why(chart(741.2, wall - 8), { iex: '{"message":"forbidden."}', iexStatus: 403 });
  assert.match(d.why, /no second live price: Alpaca unavailable \(403/);
  delete process.env.ALPACA_ENV_FILE;
  d = await why(chart(741.2, wall - 8), {});
  assert.match(d.why, /no second live price: Alpaca unavailable \(no Alpaca key: ALPACA_ENV_FILE is not set\)/);
}));

test("desk, market closed: Yahoo's final price confirmed by Alpaca's SIP close of that session, from 15 min after the bell", () => withKey(async () => {
  const after = nyToUnix("2026-12-02", "16:30");
  serveBoth(chart(738.86, nyToUnix("2026-12-02", "16:00") - 1));
  const r = await confirmedLive("SPY", "2026-12-01", after);
  assert.equal(r.ok, true, r.reason); assert.equal(r.open, false); assert.equal(r.at, after);
  assert.deepEqual(r.check, { source: "alpaca-sip-close", date: "2026-12-02", price: 738.86 });
  const soon = nyToUnix("2026-12-02", "16:10");
  serveBoth(chart(738.86, nyToUnix("2026-12-02", "16:00") - 1));
  const early = await confirmedLive("SPY", "2026-12-01", soon);
  assert.equal(early.ok, false); assert.match(early.reason, /no trade until it confirms Yahoo's 738\.86/); assert.equal(alpacaAsked, 0);
  serveBoth(chart(745.0, nyToUnix("2026-12-02", "16:00") - 1));
  const apart = await confirmedLive("SPY", "2026-12-01", after);
  assert.equal(apart.ok, false); assert.match(apart.reason, /Alpaca's SIP close 738\.86 of 2026-12-02 are 0\.824 % apart/);
}));
