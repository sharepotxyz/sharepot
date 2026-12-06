// node --test server/evidence-route.test.mjs — which pool's evidence file /api/evidence/… names (server/evidence-route.mjs):
// a retired pool is reachable by its address (its days are numbered from 1 like the live pool's, so the symbol alone
// named the wrong file: judge review 2026-12-06), the symbol and the bare day still reach the live pool.
import test from "node:test";
import assert from "node:assert/strict";
import { evidenceTarget } from "./evidence-route.mjs";

const live = { name: "NVDA live" }, old = { name: "NVDA retired" }, tsla = { name: "TSLA live" };
const LIVE_A = "0xa5f0cf6adce0d99ae716c108f5df2bfeb85f4e45", OLD_A = "0x834412789E5D585f4835670909f64Aaf6dacAC5F";
const hex = (s) => /^0x[0-9a-fA-F]{40}$/.test(s);
const evm = { bySymbol: new Map([["NVDA", live], ["TSLA", tsla]]), byAddress: new Map([[LIVE_A, live], [OLD_A.toLowerCase(), old]]), first: live, isAddress: hex };

test("by address: any pool, a retired one too, whatever the case of the hex", () => {
  assert.deepEqual(evidenceTarget(`/api/evidence/${OLD_A}/3`, evm), { site: old, day: 3 });
  assert.deepEqual(evidenceTarget(`/api/evidence/${OLD_A.toLowerCase()}/3`, evm), { site: old, day: 3 });
  assert.deepEqual(evidenceTarget(`/api/evidence/${LIVE_A.toUpperCase().replace("0X", "0x")}/1`, evm), { site: live, day: 1 });
});

test("by symbol: the live pool of that stock (any case); the bare day: the first live pool", () => {
  assert.deepEqual(evidenceTarget("/api/evidence/NVDA/3", evm), { site: live, day: 3 });
  assert.deepEqual(evidenceTarget("/api/evidence/tsla/12", evm), { site: tsla, day: 12 });
  assert.deepEqual(evidenceTarget("/api/evidence/7", evm), { site: live, day: 7 });
});

test("a name that is not one of ours: no site (the route answers 404), never another pool", () => {
  assert.deepEqual(evidenceTarget("/api/evidence/0x0000000000000000000000000000000000000001/3", evm), { site: null, day: 3 });
  assert.deepEqual(evidenceTarget("/api/evidence/AAPL/3", evm), { site: null, day: 3 });
  assert.deepEqual(evidenceTarget("/api/evidence/0x8344/3", evm), { site: null, day: 3 }, "a short hex is neither an address nor a symbol");
  assert.deepEqual(evidenceTarget("/api/evidence/..%2F..%2Fsecrets/3", evm), { site: null, day: 3 });
});

test("not this route: other paths, a day that is not a number, extra segments", () => {
  for (const p of ["/api/days", "/api/evidence", "/api/evidence/", "/api/evidence/NVDA", "/api/evidence/NVDA/x", "/api/evidence/NVDA/3/4", `/api/evidence/${OLD_A}/1234567`, "/api/evidence//3"])
    assert.equal(evidenceTarget(p, evm), null, p);
});

test("Solana: base58 addresses, the same three forms", () => {
  const spy = { name: "SPY" }, A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const sol = { bySymbol: new Map([["SPY", spy]]), byAddress: new Map([[A.toLowerCase(), spy]]), first: spy, isAddress: (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) };
  assert.deepEqual(evidenceTarget(`/api/evidence/${A}/2`, sol), { site: spy, day: 2 });
  assert.deepEqual(evidenceTarget("/api/evidence/SPY/2", sol), { site: spy, day: 2 });
  assert.deepEqual(evidenceTarget("/api/evidence/2", sol), { site: spy, day: 2 });
  assert.deepEqual(evidenceTarget("/api/evidence/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFio/2", sol), { site: null, day: 2 });
});
