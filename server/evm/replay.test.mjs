// node --test server/evm/replay.test.mjs — the Base demo replay pool (replay.mjs): the recorded NVDA file is what Yahoo
// sent (re-derived from the raw response beside it), day d replays session ((d − 1) mod N) + 1 with the live pools'
// arithmetic, its evidence file has the live pools' shape plus where it came from and hashes as the job proposes it,
// the daily ETH budget, the exit log ranges, and the replay pools stay out of POOLS (the daily job, the verifier, the
// vaults, the keeper, the bots). scripts/base-replay-local.sh runs the whole cycle on a local anvil chain.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PPM, movePpmOf } from "../total-return.mjs";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evm-replay-test-"));
const LIVE = "0xa5f0cf6adce0d99ae716c108f5df2bfeb85f4e45", OLD = "0x834412789E5D585f4835670909f64Aaf6dacAC5F", DEMO = "0x1111111111111111111111111111111111111111";
const TOKEN = "0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915", OTHER = "0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6";
const REPLAY = { symbol: "REPLAY", name: "NVDA replay (demo)", tokenSymbol: "NVDAc", pool: DEMO, token: TOKEN, deployBlock: 5, replay: { fixture: "server/fixtures/nvda-replay.json", daySecs: 300, idleSecs: 86_400 } };
const cfgOf = (replayPools) => ({ replaytest: { name: "replay test", chainId: 31337, rpc: "http://127.0.0.1:9", explorer: "", test: true, perps: [
  { symbol: "NVDA", tokenSymbol: "NVDAc", pool: LIVE, token: TOKEN, deployBlock: 1 },
  { symbol: "NVDA", tokenSymbol: "NVDAc", pool: OLD, token: TOKEN, deployBlock: 1, retired: true },
], replayPools } });
fs.writeFileSync(path.join(tmp, "chains.json"), JSON.stringify(cfgOf([REPLAY])));
Object.assign(process.env, { EVM_CHAINS: path.join(tmp, "chains.json"), EVM_CHAIN: "replaytest", EVM_RPC: "http://127.0.0.1:9", TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "" });
const R = await import("./replay.mjs");
const P = await import("./perp.mjs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fx = R.loadFixture("server/fixtures/nvda-replay.json");

test("the recorded file: NVDA's 60 sessions 2026-09-11 … 2026-12-04 after a first previous close, exactly what Yahoo's raw response says", () => {
  assert.equal(fx.n, 60); assert.equal(fx.sessions.length, 61); assert.equal(fx.doc.symbol, "NVDA");
  assert.deepEqual([fx.sessions[1].date, fx.sessions[60].date], ["2026-09-11", "2026-12-04"], "the Solana demo's 60 sessions");
  assert.deepEqual(fx.sessions.map((s) => s.date), R.loadFixture("server/fixtures/spy-replay.json").sessions.map((s) => s.date), "the same NYSE sessions as SPY's file");
  const raw = fs.readFileSync(path.join(REPO, fx.doc.source.raw));
  assert.equal(fx.doc.source.raw, "server/fixtures/nvda-replay.yahoo.json");
  assert.equal(crypto.createHash("sha256").update(raw).digest("hex"), fx.doc.source.rawSha256, "the raw response is the one recorded");
  assert.match(fx.doc.source.url, /^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/NVDA\?/);
  const r = JSON.parse(raw).chart.result[0], ny = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t * 1000));
  const divs = {}; for (const d of Object.values(r.events?.dividends ?? {})) divs[ny(d.date)] = (divs[ny(d.date)] ?? 0) + d.amount;
  const bars = r.timestamp.map((t, i) => ({ date: ny(t), close: Math.round(r.indicators.quote[0].close[i] * 10_000) / 10_000, dividend: Math.round((divs[ny(t)] ?? 0) * 10_000) / 10_000 })).filter((b) => b.close > 0);
  assert.deepEqual(fx.sessions, bars.filter((b) => b.date <= "2026-12-04").slice(-61));
  assert.ok(!Object.keys(r.events?.splits ?? {}).length, "no split in the window");
  // the one dividend replayed: NVDA's December ex-date (the September one falls on sessions[0], only a previous close)
  assert.deepEqual(fx.sessions.slice(1).filter((s) => s.dividend > 0).map((s) => [s.date, s.dividend]), [["2026-12-02", 0.25]]);
});

