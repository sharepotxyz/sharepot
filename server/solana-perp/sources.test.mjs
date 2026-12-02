// node --test server/solana-perp/sources.test.mjs — the vault desk's live price (sources.mjs yahooLive), Yahoo's chart
// answered from here (no network): while a NYSE session is open, the last regular trade and its time; while the market
// is closed, the last session's final price — and a feed that stopped before that session's bell is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { nyToUnix } from "../prices.mjs";
import { yahooLive } from "./sources.mjs";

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
