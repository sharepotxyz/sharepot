// node --test server/solana-perp/replay.test.mjs — the demo replay pool (replay.mjs): the recorded file is what Yahoo
// sent (re-derived from the raw response beside it), day d replays session ((d − 1) mod N) + 1 with the real pool's
// arithmetic (first close, one session, days skipped), its evidence file has the real pool's shape plus where it came
// from, the clock runs on demand within a daily budget, and the replay pools stay out of POOLS (the daily job,
// the verifier, the vaults, the faucet, the bots). scripts/solana-replay-local.sh runs it on a local validator.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PPM, gapStep, movePpmOf } from "../total-return.mjs";

const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X";
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-replay-test-"));
const mint = Keypair.generate().publicKey;
const pda = (id) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(id)); return PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), b], new PublicKey(PROGRAM))[0].toBase58(); };
const cfgOf = (replayPools) => ({ localnet: { name: "Local validator", cluster: "localnet", rpc: "http://127.0.0.1:9", programId: PROGRAM, test: true,
  pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: pda(1) }], replayPools } });
const REPLAY = { symbol: "REPLAY", name: "SPY replay (demo)", tokenSymbol: "SPYx", id: 2, mint: mint.toBase58(), pool: pda(2), replay: { fixture: "server/fixtures/spy-replay.json", daySecs: 300 } };
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify(cfgOf([REPLAY])));
Object.assign(process.env, { SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", CLUSTER_RPC: "http://127.0.0.1:9" });
const R = await import("./replay.mjs");
const C = await import("./chain.mjs");
const { evidenceBytes } = await import("./value.mjs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fx = R.loadFixture("server/fixtures/spy-replay.json");

test("the recorded file: 60 sessions after a first previous close, and exactly what Yahoo's raw response says (sha256 and every close and dividend)", () => {
  assert.equal(fx.n, 60); assert.equal(fx.sessions.length, 61);
  assert.equal(fx.sha256, crypto.createHash("sha256").update(fs.readFileSync(path.join(REPO, "server/fixtures/spy-replay.json"))).digest("hex"));
  const raw = fs.readFileSync(path.join(REPO, fx.doc.source.raw));
  assert.equal(crypto.createHash("sha256").update(raw).digest("hex"), fx.doc.source.rawSha256, "the raw response is the one recorded");
  assert.match(fx.doc.source.url, /^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/SPY\?/);
  // re-derive the sessions from the raw response, as server/prices.mjs yahooDaily reads it
  const r = JSON.parse(raw).chart.result[0], ny = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t * 1000));
  const divs = {}; for (const d of Object.values(r.events?.dividends ?? {})) divs[ny(d.date)] = (divs[ny(d.date)] ?? 0) + d.amount;
  const bars = r.timestamp.map((t, i) => ({ date: ny(t), close: Math.round(r.indicators.quote[0].close[i] * 10_000) / 10_000, dividend: Math.round((divs[ny(t)] ?? 0) * 10_000) / 10_000 })).filter((b) => b.close > 0);
  assert.deepEqual(fx.sessions, bars.slice(-61));
  assert.deepEqual(fx.sessions.filter((s) => s.dividend > 0).map((s) => [s.date, s.dividend]), [["2026-09-18", 1.889]], "one ex-date in the window: SPY's September dividend");
});

test("day d replays session ((d - 1) mod 60) + 1, its previous close the session before; it starts over after 60", () => {
  const d1 = R.replayed(fx, 1);
  assert.deepEqual([d1.index, d1.date, d1.prevDate], [1, fx.sessions[1].date, fx.sessions[0].date]);
  assert.equal(d1.movePpm, Number(movePpmOf(fx.sessions[0].close, fx.sessions[1].close, 0)));
  assert.equal(R.replayed(fx, 60).index, 60); assert.equal(R.replayed(fx, 60).date, "2026-12-04");
  assert.equal(R.replayed(fx, 61).index, 1); assert.equal(R.replayed(fx, 121).date, d1.date);
  const div = R.replayed(fx, fx.sessions.findIndex((s) => s.date === "2026-09-18"));
  assert.equal(div.dividend, 1.889); assert.equal(div.movePpm, Number(movePpmOf(div.prevClose, div.close, 1.889)), "the dividend is in the move");
});

test("values: the first is the replayed close, then the real pool's one-session arithmetic; a skipped day adds its own session (gapStep)", () => {
  const first = R.replayValue(fx, 0n, 1);
  assert.equal(first.first, true); assert.equal(first.value, BigInt(Math.round(fx.sessions[1].close * 10_000)) * 10_000n);
  const v2 = R.replayValue(fx, first.value, 2);
  assert.equal(v2.value, (first.value * (PPM + movePpmOf(fx.sessions[1].close, fx.sessions[2].close, fx.sessions[2].dividend))) / PPM);
  const gap = R.replayValue(fx, first.value, 3, [2]);
  assert.equal(gap.value, [R.replayed(fx, 2), R.replayed(fx, 3)].reduce((v, s) => gapStep(v, s), first.value));
  assert.deepEqual(gap.steps.map((s) => s.index), [2, 3]);
  // the whole file, day after day: the value follows SPY's total return over the 60 sessions (to rounding)
  let v = first.value; for (let d = 2; d <= 60; d++) v = R.replayValue(fx, v, d).value;
  let tr = 1; for (let i = 2; i <= 60; i++) tr *= (fx.sessions[i].close + fx.sessions[i].dividend) / fx.sessions[i - 1].close;
  assert.ok(Math.abs(Number(v) / Number(first.value) / tr - 1) < 1e-4, `${Number(v) / Number(first.value)} vs ${tr}`);   // each day's move is floored to the ppm
  // day 61 starts the file over: session 1's move again
  assert.equal(R.replayValue(fx, v, 61).steps[0].index, 1);
});

test("the evidence file: the real pool's shape (the history page reads it) plus which session of which file", () => {
  const pool = C.REPLAY_POOLS[0], r = R.replayValue(fx, 76_000_000_000n, 6);   // day 6 replays 2026-09-18, the ex-date
  const doc = R.replayEvidence({ pool, fx, day: 6, cutoff: 1_800_000_300, lastValue: 76_000_000_000n, lastDay: 5, r });
  assert.equal(doc.rule, "total-return"); assert.equal(doc.date, "2026-09-18"); assert.equal(doc.from, R.replayed(fx, 5).date);
  assert.equal(doc.value, r.value.toString()); assert.equal(doc.lastValue, "76000000000"); assert.equal(doc.close, 761.69);
  const s = doc.sessions[0];
  assert.deepEqual([s.date, s.prevDate, s.close, s.dividend, s.movePpm], ["2026-09-18", "2026-09-17", 761.69, 1.889, R.replayed(fx, 6).movePpm]);
  assert.equal(doc.dividends[0].amount, 1.889);
  assert.deepEqual(doc.replay.sessions, [{ day: 6, index: 6, date: "2026-09-18" }]);
  assert.equal(doc.replay.file, "server/fixtures/spy-replay.json"); assert.equal(doc.replay.fileSha256, fx.sha256); assert.match(doc.replay.note, /demo/);
  assert.equal(doc.replay.pool, "SPY replay (demo)");
  // the bytes hashed on-chain are the file the site serves
  const { text, hash } = evidenceBytes(doc);
  assert.equal(hash.toString("hex"), crypto.createHash("sha256").update(text).digest("hex"));
  const gap = R.replayEvidence({ pool, fx, day: 9, cutoff: 1, lastValue: 1n * 10n ** 10n, lastDay: 7, r: R.replayValue(fx, 10n ** 10n, 9, [8]) });
  assert.equal(gap.sessions[0].gapSteps.length, 2); assert.match(gap.formula, /gapSteps/);
});

test("the clock on demand: an idle day far out, its close moved to daySecs from the first request, never later; no new day past the budget", () => {
  const cfg = { daySecs: 300, idleSecs: 86_400 }, now = 1_800_000_000;
  assert.deepEqual(R.onDemandPlan({ now, open: null, requests: false, canOpen: true, ...cfg }), { open: now + 86_400 });
  assert.match(R.onDemandPlan({ now, open: null, requests: false, canOpen: false, ...cfg }).held, /budget/);
  const open = { day: 7, cutoff: now + 80_000 };
  assert.deepEqual(R.onDemandPlan({ now, open, requests: false, canOpen: true, ...cfg }), {}, "idle: nothing to do");
  assert.deepEqual(R.onDemandPlan({ now, open, requests: true, canOpen: true, ...cfg }), { close: { day: 7, cutoff: now + 300 } });
  assert.deepEqual(R.onDemandPlan({ now, open: { day: 7, cutoff: now + 290 }, requests: true, canOpen: true, ...cfg }), {}, "already closing: never moved later");
  assert.deepEqual(R.onDemandPlan({ now, open: { day: 7, cutoff: now + 314 }, requests: true, canOpen: false, ...cfg }), {}, "within the slack");
  assert.deepEqual(R.onDemandPlan({ now, open, requests: true, canOpen: false, ...cfg }), { close: { day: 7, cutoff: now + 300 } }, "closing a day costs a fee, not a day: the budget does not stop it");
});

test("a day's requests: an entry in either bucket, or an exit of the tier's current generation (a wiped one does not count)", () => {
  const zero = () => ({ depIn: 0n, sharesOut: 0n, redIn: 0n, tokensOut: 0n, gen: 0 });
  const day = () => ({ batches: Array.from({ length: 5 }, () => [zero(), zero()]), redQueued: Array.from({ length: 5 }, () => [0n, 0n]), redGen: [0, 0, 0, 0, 0] });
  const st = { tiers: [0, 1, 2, 3, 4].map((i) => ({ i, gen: i === 3 ? 2 : 0 })) };
  assert.equal(R.hasRequests(day(), st), false);
  const a = day(); a.batches[2][1].depIn = 1n; assert.equal(R.hasRequests(a, st), true);
  const b = day(); b.redQueued[0][0] = 5n; assert.equal(R.hasRequests(b, st), true);
  const c = day(); c.redQueued[3][0] = 5n; c.redGen[3] = 1; assert.equal(R.hasRequests(c, st), false, "an exit queued in an older generation of the tier");
  c.redGen[3] = 2; assert.equal(R.hasRequests(c, st), true);
});

test("the daily budget: today's spend from the key's balance, top-ups not counted, a new day (UTC) starts over", () => {
  const f = path.join(tmp, "budget.json"), sol = (x) => Math.round(x * 1e9);
  let b = R.replayBudget(f, sol(1), 0.4, "2026-12-07");
  assert.equal(b.spentSol, 0); assert.equal(b.leftSol, 0.4);
  b = R.replayBudget(f, sol(0.9), 0.4, "2026-12-07"); assert.ok(Math.abs(b.spentSol - 0.1) < 1e-9);
  b = R.replayBudget(f, sol(1.9), 0.4, "2026-12-07"); assert.ok(Math.abs(b.spentSol - 0.1) < 1e-9, "a 1 SOL top-up is not spending back");
  b = R.replayBudget(f, sol(1.55), 0.4, "2026-12-07"); assert.ok(Math.abs(b.spentSol - 0.45) < 1e-9); assert.ok(b.leftSol < 0);
  assert.equal(b.state.alerted, false); R.budgetAlerted(b); assert.equal(R.replayBudget(f, sol(1.55), 0.4, "2026-12-07").state.alerted, true, "one alert a day");
  b = R.replayBudget(f, sol(1.5), 0.4, "2026-12-08"); assert.equal(b.spentSol, 0); assert.equal(b.state.alerted, false);
});

test("replay pools are never live pools: POOLS (the job, verifier, vaults, faucet, bots) has SPY only; a bad replay entry is refused", () => {
  assert.deepEqual(C.POOLS.map((p) => p.symbol), ["SPY"]);
  assert.deepEqual(C.selectedPools().map((p) => p.symbol), ["SPY"]);
  assert.equal(C.REPLAY_POOLS.length, 1);
  const p = C.REPLAY_POOLS[0];
  assert.deepEqual([p.symbol, p.name, p.id, p.address, p.replay.daySecs, p.replay.idleSecs, p.replay.fixture], ["REPLAY", "SPY replay (demo)", 2, pda(2), 300, 86_400, "server/fixtures/spy-replay.json"]);
  assert.deepEqual(C.selectedReplayPools().map((x) => x.symbol), ["REPLAY"]);
  const bad = (replayPools, re) => {
    const f = path.join(tmp, `bad-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(cfgOf(replayPools)));
    const r = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(new URL("./chain.mjs", import.meta.url).href)}).then(() => console.log("loaded"))`], { env: { ...process.env, SOLANA_PERPS_FILE: f }, encoding: "utf8" });
    assert.notEqual(r.status, 0, `loaded: ${r.stdout}`); assert.match(r.stderr, re);
  };
  bad([{ ...REPLAY, pool: pda(3) }], /is not the PDA of mint/);
  bad([{ ...REPLAY, symbol: "SPY" }], /a live pool's symbol or address/);
  bad([{ ...REPLAY, id: 1, pool: pda(1) }], /a live pool's symbol or address/);
  bad([{ ...REPLAY, replay: { daySecs: 5 } }], /bad replay settings/);
  bad([{ ...REPLAY, replay: { daySecs: 300, idleSecs: 400 } }], /bad replay settings/);   // an idle day must outlast two closes
  bad([{ ...REPLAY, replay: { fixture: "../../etc/x.json" } }], /bad replay settings/);
});
