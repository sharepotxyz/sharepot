// The Base vault desk's live price (server/evm/VAULT-INTERFACE.md: "desk at the live price, Yahoo + Alpaca IEX within
// 0.2 %"). The rule is the Solana desk's, and so is the code: server/solana-perp/sources.mjs confirmedLive — while a
// NYSE session is open Yahoo's last regular trade and Alpaca's latest IEX trade, each at most `maxAgeSecs` old and
// within 0.2 % of each other; while it is closed Yahoo's final price of the last session and Alpaca's SIP close of that
// session (15 min after the bell), within 0.2 %; otherwise no price, and the reason. It is imported when first needed
// (it brings the Solana network module, which only reads server/solana-perps.json; nothing is sent there), so a Base
// keeper whose Solana copy could not load says so as "no live price" instead of not starting. The keeper reads
// Alpaca's paper data key from ALPACA_ENV_FILE (deploy/alpaca.md).
// On a local test chain with a fake calendar (EVM_PERP_FAKE_FILE, server/evm/perp.mjs fakeCalendar) the price comes
// from the fake closes: during session i the last close (session i − 1) in the first half of the session and session
// i's own close in the second half (where the vaults' gap is); fresh (`at` = the wall clock) unless the file pins
// `liveAt`. Returns what sources.mjs returns: { ok, price, at, lastClose, open } or { ok: false, reason }.
import { CAL } from "../evm/perp.mjs";

let real = null;
async function realLive(symbol, lastDate, wall, maxAgeSecs) {
  if (!real) real = import("../solana-perp/sources.mjs").then((m) => m.confirmedLive);
  let fn;
  try { fn = await real; } catch (e) { real = null; return { ok: false, reason: `the live price module did not load (${String(e?.message ?? e).slice(0, 100)})` }; }
  return fn(symbol, lastDate, wall, { maxAgeSecs });
}

function fakeLive(symbol, lastDate, chainNow) {
  const f = CAL.read(), last = CAL.closeOf(symbol, lastDate);
  if (!last) return { ok: false, reason: `no fake close for ${symbol} ${lastDate}` };
  const i = Math.floor((chainNow - f.start) / f.daySecs) + 1, second = chainNow - (f.start + (i - 1) * f.daySecs) >= f.daySecs / 2;
  const price = CAL.closeOf(symbol, CAL.dateOf(f.start + (second ? i : i - 1) * f.daySecs));
  if (!price) return { ok: false, reason: `no fake price for ${symbol} at ${chainNow}` };
  return { ok: true, price, at: f.liveAt ?? Math.floor(Date.now() / 1000), lastClose: last, open: true };
}

/** The live price of `symbol` against its close on `lastDate` (the pool's last settled session). `chainNow` places the
 *  fake calendar's quote; the real one is wall-clock time. Never throws. */
export async function liveOf(symbol, lastDate, chainNow, maxAgeSecs = 120) {
  try {
    if (CAL.kind === "fake") return fakeLive(symbol, lastDate, chainNow);
    return await realLive(symbol, lastDate, Math.floor(Date.now() / 1000), maxAgeSecs);
  } catch (e) { return { ok: false, reason: String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160) }; }
}
