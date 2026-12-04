// node --test server/solana-perp/perp.test.mjs — the daily job's guards that need no network: the schedule check (a
// cutoff that is not a session's bell, a far day that blocks the real ones: audit 2026-12-01 M16), the skipped days
// handed to the price check (R6), and the run deadline (R3: a run against an RPC that never answers stops itself).
// Alerts go to a capture file through NOTIFY_EXEC; nothing reaches Telegram or any network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Keypair, PublicKey } from "@solana/web3.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-job-test-"));
const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X";
const mint = Keypair.generate().publicKey, id = Buffer.alloc(8); id.writeBigUInt64LE(1n);
const poolAddr = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id], new PublicKey(PROGRAM))[0];
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc: "http://127.0.0.1:1", mainnetRpc: "http://127.0.0.1:1", programId: PROGRAM, test: true, pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: poolAddr.toBase58() }] } }));
const capture = path.join(tmp, "alerts.txt"), notifyExec = path.join(tmp, "notify.sh");
fs.writeFileSync(notifyExec, `#!/bin/sh\nprintf '%s\\t%s\\n' "$1" "$3" >> "${capture}"\n`, { mode: 0o755 });
Object.assign(process.env, { SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", NOTIFY_EXEC: notifyExec, NOTIFY_STATE: path.join(tmp, "notify-state.json"), TELEGRAM_CONFIG: "/nonexistent/telegram.json" });
const alerts = () => (fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").split("\n").filter(Boolean) : []);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const chain = await import("./chain.mjs");
const { realSources: src } = await import("./sources.mjs");
const { nyToUnix } = await import("../prices.mjs");
const { scheduleProblems, scheduleAhead, settledContext, holdAlerts, chainInputs, overrideDate } = await import("./perp.mjs");
const { State } = chain;

const now = Math.floor(Date.parse("2026-12-01T15:00:00Z") / 1000);   // Tue 10:00 in New York
const cal = await src.upcoming(now, 14);
const real = cal.filter((s) => s.close > now + 60);                   // what the job schedules
const dayList = (cutoffs, from = 1) => cutoffs.map((cutoff, i) => ({ day: from + i, cutoff, state: State.Scheduled }));
const stOf = (days, lastSettled = 0) => ({ lastSettled, lastScheduled: days.at(-1)?.day ?? lastSettled, lastCutoff: days.at(-1)?.cutoff ?? 0 });

test("schedule: the job's own schedule (every session's bell, nothing skipped) has no problem", async () => {
  const days = dayList(real.map((s) => s.close));
  assert.ok(days.length >= 9);
  assert.deepEqual(await scheduleProblems(stOf(days), days, cal, now, src), []);
  assert.deepEqual(await scheduleProblems(stOf(days), null, cal, now, src), []);
  // the job runs again an hour before a bell: still fine
  assert.deepEqual(await scheduleProblems(stOf(days), days, cal, real[0].close - 3600, src), []);
});

test("schedule: one far-future day after three real ones is reported, and so is every session it blocks", async () => {
  const far = now + 30 * 86400 - 5, days = dayList([...real.slice(0, 3).map((s) => s.close), far]);
  const p = await scheduleProblems(stOf(days), days, cal, now, src);
  assert.equal(p.length, 2, JSON.stringify(p));
  assert.ok(p.every((x) => x.day === 4));
  assert.match(p.map((x) => x.text).join("\n"), /day 4: cutoff .* is not the 2026-12-31 close/);
  assert.match(p.map((x) => x.text).join("\n"), new RegExp(`${real.length - 3} upcoming session\\(s\\) can no longer be scheduled \\(${real[3].date}`));
});

test("schedule: a cutoff a second off a bell, on a weekend, or a real but too-far session is reported", async () => {
  const off = dayList([real[0].close, real[1].close + 1, real[2].close]);
  assert.match((await scheduleProblems(stOf(off), off, cal, now, src)).map((x) => x.text).join(), /day 2: cutoff .* is not the 2026-12-02 close/);
  const sat = dayList([real[0].close, nyToUnix("2026-12-05", "16:00")]);
  assert.match((await scheduleProblems(stOf(sat), sat, cal, now, src)).map((x) => x.text).join(), /day 2: cutoff .* 2026-12-05, not an NYSE session/);
  // a real session 20 days out: its cutoff is a bell, but nothing between can be scheduled any more
  const jump = dayList([real[0].close, real[1].close, nyToUnix("2026-12-21", "16:00")]);
  const p = await scheduleProblems(stOf(jump), jump, cal, now, src);
  assert.equal(p.length, 1); assert.equal(p[0].day, 3); assert.match(p[0].text, /can no longer be scheduled \(2026-12-03, /);
  // settled and skipped days are history; a held day (Scheduled, bell passed) is checked like any other
  const held = [{ day: 7, cutoff: nyToUnix("2026-11-30", "16:00") + 7, state: State.Scheduled }, ...dayList(real.map((s) => s.close), 8)];
  assert.match((await scheduleProblems(stOf(held, 6), held, cal, now, src)).map((x) => x.text).join(), /day 7: cutoff .* is not the 2026-11-30 close/);
});

test("schedule: the job logs it and sends one Telegram (not one per tick), and schedules nothing before the far day", async () => {
  let built = 0; const keep = chain.ix.schedule; chain.ix.schedule = async () => { built++; return {}; };
  const lines = [], log = console.log; console.log = (...a) => lines.push(a.join(" "));
  const st = { lastScheduled: 10, lastCutoff: now + 30 * 86400 - 5 };   // the audit's repro: the operator state as read
  try {
    for (let tick = 0; tick < 3; tick++) assert.equal(await scheduleAhead({ symbol: "SPY", label: "sol-SPY" }, { publicKey: { toBase58: () => "x" } }, st, now + tick * 600, src), 0);
  } finally { console.log = log; chain.ix.schedule = keep; }
  assert.equal(built, 0);
  assert.equal(lines.filter((l) => /SCHEDULE: day 10 \(the last scheduled\): cutoff .* is not the 2026-12-31 close/.test(l)).length, 3, lines.join("\n"));
  const sent = alerts().filter((a) => /schedule-sol-SPY-10$/.test(a));
  assert.equal(sent.length, 1, alerts().join("\n"));
  assert.match(sent[0], /on-chain schedule is wrong from day 10/);
});

test("settledContext: the last settled date and the days skipped since (what the next value chains from and spans)", async () => {
  const at = (d) => nyToUnix(d, "16:00");
  const chainDays = { 1: { state: State.Settled, cutoff: at("2026-12-07") }, 2: { state: State.Settled, cutoff: at("2026-12-08") }, 3: { state: State.Skipped, cutoff: at("2026-12-09") }, 4: { state: State.Skipped, cutoff: at("2026-12-10") } };
  const read = async (_p, d) => chainDays[d] ?? null;
  assert.deepEqual(await settledContext({}, { lastSettled: 4 }, src, read), { lastDate: "2026-12-08", skipped: ["2026-12-10", "2026-12-09"] });
  assert.deepEqual(await settledContext({}, { lastSettled: 2 }, src, read), { lastDate: "2026-12-08", skipped: [] });
  assert.deepEqual(await settledContext({}, { lastSettled: 0 }, src, read), { lastDate: null, skipped: [] });
});

// ---------------------------------------------------------------- the run deadline (R3)
const runJob = (rpc, extra = {}) => new Promise((resolve) => {
  const key = path.join(tmp, "operator.json"); fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]));
  const c = spawn(process.execPath, [new URL("./perp.mjs", import.meta.url).pathname], { env: { ...process.env, CLUSTER_RPC: rpc, SOLANA_PERP_OPERATOR_KEY_FILE: key, DATA_DIR: path.join(tmp, "data"), PERP_RUN_DEADLINE_SECS: "2", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; c.stdout.on("data", (b) => { out += b; }); c.stderr.on("data", (b) => { out += b; });
  const t0 = Date.now(), kill = setTimeout(() => c.kill("SIGKILL"), 25_000);
  c.on("exit", (code, signal) => { clearTimeout(kill); resolve({ code, signal, out, secs: (Date.now() - t0) / 1000 }); });
});

test("deadline: a run against an RPC that never answers stops itself, logs, alerts once and exits non-zero", { timeout: 90_000 }, async () => {
  const hang = http.createServer(() => {});   // accepts every request, answers none
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const rpc = `http://127.0.0.1:${hang.address().port}`;
  try {
    const a = await runJob(rpc);
    assert.equal(a.signal, null, `killed by the test after ${a.secs} s: the run has no deadline\n${a.out}`);
    assert.equal(a.code, 3, a.out);
    assert.match(a.out, /FAILED: run still running after its 2 s deadline/);
    assert.equal(alerts().filter((x) => /perp-deadline-solana-localnet-run$/.test(x)).length, 1, alerts().join("\n"));
    const b = await runJob(rpc);   // the next tick: stops again, logs again, but the alert is throttled
    assert.equal(b.code, 3, b.out); assert.match(b.out, /deadline/);
    assert.equal(alerts().filter((x) => /perp-deadline-solana-localnet-run$/.test(x)).length, 1);
  } finally { hang.closeAllConnections(); hang.close(); }
});

// audit F007: a held day's Telegrams name the skip deadline, warn in its last 4 h, and say "stuck → rescue" after it
test("holdAlerts: quiet while waiting, then the deadline and both commands, a last-4-h warning, and stuck after it", () => {
  const H = 3600, cutoff = 1_000_000, next = cutoff + 24 * H;
  const at = (now, alert = false) => holdAlerts({ label: "SPY", symbol: "SPY", chainTitle: "Perp t SPY", day: 7, date: "2026-12-07", reason: "Nasdaq has no close yet", alert, cutoff, next, now, holdAlertSecs: 8 * H });
  assert.deepEqual(at(cutoff + 2 * H), [], "an ordinary wait for the second source alerted");
  const held = at(cutoff + 9 * H);
  assert.equal(held.length, 1);
  assert.match(held[0].body, /跳過期限:1970-01-13T13:46:40.000Z/);
  assert.match(held[0].body, /perp\.mjs skip 7/);
  assert.match(held[0].body, /solana-perp-admin-propose\.sh rescue SPY 7/);
  assert.equal(at(cutoff + 1 * H, true).length, 1, "an alert-worthy reason waits for nothing");
  const late = at(next - 3 * H);
  assert.deepEqual(late.map((a) => a.key), ["perp-hold-SPY-7", "perp-skipdeadline-SPY-7"]);
  assert.match(late[1].title, /3\.0 h left/);
  const stuck = at(next + 60);
  assert.deepEqual(stuck.map((a) => a.key), ["perp-stuck-SPY-7"]);
  assert.match(stuck[0].body, /rescue SPY 7/);
  const noNext = holdAlerts({ label: "SPY", symbol: "SPY", chainTitle: "t", day: 7, date: "d", reason: "r", alert: false, cutoff, next: null, now: cutoff + 9 * H, holdAlertSecs: 8 * H });
  assert.equal(noNext.length, 1);
  assert.match(noNext[0].body, /先排程/);
});


// the total-return chain's inputs (2026-12-04): the pool's last settled value and day, the days skipped since, this host's
// recorded closes (its evidence files — the old close x multiplier ones too — and closes.json) and dividends.json
test("chainInputs: the last value and day, the skipped days, the closes this host recorded and a human's dividends", async () => {
  const pool = chain.POOLS[0], root = path.join(tmp, "chain-data"), dir = chain.dataDir(pool, root);
  fs.writeFileSync(path.join(dir, "evidence-3.json"), JSON.stringify({ date: "2026-12-03", close: 739.18, multiplier: "1.007474126658766", sessions: [{ date: "2026-12-03", close: 739.18 }] }));
  fs.writeFileSync(path.join(dir, "evidence-4.json"), JSON.stringify({ kind: "rescue", date: "2026-12-04", value: "1" }));   // a rescue has no close
  fs.writeFileSync(path.join(dir, "closes.json"), JSON.stringify({ "2026-12-02": 738.86 }));
  fs.writeFileSync(path.join(dir, "dividends.json"), JSON.stringify({ "2026-12-18": { amount: 1.95, reason: "SPY Q4, the issuer's notice", at: "x" }, "2026-12-21": { amount: 1 } }));
  const ctx = { lastDate: "2026-12-03", skipped: ["2026-12-05"] };
  const got = chainInputs(pool, { lastValue: 74_470_472_494n }, ctx, root);
  assert.deepEqual(got, { lastValue: 74_470_472_494n, lastDate: "2026-12-03", closedSessions: ["2026-12-05", "2026-12-03"], knownCloses: { "2026-12-03": 739.18, "2026-12-02": 738.86 }, dividendOverrides: { "2026-12-18": { amount: 1.95, reason: "SPY Q4, the issuer's notice", at: "x" } } });
});

test("holdAlerts: a dividend only a human can settle names the admin's dividend override, not a skip", () => {
  const H = 3600, cutoff = 1_000_000, next = cutoff + 24 * H;
  const at = (now) => holdAlerts({ label: "sol-SPY", symbol: "SPY", chainTitle: "Perp t SPY", day: 9, date: "2026-12-18", reason: "Yahoo's SPY dividend going ex on 2026-12-18 is $1.95; no second source agrees", alert: true, dispute: true, cutoff, next, now, holdAlertSecs: 8 * H });
  const a = at(cutoff + H);
  assert.equal(a.length, 1);
  assert.match(a[0].body, /PERP_DIVIDEND=<amount> PERP_DIVIDEND_REASON="<why>" \/root\/stocklana\/solana-perp-admin-propose\.sh SPY 9/);
  assert.match(a[0].body, /跳過沒用/);
  assert.doesNotMatch(a[0].body, /perp\.mjs skip 9/);
  const stuck = at(next + 60);
  assert.deepEqual(stuck.map((x) => x.key), ["perp-stuck-sol-SPY-9"]);
  assert.match(stuck[0].body, /PERP_DIVIDEND=<amount>/);
});

// audit 2026-12-04 L1: a disputed dividend going ex on a skipped day inside the move is overridden for THAT date
test("overrideDate: PERP_DIVIDEND_DATE names a date inside the move (after the last settled one, up to the day); else the day", () => {
  assert.equal(overrideDate({}, "2026-12-21", "2026-12-17"), "2026-12-21");
  assert.equal(overrideDate({ PERP_DIVIDEND_DATE: "2026-12-18" }, "2026-12-21", "2026-12-17"), "2026-12-18");
  assert.equal(overrideDate({ PERP_DIVIDEND_DATE: "2026-12-21" }, "2026-12-21", "2026-12-17"), "2026-12-21");
  assert.throws(() => overrideDate({ PERP_DIVIDEND_DATE: "2026-12-17" }, "2026-12-21", "2026-12-17"), /not inside this day's move/);
  assert.throws(() => overrideDate({ PERP_DIVIDEND_DATE: "2026-12-22" }, "2026-12-21", "2026-12-17"), /not inside this day's move/);
  assert.throws(() => overrideDate({ PERP_DIVIDEND_DATE: "18/12/2026" }, "2026-12-21", "2026-12-17"), /not a date/);
});

test("holdAlerts: a dispute over a skipped day's dividend names that date in the override command", () => {
  const cutoff = 1_000_000, a = holdAlerts({ label: "sol-SPY", symbol: "SPY", chainTitle: "t", day: 10, date: "2026-12-21", reason: "Yahoo's SPY dividend going ex on 2026-12-18 is $1.95; no second source agrees", alert: true, dispute: true, disputeDate: "2026-12-18", cutoff, next: cutoff + 86400, now: cutoff + 3600, holdAlertSecs: 8 * 3600 });
  assert.match(a[0].body, /PERP_DIVIDEND=<amount> PERP_DIVIDEND_REASON="<why>" PERP_DIVIDEND_DATE=2026-12-18 \/root\/stocklana\/solana-perp-admin-propose\.sh SPY 10/);
  const own = holdAlerts({ label: "sol-SPY", symbol: "SPY", chainTitle: "t", day: 10, date: "2026-12-18", reason: "r", alert: true, dispute: true, disputeDate: "2026-12-18", cutoff, next: cutoff + 86400, now: cutoff + 3600, holdAlertSecs: 8 * 3600 });
  assert.doesNotMatch(own[0].body, /PERP_DIVIDEND_DATE/);
});
