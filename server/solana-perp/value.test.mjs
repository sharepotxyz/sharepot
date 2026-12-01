// node --test server/solana-perp/value.test.mjs — the Solana perp job's pure parts: the multiplier rule, the token
// value arithmetic, the operator's cap, the two-source rule, the session check. No network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-test-"));
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc: "http://127.0.0.1:1", programId: "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", pools: [] } }));
process.env.SOLANA_PERPS_FILE = path.join(tmp, "perps.json");
process.env.SOLANA_PERP_NET = "localnet";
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
  closeOf: async () => ({ ok: true, detail: { close: 732.92, crossCheck: { source: "nasdaq", agreed: true, close: 732.92 } }, evidence: { source: "y", response: "{}" } }),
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

test("valueFor holds without a second source, and passes the primary's own hold through", async () => {
  const alone = await valueFor(pool, "2026-11-30", 1796072400, 1796080000, src({ closeOf: async () => ({ ok: true, detail: { close: 732.92, crossCheck: { source: "nasdaq", agreed: null, note: "no second-source close within the grace period" } }, evidence: {} }) }));
  assert.equal(alone.ok, false); assert.equal(alone.alert, true); assert.match(alone.reason, /only one source/);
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
