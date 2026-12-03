// node --test server/vault-index.test.mjs — the bounded vault-event index's member rows (vault-index.mjs), as both sites
// use it: a flood of fresh addresses must never wipe the members who were there before (audit 2026-12-03 whitebox-app #4).
import test from "node:test";
import assert from "node:assert/strict";
import { memberRowsToDrop } from "./vault-index.mjs";

const row = (u, i) => ({ ev: "Deposited", tx: `0x${i}`, a: { user: u } });
const userOf = (r) => r.a?.user ?? null;

test("more distinct addresses than the total: the victim who came first keeps its rows; the newest flooders are evicted (the old rule kept 0 rows each)", () => {
  const rows = [row("victim", 0), row("victim", 1), row("victim", 2)];
  for (let i = 0; i < 50_001; i++) rows.push(row(`flood${i}`, 3 + i));
  const drop = memberRowsToDrop(rows, userOf, { perAddress: 200, total: 50_000, floor: 20 });
  assert.equal([0, 1, 2].filter((i) => drop.has(i)).length, 0, "the victim lost rows");
  assert.equal(rows.length - drop.size, 50_000);
  assert.ok(drop.has(rows.length - 1) && !drop.has(3), "the newest flooder goes first");
});

test("under the total nothing goes but each address's rows past perAddress; over it the longest histories shrink first, never below the floor", () => {
  const rows = [];
  for (let i = 0; i < 250; i++) rows.push(row("long", i));
  for (let i = 0; i < 5; i++) rows.push(row("short", 250 + i));
  let drop = memberRowsToDrop(rows, userOf, { perAddress: 200, total: 1000, floor: 20 });
  assert.equal(drop.size, 50); assert.ok(drop.has(0) && !drop.has(249), "the oldest of a long history go");
  drop = memberRowsToDrop(rows, userOf, { perAddress: 200, total: 105, floor: 20 });
  assert.equal(rows.filter((r, i) => r.a.user === "short" && !drop.has(i)).length, 5, "a member with a few rows keeps them");
  assert.equal(rows.filter((r, i) => r.a.user === "long" && !drop.has(i)).length, 100);
  assert.equal(memberRowsToDrop([{ ev: "Closed", a: {} }], userOf).size, 0, "rows that are not members' are not counted");
});

test("after a flood, a member who joins later still gets its floor: a real deposit or a few rows rank above one-row flooders (fix review S3)", () => {
  const dep = (u, i, usdc) => ({ ev: "Deposited", tx: `0x${i}`, a: { user: u, usdc: String(usdc), stock: "0" } });
  const rows = [];
  for (let i = 0; i < 150; i++) rows.push(row("old-member", i));
  for (let i = 0; i < 50_001; i++) rows.push(dep(`flood${i}`, 150 + i, 1_000_000));
  for (let i = 0; i < 5; i++) rows.push(row("new-member", 60_000 + i));
  rows.push(dep("new-depositor", 70_000, 25_000_000));
  const drop = memberRowsToDrop(rows, userOf, { perAddress: 200, total: 50_000, floor: 20 });
  const kept = (u) => rows.filter((r, i) => r.a.user === u && !drop.has(i)).length;
  assert.equal(kept("old-member"), 20, "a member from before keeps its floor");
  assert.equal(kept("new-member"), 5, "a member who came after the flood keeps its rows (0 before)");
  assert.equal(kept("new-depositor"), 1, "a newcomer whose one row is a real deposit is kept");
  assert.ok(rows.length - drop.size <= 50_000);
});

