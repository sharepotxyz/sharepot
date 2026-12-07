// Driven by scripts/base-replay-local.sh (anvil up, both pools deployed, chains.json written): the Base demo replay pool
// through a whole visitor's cycle — enter, the close moved to ~5 min after the request, the recorded value proposed and
// settled after the 30 s window, exit, the next close the same way, withdraw — with the real replay job (one tick per
// process, as cron runs it), the site's API, the budget and the roles. Exit 0 only when every check holds.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const viem = await import(new URL("../server/node_modules/viem/_esm/index.js", import.meta.url));
const { mnemonicToAccount } = await import(new URL("../server/node_modules/viem/_esm/accounts/index.js", import.meta.url));
const { movePpmOf } = await import("../server/total-return.mjs");
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const E = process.env, D = E.REP_DIR, RPC = E.EVM_RPC, TOKEN = E.REP_TOKEN, LIVE = E.REP_LIVE, DEMO = E.REP_DEMO;
const abi = JSON.parse(fs.readFileSync(path.join(REPO, "evm/abi/SharePotPerp.json"), "utf8"));
const erc = viem.parseAbi(["function mint(address, uint256)", "function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const chain = viem.defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = viem.createPublicClient({ chain, transport: viem.http(RPC) });
const acct = (i) => mnemonicToAccount(E.REP_MN, { addressIndex: i });
const alice = acct(3), bob = acct(4);
const fx = JSON.parse(fs.readFileSync(path.join(REPO, "server/fixtures/nvda-replay.json"), "utf8"));
let fails = 0, n = 0;
const check = (what, ok, detail = "") => { n++; if (ok) console.log(`  ok   ${what}`); else { fails++; console.log(`  FAIL ${what}${detail ? ` — ${detail}` : ""}`); } };

const read = (fn, args = [], address = DEMO) => pub.readContract({ address, abi, functionName: fn, args });
const epoch = async (d) => { const e = await read("epochs", [BigInt(d)]); return { cutoff: Number(e[0]), state: Number(e[1]), proposedAt: Number(e[2]), value: e[3], evidence: e[4] }; };
const now = async () => Number((await pub.getBlock({ blockTag: "latest" })).timestamp);
const warp = async (secs) => { await pub.request({ method: "evm_increaseTime", params: [secs] }); await pub.request({ method: "evm_mine", params: [] }); };
async function tx(account, address, functionName, args, cabi = abi) {
  const w = viem.createWalletClient({ account, chain, transport: viem.http(RPC) });
  const { request } = await pub.simulateContract({ account, address, abi: cabi, functionName, args });
  const hash = await w.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}
/** One run of the replay job, as cron starts it (one tick: PERP_REPLAY_RUN_SECS=0). */
const job = (mode = "run", env = {}) => {
  const r = spawnSync(process.execPath, ["server/evm/replay.mjs", mode], { cwd: REPO, encoding: "utf8", env: { ...process.env, PERP_REPLAY_OPERATOR_KEY_FILE: path.join(D, "replay.key"), PERP_REPLAY_RUN_SECS: "0", ...env } });
  const out = (r.stdout + r.stderr).replace(/^\S+ /gm, "");
  fs.appendFileSync(path.join(D, "job.log"), out);
  return { code: r.status, out };
};
const c4 = (x) => BigInt(Math.round(x * 10_000));
const S = fx.sessions;

console.log(`== pools: live ${LIVE}, demo ${DEMO}, token ${TOKEN}`);
check("the demo pool's admin and operator are the replay key; its treasury is the live pool's; dispute window 30 s; no user lead",
  (await read("admin")) === acct(6).address && (await read("operator")) === acct(6).address && (await read("treasury")) === (await read("treasury", [], LIVE)) && (await read("disputeWindowSecs")) === 30n && (await read("userLeadSecs")) === 0n);
check("the demo pool's tiers are the live pool's (long 2x, hedge, short 1x, short 2x)", JSON.stringify(await Promise.all([0, 1, 2, 3].map((i) => read("tierInfo", [i]).then((t) => [t.c, t.isLong])))) === JSON.stringify(await Promise.all([0, 1, 2, 3].map((i) => read("tierInfo", [i], LIVE).then((t) => [t.c, t.isLong])))));

console.log("== a key that is not the pool's admin is refused");
const bad = job("run", { PERP_REPLAY_OPERATOR_KEY_FILE: path.join(D, "other.key") });
check("refused, nothing scheduled", /not the pool's admin/.test(bad.out) && (await read("lastScheduled")) === 0n, bad.out.slice(0, 200));

console.log("== day 1 opens idle (the deploy's `open`)");
let r = job("open"), t0 = await now();
let e1 = await epoch(1);
check("day 1 scheduled, its cutoff ~24 h out", (await read("lastScheduled")) === 1n && Math.abs(e1.cutoff - (t0 + 86_400)) <= 30, r.out);
r = job("open"); check("`open` again: nothing new (one idle day at a time)", (await read("lastScheduled")) === 1n, r.out);
r = job(); check("a tick with no request leaves the idle cutoff alone", (await epoch(1)).cutoff === e1.cutoff, r.out);

console.log("== enter: Alice 5 NVDAc Hedge, Bob 10 NVDAc Long 2x");
for (const u of [alice, bob]) { await tx(u, TOKEN, "mint", [u.address, 100n * 10n ** 8n], erc); await tx(u, TOKEN, "approve", [DEMO, 2n ** 256n - 1n], erc); }
const before = await pub.readContract({ address: TOKEN, abi: erc, functionName: "balanceOf", args: [alice.address] });
await tx(alice, DEMO, "requestDeposit", [1, 5n * 10n ** 8n]);
await tx(bob, DEMO, "requestDeposit", [0, 10n * 10n ** 8n]);
r = job(); let t1 = await now(); e1 = await epoch(1);
check("the job sees the entry and moves day 1's close to ~5 min from now", Math.abs(e1.cutoff - (t1 + 300)) <= 20 && /has an entry: its close moved/.test(r.out), `${e1.cutoff - t1} s; ${r.out}`);
const moved = e1.cutoff;
r = job(); check("the next tick never moves it later", (await epoch(1)).cutoff === moved, r.out);

console.log("== the close: proposed from the recorded file right after, settled after 30 s");
await warp(moved - (await now()) + 1);
r = job(); e1 = await epoch(1);
const v1 = c4(S[1].close) * 10_000n;
check("day 1 proposed at NVDA's recorded close of 2026-09-11 (the first close: close x 1e8)", e1.state === 2 && e1.value === v1, `${e1.state} ${e1.value} vs ${v1}; ${r.out}`);
const evFile = path.join(E.DATA_DIR, "perp", "anvil", DEMO.toLowerCase(), "evidence-1.json");
const evText = fs.existsSync(evFile) ? fs.readFileSync(evFile, "utf8") : "";
check("its evidence file hashes to the hash on-chain and names the replayed session", evText && `0x${crypto.createHash("sha256").update(evText).digest("hex")}` === e1.evidence && JSON.parse(evText).replay.sessions[0].date === "2026-09-11");
let e2 = await epoch(2);
check("day 2 opened idle at once, ~24 h out (6 h or more after day 1's close, as the contract requires)", (await read("lastScheduled")) === 2n && e2.cutoff - (await now()) > 86_000 && e2.cutoff >= moved + 6 * 3600, `${e2.cutoff - (await now())}`);
r = job(); check("not settled inside the 30 s window", (await epoch(1)).state === 2, r.out);
await warp(31);
r = job(); e1 = await epoch(1);
check("day 1 settled after the window", e1.state === 3 && (await read("lastValue")) === v1, r.out);
const aliceShares = await read("sharesOf", [alice.address, 1]);
check("Alice's entry is her position (hedge shares) with nothing to claim", aliceShares > 0n);

console.log("== exit: the next day closes ~5 min after the exit request");
await tx(alice, DEMO, "requestRedeem", [1, aliceShares]);
r = job(); const t2 = await now(); e2 = await epoch(2);
check("the job sees the exit (an event: no on-chain total of queued exits) and moves day 2's close", Math.abs(e2.cutoff - (t2 + 300)) <= 20 && /has an exit: its close moved/.test(r.out), `${e2.cutoff - t2}; ${r.out}`);
await warp(e2.cutoff - (await now()) + 1);
// the daily budget: past it the job still proposes and settles, but opens no new day (one alert a day)
r = job("run", { PERP_REPLAY_DAILY_ETH: "0.000000001" });
check("over the daily budget: day 2 still proposed, no day 3 opened", (await epoch(2)).state === 2 && (await read("lastScheduled")) === 2n && /budget is spent/.test(r.out), r.out);
const v2 = (v1 * (1_000_000n + movePpmOf(S[1].close, S[2].close, S[2].dividend))) / 1_000_000n;
check("day 2 proposed at the last value moved by NVDA's recorded 2026-09-14 total return", (await epoch(2)).value === v2, `${(await epoch(2)).value} vs ${v2}`);
r = job(); check("within the budget again: day 3 opens", (await read("lastScheduled")) === 3n, r.out);
await warp(31); r = job();
check("day 2 settled", (await epoch(2)).state === 3, r.out);
await tx(alice, DEMO, "claim", [alice.address, 2n, 1]);
const after = await pub.readContract({ address: TOKEN, abi: erc, functionName: "balanceOf", args: [alice.address] });
const back = after - (before - 5n * 10n ** 8n);
// a fully matched Hedge keeps its dollar value: its tokens move by v1 / v2 (NVDA fell 3.4 % that session, so more tokens)
const expect = 5 * 0.999 * 0.999 * Number(v1) / Number(v2);
check("Alice withdrew her exit: her 5 NVDAc less the two 0.1 % fees, moved by the Hedge's locked dollar value (within 1 %)", Math.abs(Number(back) / 1e8 / expect - 1) < 0.01, `${Number(back) / 1e8} vs ${expect.toFixed(4)}`);
check("the whole cycle, entry to withdrawal, took about ten minutes of chain time", (await now()) - t1 < 15 * 60, `${(await now()) - t1} s`);
check("the live pool was never touched", (await read("lastScheduled", [], LIVE)) === 0n && (await read("pooled", [], LIVE)) === 0n);

console.log("== the site's API on the demo pool");
const port = await new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
fs.mkdirSync(path.join(D, "static"), { recursive: true });
const site = spawn(process.execPath, ["server/evm/perp-site.mjs"], { cwd: REPO, env: { ...process.env, PORT: String(port), STATIC_DIR: path.join(D, "static"), SYNC_SECS: "2", EVM_FAUCET_KEY_FILE: "" }, stdio: ["ignore", "pipe", "pipe"] });
try {
  await new Promise((ok, no) => { let o = ""; const t = setTimeout(() => no(new Error(`site did not start: ${o}`)), 30_000); site.stdout.on("data", (b) => { o += b; if (/perp site/.test(o)) { clearTimeout(t); ok(); } }); site.stderr.on("data", (b) => { o += b; }); });
  const get = async (p) => { const res = await fetch(`http://127.0.0.1:${port}${p}`); return { status: res.status, text: await res.text() }; };
  await new Promise((ok) => setTimeout(ok, 5000));   // the first index sync
  const h = JSON.parse((await get("/api/health")).text);
  check("/api/health lists the demo pool apart (replayPools), never in pools", h.replayPools?.[0]?.pool === DEMO && h.replayPools[0].stock === "NVDA" && !h.pools.some((p) => p.pool === DEMO), JSON.stringify(h.replayPools));
  const days = JSON.parse((await get(`/api/days?pool=${DEMO}`)).text);
  const d1 = days.days?.find((x) => x.day === 1), d2 = days.days?.find((x) => x.day === 2);
  check("/api/days?pool=<demo>: days 1 and 2 settled, each naming the session it replayed", d1?.state === 3 && d2?.state === 3 && d1.evidence?.sessions?.[0]?.date === "2026-09-11" && d2.evidence?.sessions?.[0]?.date === "2026-09-14" && days.replay?.symbol === "REPLAY", JSON.stringify(days.days?.map((x) => [x.day, x.state, x.evidence?.sessions?.[0]?.date])));
  check("/api/days?s=REPLAY is the same pool", JSON.parse((await get("/api/days?s=REPLAY")).text).pool === DEMO);
  const ev = await get(`/api/evidence/${DEMO}/1`);
  check("the history page's Check: the served file hashes to day 1's hash on-chain", `0x${crypto.createHash("sha256").update(ev.text).digest("hex")}` === (await epoch(1)).evidence);
  const a = JSON.parse((await get(`/api/activity/${alice.address}`)).text);
  check("My activity: Alice's entry, exit and withdrawal, in a pool marked as the demo", a.pools?.[DEMO.toLowerCase()]?.replay === true && ["DepositRequested", "RedeemRequested", "Claimed"].every((ev) => a.rows.some((x) => x.ev === ev && x.pool === DEMO.toLowerCase())), JSON.stringify(a.rows?.map((x) => [x.ev, x.pool])));
  check("the recorded file is served byte for byte", (await get(`/api/replay-file?pool=${DEMO}`)).text === fs.readFileSync(path.join(REPO, "server/fixtures/nvda-replay.json"), "utf8"));

  // the demo bots' balance step (the bots live outside the repo): DRY_RUN sends nothing, then the real one tops the long side up
  if (E.PERP_BOT_FILE) {
    console.log("== the demo bots' balance step (PERP_BOT_FILE)");
    const keys = path.join(D, "bots"); fs.mkdirSync(keys, { recursive: true });
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(keys, `bot-${i}.key`), viem.toHex(acct(10 + i).getHdKey().privateKey) + "\n", { mode: 0o600 });
    const fund = viem.createWalletClient({ account: acct(0), chain, transport: viem.http(RPC) });
    for (let i = 0; i < 6; i++) await pub.waitForTransactionReceipt({ hash: await fund.sendTransaction({ to: acct(10 + i).address, value: 10n ** 18n }) });
    const bull = acct(10);
    await tx(bull, TOKEN, "mint", [bull.address, 1000n * 10n ** 8n], erc); await tx(bull, TOKEN, "approve", [DEMO, 2n ** 256n - 1n], erc);
    // a visitor's big Hedge waits for day 3: the short side is now well past the long side
    await tx(bob, DEMO, "requestDeposit", [1, 30n * 10n ** 8n]);
    const bot = (mode, env = {}) => spawnSync(process.execPath, [E.PERP_BOT_FILE, mode], { encoding: "utf8", env: { ...process.env, HOME: D, SERVER_DIR: path.join(REPO, "server"), EVM_CHAINS: E.EVM_CHAINS, EVM_CHAIN: "anvil", API: `http://127.0.0.1:${port}/api`, KEYS_DIR: keys, STATE_FILE: path.join(D, "bot-state.json"), BOT_REPLAY: "only", FAUCET_KEY_FILE: path.join(D, "none.key"), ...env } });
    const nonce0 = await pub.getTransactionCount({ address: bull.address });
    const dry = bot("balance", { DRY_RUN: "1" });
    check("balance with DRY_RUN=1: a plan, and nothing sent", (await pub.getTransactionCount({ address: bull.address })) === nonce0 && /demo balance/.test(dry.stdout), dry.stdout + dry.stderr);
    const real = bot("balance");
    const b0 = await read("batch", [3n, 0, 0]);
    check("balance: the bull bot enters Long 2x for the gap (the short side + 5 NVDAc is covered)", b0.depIn > 0n && /asked to enter Long 2x/.test(real.stdout), real.stdout + real.stderr);
    const tiers = await Promise.all([0, 1, 2, 3].map((i) => read("tierInfo", [i])));
    const dep = await Promise.all([0, 1, 2, 3].map(async (i) => (await read("batch", [3n, i, 0])).depIn + (await read("batch", [3n, i, 1])).depIn));
    let L = 0n, Sx = 0n; tiers.forEach((t, i) => { const x = (t.held + dep[i]) * BigInt(t.c); if (t.isLong) L += x; else Sx += x; });
    check("after it, the long side covers the short side plus 5 NVDAc at the coming close", L >= Sx + 5n * 10n ** 8n, `L ${Number(L) / 1e8} S ${Number(Sx) / 1e8}`);
    const again = bot("balance");
    check("run again: already covered, nothing more sent", /covers/.test(again.stdout), again.stdout + again.stderr);
  }
} finally { site.kill("SIGKILL"); }

console.log(`\n${n - fails}/${n} checks passed${fails ? ` — ${fails} FAILED (job log: kept above)` : ""}`);
if (fails) console.log(fs.readFileSync(path.join(D, "job.log"), "utf8").split("\n").slice(-40).join("\n"));
process.exit(fails ? 1 : 0);