test("day d replays session ((d - 1) mod 60) + 1 with the live pools' arithmetic; it starts over after 60", () => {
  const d1 = R.replayed(fx, 1);
  assert.deepEqual([d1.index, d1.date, d1.prevDate], [1, "2026-09-11", "2026-09-10"]);
  assert.equal(R.replayed(fx, 60).date, "2026-12-04"); assert.equal(R.replayed(fx, 61).index, 1);
  const first = R.replayValue(fx, 0n, 1);
  assert.equal(first.value, BigInt(Math.round(fx.sessions[1].close * 10_000)) * 10_000n, "the first value is the close with 8 decimals (perp.mjs SCALE)");
  const v2 = R.replayValue(fx, first.value, 2);
  assert.equal(v2.value, (first.value * (PPM + movePpmOf(fx.sessions[1].close, fx.sessions[2].close, 0))) / PPM);
  const div = fx.sessions.findIndex((s) => s.date === "2026-12-02");
  assert.equal(R.replayed(fx, div).movePpm, Number(movePpmOf(fx.sessions[div - 1].close, fx.sessions[div].close, 0.25)), "the dividend is in that day's move");
  // every day's move stays within the contract's 50 % cap (the replay key is the admin anyway)
  for (let d = 2; d <= 60; d++) assert.ok(Math.abs(R.replayed(fx, d).movePpm) < 500_000, `day ${d}`);
});

test("the evidence file: the live pools' shape plus which session of which file; its bytes hash to what is proposed", () => {
  const pool = P.REPLAY_POOLS[0], div = fx.sessions.findIndex((s) => s.date === "2026-12-02");
  const r = R.replayValue(fx, 15_000_000_000n, div);
  const doc = R.replayEvidence({ pool, fx, day: div, cutoff: 1_800_000_300, lastValue: 15_000_000_000n, lastDay: div - 1, r });
  assert.equal(doc.rule, "total-return"); assert.equal(doc.symbol, "NVDA"); assert.equal(doc.token, "NVDAc"); assert.equal(doc.date, "2026-12-02");
  assert.equal(doc.value, r.value.toString()); assert.equal(doc.close, 151.72); assert.equal(doc.chainlink, null);
  const s = doc.sessions[0];
  assert.deepEqual([s.date, s.dividend, s.movePpm, s.official.rule], ["2026-12-02", 0.25, R.replayed(fx, div).movePpm, "replay"]);
  assert.deepEqual(doc.replay.sessions, [{ day: div, index: div, date: "2026-12-02" }]);
  assert.equal(doc.replay.pool, "NVDA replay (demo)"); assert.equal(doc.replay.fileSha256, fx.sha256); assert.match(doc.replay.note, /NVDA's real total return/);
  assert.doesNotMatch(JSON.stringify(doc), /SPY/);
  const { text, hash } = R.evidenceBytes(doc);
  assert.equal(text, JSON.stringify(doc)); assert.equal(hash, P.evidenceHash(doc), "the live job's hash of the same document");
  assert.equal(hash, `0x${crypto.createHash("sha256").update(text).digest("hex")}`);
  assert.equal(R.replayEvidence({ pool, fx, day: 1, cutoff: 1, lastValue: 0n, lastDay: 0, r: R.replayValue(fx, 0n, 1) }).sessions[0].movePpm, null, "the first close has no move");
});

test("the clock on demand: an idle day 24 h out (the contract's 6 h gap between cutoffs always holds), its close 5 min after a request, never later", () => {
  const now = 1_800_000_000, cfg = { daySecs: 300, idleSecs: 86_400 };
  assert.deepEqual(R.onDemandPlan({ now, open: null, requests: false, canOpen: true, ...cfg }), { open: now + 86_400 });
  assert.ok(now + 86_400 >= now + 6 * 3600, "an idle cutoff is at least MIN_DAY_GAP after any cutoff already passed");
  assert.deepEqual(R.onDemandPlan({ now, open: { day: 3, cutoff: now + 80_000 }, requests: true, canOpen: true, ...cfg }), { close: { day: 3, cutoff: now + 300 } });
  assert.deepEqual(R.onDemandPlan({ now, open: { day: 3, cutoff: now + 250 }, requests: true, canOpen: true, ...cfg }), {}, "already closing: never moved later");
  assert.match(R.onDemandPlan({ now, open: null, requests: false, canOpen: false, ...cfg }).held, /budget/);
});

test("a day's entries: any bucket of any tier with tokens queued (struct or tuple reads)", () => {
  const z = { depIn: 0n, sharesOut: 0n, redIn: 0n, tokensOut: 0n, gen: 0 };
  assert.equal(R.hasEntries([z, z, z]), false);
  assert.equal(R.hasEntries([z, { ...z, depIn: 1n }]), true);
  assert.equal(R.hasEntries([[0n, 0n, 0n, 0n, 0], [5n, 0n, 0n, 0n, 0]]), true);
});

test("exit log ranges: from the last block read (less an overlap), a first read looks back a little, a long stop is cut", () => {
  assert.deepEqual(R.logRanges({ cursor: 1_000, head: 1_150, overlap: 200, window: 200 }), { from: 800, ranges: [[800, 999], [1000, 1150]], skipped: 0 });
  assert.equal(R.logRanges({ cursor: 10_000, head: 10_050 }).from, 9_400, "by default the last 600 blocks (two minutes) are read again");
  assert.equal(R.logRanges({ cursor: null, head: 10_000 }).from, 7_000);
  const far = R.logRanges({ cursor: 1_000, head: 200_000, overlap: 200, maxSpan: 50_000, window: 1_000_000 });
  assert.equal(far.from, 150_000); assert.equal(far.skipped, 149_200); assert.equal(far.ranges.length, 1);
});

test("the daily ETH budget: today's spend from the key's balance, top-ups not counted, a new day (UTC) starts over", () => {
  const f = path.join(tmp, "budget.json"), e = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n, day = 2n * 10n ** 15n;
  let b = R.replayBudget(f, e(0.01), day, "2026-12-08"); assert.equal(b.spent, 0n);
  b = R.replayBudget(f, e(0.0095), day, "2026-12-08"); assert.equal(b.spent, e(0.0005));
  b = R.replayBudget(f, e(0.0195), day, "2026-12-08"); assert.equal(b.spent, e(0.0005), "a top-up is not spending back");
  b = R.replayBudget(f, e(0.017), day, "2026-12-08"); assert.equal(b.spent, e(0.003)); assert.ok(b.left < 0n);
  assert.equal(b.state.alerted, false); R.budgetAlerted(b); assert.equal(R.replayBudget(f, e(0.017), day, "2026-12-08").state.alerted, true, "one alert a day");
  b = R.replayBudget(f, e(0.017), day, "2026-12-09"); assert.equal(b.spent, 0n); assert.equal(b.state.alerted, false);
});

test("replay pools are never live pools: POOLS (the job, the verifier, the vaults, the keeper, the bots) has none; a bad entry is left out, the replay job refuses it", () => {
  assert.deepEqual(P.POOLS.map((p) => p.label), ["NVDA", "NVDA-old-8344"]);
  assert.ok(P.POOLS.every((p) => !p.replay));
  assert.equal(P.REPLAY_POOLS.length, 1);
  const p = P.REPLAY_POOLS[0];
  assert.deepEqual([p.symbol, p.name, p.address, p.token, p.deployBlock, p.replay.daySecs, p.replay.idleSecs, p.stockVault, p.retired], ["REPLAY", "NVDA replay (demo)", DEMO, TOKEN, 5, 300, 86_400, null, false]);
  assert.deepEqual(P.selectedReplayPools().map((x) => x.symbol), ["REPLAY"]);
  // a bad entry: the live pools' job still loads (without it), the replay job refuses to start and says why
  const bad = (replayPools, re) => {
    const f = path.join(tmp, `bad-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(cfgOf(replayPools)));
    const live = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(new URL("./perp.mjs", import.meta.url).href)}).then((m) => console.log(m.POOLS.length, m.REPLAY_POOLS.length, m.REPLAY_ERRORS.join("|")))`], { env: { ...process.env, EVM_CHAINS: f }, encoding: "utf8" });
    assert.equal(live.status, 0, live.stderr); assert.match(live.stdout, /^2 0 /); assert.match(live.stdout, re);
    const job = spawnSync(process.execPath, [new URL("./replay.mjs", import.meta.url).pathname, "status"], { env: { ...process.env, EVM_CHAINS: f }, encoding: "utf8" });
    assert.notEqual(job.status, 0, `started: ${job.stdout}`); assert.match(job.stdout + job.stderr, re);
  };
  bad([{ ...REPLAY, symbol: "NVDA" }], /a live or retired pool's symbol or address/);
  bad([{ ...REPLAY, pool: OLD }], /a live or retired pool's symbol or address/);
  bad([{ ...REPLAY, token: OTHER }], /not a live pool's token/);
  bad([{ ...REPLAY, replay: { ...REPLAY.replay, daySecs: 5 } }], /bad replay settings/);
  bad([{ ...REPLAY, replay: { ...REPLAY.replay, idleSecs: 3600 } }], /bad replay settings/);   // under the contract's 6 h between cutoffs
  bad([{ ...REPLAY, replay: { ...REPLAY.replay, fixture: "../../etc/x.json" } }], /bad replay settings/);
});
