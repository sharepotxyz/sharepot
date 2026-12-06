// The demo replay pool end to end on a local validator (started by scripts/solana-replay-local.sh): the SPY pool and
// the replay pool on one program and one mint (ids 1 and 2), the real job's `replay` mode (server/solana-perp/perp.mjs
// replay) with its on-demand clock — an idle day's close 10 minutes out (REP_IDLE_SECS), moved to 30 seconds after the
// first request (REP_DAY_SECS) — a 5-second dispute window, and the real site. Two wallets do what a visitor does:
// enter through the blink (Hedge and Long 2x), watch the close come and settle, ask to exit (which brings the next
// close), withdraw. Then the job's daily budget: past it, no new day opens.
// Checked: every settled value is the recorded file's session for that day (replay.mjs) chained from the last one;
// each day's evidence file served by the site hashes to the hash on-chain; the tokens that come out are what went in
// (no fee here), the side that won got what the other lost; the whole cycle takes a few days of the pool; the SPY pool
// was never touched (no day, no event) and the site shows the replay pool apart (/api/health replayPools, no vaults).
// Every key is a throwaway one made here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, VersionedTransaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, ExtensionType, AccountState, getMintLen, createInitializeMintInstruction, createInitializeMetadataPointerInstruction,
  createInitializePermanentDelegateInstruction, createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction, createInitializeTransferHookInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";

const { BN, AnchorProvider, Program, Wallet } = anchor;
const DIR = process.env.REP_DIR, RPC = process.env.REP_RPC, PORT = Number(process.env.REP_SITE_PORT ?? 22045), REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SITE = `http://127.0.0.1:${PORT}`, ONE = 100_000_000n, DAY_SECS = Number(process.env.REP_DAY_SECS ?? 30), IDLE_SECS = Number(process.env.REP_IDLE_SECS ?? 600), DISPUTE = 5;
const conn = new Connection(RPC, "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(), log = (...a) => console.log(`[replay +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
let failures = 0; const check = (name, ok, detail = "") => { if (!ok) failures++; log(ok ? "PASS" : "FAIL", name, detail); };
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const save = (f, kp) => { fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 }); return f; };
const children = [];
const cleanup = () => { for (const c of children) { try { process.kill(-c.pid, "SIGTERM"); } catch {} } children.length = 0; };
process.on("exit", cleanup); process.on("SIGINT", () => { cleanup(); process.exit(130); }); process.on("SIGTERM", () => { cleanup(); process.exit(143); });
const big = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v));

async function main() {
  const admin = load(process.env.REP_ADMIN);
  const K = {}; for (const n of ["operator", "replayOp", "guardian", "treasury", "alice", "bob"]) K[n] = Keypair.generate();
  save(path.join(DIR, "replay-operator.json"), K.replayOp);
  const provider = new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8"));
  const program = new Program(idl, provider);
  const fund = new Transaction();
  for (const k of [K.replayOp, K.alice, K.bob]) fund.add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: k.publicKey, lamports: 2 * LAMPORTS_PER_SOL }));
  await provider.sendAndConfirm(fund);
  const m = Keypair.generate(), exts = [ExtensionType.MetadataPointer, ExtensionType.PermanentDelegate, ExtensionType.DefaultAccountState, ExtensionType.ScaledUiAmountConfig, ExtensionType.PausableConfig, ExtensionType.TransferHook];
  const len = getMintLen(exts);
  await provider.sendAndConfirm(new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
    createInitializeMetadataPointerInstruction(m.publicKey, admin.publicKey, m.publicKey, T22), createInitializePermanentDelegateInstruction(m.publicKey, admin.publicKey, T22),
    createInitializeDefaultAccountStateInstruction(m.publicKey, AccountState.Initialized, T22), createInitializeScaledUiAmountConfigInstruction(m.publicKey, admin.publicKey, 1, T22),
    createInitializePausableConfigInstruction(m.publicKey, admin.publicKey, T22), createInitializeTransferHookInstruction(m.publicKey, admin.publicKey, PublicKey.default, T22),
    createInitializeMintInstruction(m.publicKey, 8, admin.publicKey, admin.publicKey, T22)), [m]);
  const mint = m.publicKey, ata = (owner) => getAssociatedTokenAddressSync(mint, owner, false, T22);
  const mt = new Transaction();
  for (const k of [K.alice, K.bob]) mt.add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(k.publicKey), k.publicKey, mint, T22), createMintToInstruction(mint, ata(k.publicKey), admin.publicKey, 10n * ONE, [], T22));
  // the faucet key the demo bots top up from (SOL and SPYx), as on devnet
  K.faucet = Keypair.generate(); save(path.join(DIR, "faucet.json"), K.faucet);
  mt.add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: K.faucet.publicKey, lamports: 5 * LAMPORTS_PER_SOL }),
    createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(K.faucet.publicKey), K.faucet.publicKey, mint, T22), createMintToInstruction(mint, ata(K.faucet.publicKey), admin.publicKey, 1000n * ONE, [], T22));
  await provider.sendAndConfirm(mt);
  // the SPY pool (id 1, as on devnet) and the replay pool (id 2): same program, same mint, their own accounts
  const pdaOf = (id) => PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const init = async (id, operator, dispute) => {
    const pool = pdaOf(id), vault = PublicKey.findProgramAddressSync([Buffer.from("vault"), pool.toBuffer()], program.programId)[0];
    await program.methods.initPool({ id: new BN(id), operator, guardian: K.guardian.publicKey, treasury: K.treasury.publicKey, feeBps: 0, fundingBps: 10, disputeWindowSecs: new BN(dispute), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 })
      .accountsPartial({ pool, vault, mint, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
    return pool;
  };
  const spyPool = await init(1, K.operator.publicKey, 21_600), replayPool = pdaOf(2);
  const perpsFile = path.join(DIR, "perps.json");
  const bots = Array.from({ length: 6 }, (_, i) => { const k = Keypair.generate(); fs.mkdirSync(path.join(DIR, "bots"), { recursive: true }); save(path.join(DIR, "bots", `bot-${i}.json`), k); return k; });
  fs.writeFileSync(perpsFile, JSON.stringify({ localnet: { name: "Local validator", cluster: "localnet", rpc: RPC, programId: program.programId.toBase58(), test: true,
    pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: spyPool.toBase58() }], demoWallets: bots.map((b) => b.publicKey.toBase58()) } }, null, 2) + "\n");
  process.env.SOLANA_PERPS_FILE = perpsFile; process.env.SOLANA_PERP_NET = "localnet"; process.env.CLUSTER_RPC = RPC;
  // the replay pool, made as on devnet: scripts/solana-replay-init.mjs (a dry run first, then --yes), which also writes its config entry
  const initArgs = ["scripts/solana-replay-init.mjs", "--admin", process.env.REP_ADMIN, "--operator", K.replayOp.publicKey.toBase58(), "--admin-to", K.replayOp.publicKey.toBase58(), "--day-secs", String(DAY_SECS), "--idle-secs", String(IDLE_SECS), "--dispute", String(DISPUTE), "--fee-bps", "0", "--write-config"];
  const runInit = (extra) => spawnSync(process.execPath, [...initArgs, ...extra], { cwd: REPO, env: process.env, encoding: "utf8" });
  const dry = runInit([]);
  check("solana-replay-init.mjs without --yes: shows the plan, creates nothing, writes nothing", dry.status === 0 && /dry run/.test(dry.stdout) && !(await conn.getAccountInfo(replayPool)) && !JSON.parse(fs.readFileSync(perpsFile, "utf8")).localnet.replayPools, (dry.stderr || "").slice(-300));
  const made = runInit(["--yes"]);
  const cfgNow = JSON.parse(fs.readFileSync(perpsFile, "utf8")).localnet.replayPools?.[0];
  const madePool = made.status === 0 ? await program.account.pool.fetchNullable(replayPool) : null;
  check("solana-replay-init.mjs --yes: the pool (id 2, same mint), its admin handed to the replay key in the same transaction, its config entry",
    !!madePool && madePool.admin.equals(K.replayOp.publicKey) && madePool.operator.equals(K.replayOp.publicKey) && cfgNow?.replay.idleSecs === IDLE_SECS && cfgNow?.pool === replayPool.toBase58() && cfgNow.replay.daySecs === DAY_SECS && cfgNow.symbol === "REPLAY",
    made.status === 0 ? big(cfgNow) : (made.stderr || made.stdout).slice(-400));
  const again = runInit(["--yes"]);
  check("solana-replay-init.mjs again: leaves the pool as it is", again.status === 0 && /exists already/.test(again.stdout), (again.stderr || "").slice(-200));
  const C = await import("../server/solana-perp/chain.mjs");
  const R = await import("../server/solana-perp/replay.mjs");
  const P = C.REPLAY_POOLS[0], fx = R.loadFixture(P.replay.fixture);
  log(`SPY pool ${spyPool.toBase58()}, replay pool ${replayPool.toBase58()}, mint ${mint.toBase58()}`);

  // ---------------------------------------------------------------- the job's replay mode and the site
  const env = { ...process.env, TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(DIR, "notify.json"), DATA_DIR: path.join(DIR, "data") };
  const run = (name, cmd, extra) => { const out = fs.openSync(path.join(DIR, `${name}.log`), "a"); const c = spawn("bash", ["-c", cmd], { cwd: REPO, env: { ...env, ...extra }, stdio: ["ignore", out, out], detached: true }); children.push(c); return c; };
  const job = (extra = {}) => run("replay", "while true; do node server/solana-perp/perp.mjs replay; sleep 1; done", { PERP_REPLAY_OPERATOR_KEY_FILE: path.join(DIR, "replay-operator.json"), PERP_REPLAY_RUN_SECS: "50", PERP_REPLAY_TICK_SECS: "2", ...extra });
  let jobProc = job();
  // the job's first tick opens one idle day (seen here before the site build, which takes minutes)
  const chainSecs = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed")).data.readBigInt64LE(32));
  let idleSeen = null;
  for (let i = 0; i < 90 && !idleSeen; i++) { const p = await C.readPool(P); if (p.lastScheduled >= 1) { const n = await chainSecs(); await sleep(6000); idleSeen = { ahead: p.lastCutoff - n, last: (await C.readPool(P)).lastScheduled }; } else await sleep(1000); }
  if (!idleSeen) throw new Error("the replay job opened no day");
  // the site's pages, built for this network (the replay pool's tab included), unless REP_BROWSER=0
  const BROWSER = process.env.REP_BROWSER !== "0", STATIC = BROWSER ? path.join(REPO, "web/dist-solana-perp-replay") : path.join(DIR, "static");
  if (BROWSER) {
    const b = spawnSync("bash", ["scripts/build-solana-perp.sh"], { cwd: REPO, env: { ...env, VITE_SPERP_RPC: RPC, VITE_OUT_DIR: "dist-solana-perp-replay" }, encoding: "utf8" });
    if (b.status !== 0) throw new Error(`site build failed: ${(b.stderr || b.stdout).slice(-600)}`);
    log(b.stdout.trim().split("\n").pop().slice(0, 300));
  } else fs.mkdirSync(STATIC, { recursive: true });
  run("site", "exec node server/solana-perp/site.mjs", { PORT: String(PORT), STATIC_DIR: STATIC, SITE_ORIGIN: SITE, SYNC_SECS: "2" });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${SITE}/api/health`)).ok) break; } catch {} await sleep(1000); }
  const get = async (u) => { const r = await fetch(SITE + u); return r.json(); };
  const st = () => C.readPool(P);
  const waitFor = async (what, fn, secs) => { for (let i = 0; i < secs; i++) { const v = await fn(); if (v) return v; await sleep(1000); } throw new Error(`timed out waiting for ${what}`); };
  const now = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed")).data.readBigInt64LE(32));
  /** A day with at least `secs` left before its cutoff (the blink's entries must land in it). */
  const roomyDay = async (secs) => waitFor("an open day with room", async () => { const s = await st(), n = await now(), cur = await C.currentDay(P, s, n); return cur && cur.cutoff - n >= secs ? cur : null; }, DAY_SECS * 3);
  const signAndSend = async (b64, wallet) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64")); tx.sign([wallet]);
    const raw = tx.serialize(), sig = await conn.sendRawTransaction(raw);
    for (let i = 1; ; i++) {
      const s = (await conn.getSignatureStatuses([sig])).value[0];
      if (s?.err) throw new Error(`${sig} failed: ${JSON.stringify(s.err)}`);
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return sig;
      if (i > 240) throw new Error(`${sig} not confirmed after 120 s`);
      if (i % 8 === 0) await conn.sendRawTransaction(raw, { skipPreflight: true }).catch(() => {});
      await sleep(500);
    }
  };

  const h = await get("/api/health");
  check("health: the replay pool listed apart from the pools, with its file and day length; the SPY pool alone in `pools`",
    h.pools.length === 1 && h.pools[0].symbol === "SPY" && h.replayPools?.[0]?.symbol === "REPLAY" && h.replayPools[0].daySecs === DAY_SECS && h.replayPools[0].sessions === 60 && h.replayPools[0].fileSha256 === fx.sha256 && h.replayPools[0].verified === false,
    big({ pools: h.pools, replay: h.replayPools }));
  check("idle: one open day, its close the idle time out from when it opened, nothing scheduled after it", idleSeen.last === 1 && idleSeen.ahead > IDLE_SECS - 60 && idleSeen.ahead <= IDLE_SECS && (await st()).lastScheduled === 1, big(idleSeen));
  const g = await get("/api/actions/enter/hedge?s=REPLAY");
  check("the blink of the replay pool says it is a demo … and links to itself", /Demo pool "SPY replay \(demo\)"/.test(g.description) && /demo/.test(g.title) && g.links.actions[2].href.includes("s=REPLAY"), g.title);

  // ---------------------------------------------------------------- enter through the blink: Alice Hedge, Bob Long 2x
  const a0 = BigInt((await conn.getTokenAccountBalance(ata(K.alice.publicKey))).value.amount), b0 = BigInt((await conn.getTokenAccountBalance(ata(K.bob.publicKey))).value.amount);
  const tStart = Date.now();
  const cur = await roomyDay(Math.min(20, DAY_SECS - 5)), asked = await now();
  const post = async (tier, who, amount) => { const r = await fetch(`${SITE}/api/actions/enter/${tier}?s=REPLAY&amount=${amount}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: who.publicKey.toBase58() }) }); const j = await r.json(); if (!r.ok) throw new Error(`${tier}: ${j.message}`); return j; };
  const [pa, pb] = await Promise.all([post("hedge", K.alice, 2), post("long2x", K.bob, 2)]);
  await Promise.all([signAndSend(pa.transaction, K.alice), signAndSend(pb.transaction, K.bob)]);
  const posA = C.normPos(await program.account.position.fetch(C.posPda(replayPool, K.alice.publicKey, 2))), posB = C.normPos(await program.account.position.fetch(C.posPda(replayPool, K.bob.publicKey, 1)));
  const entryDay = posA.entries[0].day;
  check("both entries landed in the replay pool for the same day, through the blink", posA.entries[0].dep === 2n * ONE && posB.entries[0].dep === 2n * ONE && posB.entries[0].day === entryDay, `day ${entryDay} (open day was ${cur.day})`);
  const moved = await waitFor("the close moved earlier", async () => { const d = await C.readDay(P, entryDay); return d.cutoff - asked <= DAY_SECS + 60 ? d : null; }, 60);
  check(`on demand: the requests brought that day's close to about ${DAY_SECS} s after them (it was ${IDLE_SECS} s out)`, moved.cutoff - asked >= DAY_SECS - 5 && moved.cutoff - asked <= DAY_SECS + 60 && (await st()).lastScheduled === entryDay, `close ${moved.cutoff - asked} s after the request`);

  // ---------------------------------------------------------------- the close: the entries fill (as a visitor: right after it, exit)
  await waitFor(`day ${entryDay} settled`, async () => (await st()).lastSettled >= entryDay, DAY_SECS * 3 + DISPUTE * 3 + 600);   // a loaded host's validator clock can lag minutes behind
  const next = await waitFor("the next day opened", async () => { const s = await st(), n = await now(), c = await C.currentDay(P, s, n); return c ? { c, n } : null; }, 60);
  check("after the close the next day opens idle again", next.c.day === entryDay + 1 && next.c.cutoff - next.n > IDLE_SECS - 120, `day ${next.c.day}, close in ${next.c.cutoff - next.n} s`);

  // ---------------------------------------------------------------- exit, the next close, withdraw
  // book the filled entries, then ask both exits in one open day
  const sharesOf = async (who, tier) => { await C.send([await C.ix.credit(P, who.publicKey, tier, who.publicKey, [entryDay])], [who]); return C.normPos(await program.account.position.fetch(C.posPda(replayPool, who.publicKey, tier))).shares; };
  const sh = { alice: await sharesOf(K.alice, 2), bob: await sharesOf(K.bob, 1) };
  const c2 = await roomyDay(Math.min(15, DAY_SECS - 5)), exitDay = c2.day;
  await Promise.all([[K.alice, 2, sh.alice], [K.bob, 1, sh.bob]].map(async ([who, tier, shares]) => { const u = await C.userIxs(P, who.publicKey, await st()); await C.send([await u.redeem(exitDay, tier, shares)], [who]); }));
  const exitsOk = (await Promise.all([[K.alice, 2], [K.bob, 1]].map(async ([who, tier]) => C.normPos(await program.account.position.fetch(C.posPda(replayPool, who.publicKey, tier))).exits.some((x) => x.day === exitDay)))).every(Boolean);
  check("both exits asked for the same day, all their shares", exitsOk && sh.alice > 0n && sh.bob > 0n, big({ exitDay, sh }));
  await waitFor(`day ${exitDay} settled`, async () => (await st()).lastSettled >= exitDay, DAY_SECS * 4 + DISPUTE * 3 + 600);   // a loaded host's validator clock can lag minutes behind
  const settled = await C.readDay(P, exitDay);
  for (const [who, tier] of [[K.alice, 2], [K.bob, 1]]) { const u = await C.userIxs(P, who.publicKey, await st()); await C.send([await u.claim(tier, exitDay, settled.day)], [who]); }
  const a1 = BigInt((await conn.getTokenAccountBalance(ata(K.alice.publicKey))).value.amount), b1 = BigInt((await conn.getTokenAccountBalance(ata(K.bob.publicKey))).value.amount);
  const secs = Math.round((Date.now() - tStart) / 1000);
  // the price moved from the entry day's close to the exit day's: who won is the file's direction
  const vIn = (await C.readDay(P, entryDay)).value, vOut = settled.value, up = vOut > vIn;
  const out = a1 + b1, inn = a0 + b0;
  check("withdrawn: what went in came out (no fee here; rounding down leaves dust in the pool), and the side the file's moves favoured gained",
    out <= inn && inn - out < 100n && (vOut === vIn ? a1 === a0 && b1 === b0 : up ? b1 > b0 && a1 < a0 : a1 > a0 && b1 < b0),
    `value ${Number(vIn) / 1e8} → ${Number(vOut) / 1e8}; alice (hedge) ${Number(a1 - a0) / 1e8}, bob (long 2x) ${Number(b1 - b0) / 1e8} SPYx`);
  check(`a whole cycle — enter, the close it brings, exit, the close that brings, withdraw — in ${secs} s, two pool days (with 5-minute closes about 11 min)`, exitDay === entryDay + 1, `entry day ${entryDay}, exit day ${exitDay}`);

  // ---------------------------------------------------------------- the values the file gives, day by day
  const days = await C.readDays(P, Array.from({ length: exitDay }, (_, i) => i + 1));
  let v = 0n, okVals = true; const shown = [];
  for (const d of days) {
    if (d.state !== C.State.Settled) { okVals = false; shown.push(`day ${d.day} state ${d.state}`); continue; }
    const r = R.replayValue(fx, v, d.day); okVals &&= r.value === d.value; shown.push(`${d.day}:${R.replayed(fx, d.day).date}=${Number(d.value) / 1e8}`); v = d.value;
  }
  check("every settled value is the file's session for that day, chained from the one before (the first = its close)", okVals, shown.join(" "));
  // the evidence the site serves is what was hashed on-chain
  let evOk = true;
  for (const d of days) { const r = await fetch(`${SITE}/api/evidence/REPLAY/${d.day}`); const text = await r.text(); evOk &&= "0x" + crypto.createHash("sha256").update(text).digest("hex") === d.evidence && JSON.parse(text).replay?.fileSha256 === fx.sha256; }
  check("each day's evidence file (served by the site) hashes to the hash on-chain and names the recorded file", evOk);
  const dv = await waitFor("the site's days of the replay pool", async () => { const j = await get("/api/days?s=REPLAY"); return j.days?.find((x) => x.day === exitDay && x.evidence) ? j : null; }, 30);
  const row = dv.days.find((x) => x.day === exitDay);
  check("the site's history of the replay pool: the replayed session's real date, close and move; the demo described", dv.replay?.name === "SPY replay (demo)" && row.evidence.sessions[0].date === R.replayed(fx, exitDay).date && row.evidence.sessions[0].close === R.replayed(fx, exitDay).close,
    big(row.evidence.sessions[0]));

  // ---------------------------------------------------------------- the SPY pool was never touched
  const spy = C.normPool(await program.account.pool.fetch(spyPool));
  const spyDays = await get("/api/days?s=SPY");
  check("the SPY pool: no day scheduled, nothing in it, no row on the site — the replay job never touches it", spy.lastScheduled === 0 && spy.tiers.every((t) => t.held === 0n) && spyDays.days.length === 0 && spyDays.replay === null, big({ last: spy.lastScheduled }));
  const act = await get(`/api/activity/${K.alice.publicKey.toBase58()}`);
  check("alice's activity on the site: her rows are the replay pool's, named by it", act.rows.length > 0 && act.rows.every((r) => r.sym === "REPLAY"), big(act.pools));
  // ---------------------------------------------------------------- the pages: the replay pool as its own, labelled tab
  if (BROWSER) {
    const puppeteer = createRequire(process.env.PUPPETEER_FROM || new URL("../x.js", import.meta.url).pathname)("puppeteer");
    const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] }), errors = [];
    const open = async (u, until) => {
      const page = await browser.newPage(); await page.setViewport({ width: 1280, height: 900 });
      await page.evaluateOnNewDocument((sk) => { localStorage.setItem("sharepot.sperp.devwallet", sk); localStorage.setItem("sharepot.perp.wallet", "Test wallet (browser)"); }, JSON.stringify(Array.from(K.alice.secretKey)));
      page.on("pageerror", (e) => errors.push(`${u}: ${e.message}`));
      await page.goto(SITE + u, { waitUntil: "networkidle2", timeout: 60_000 }).catch(() => {});
      for (let i = 0; i < 60 && !(await page.evaluate((re) => new RegExp(re).test(document.body.innerText), until).catch(() => false)); i++) await sleep(1000);
      fs.mkdirSync(path.join(DIR, "shots"), { recursive: true });
      await page.screenshot({ path: path.join(DIR, "shots", `${u.replace(/[^a-z0-9]+/gi, "_") || "root"}.png`), fullPage: true });
      return { page, text: await page.evaluate(() => document.body.innerText) };
    };
    const demo = await open("/?s=REPLAY", "is a demo pool");
    check("pool page, demo tab: the banner, the tab says Demo, the title and the chip name the demo, the idle day's close On demand, no 5-minute lock",
      /SPY replay \(demo\) is a demo pool\./.test(demo.text) && /about 30 s after its first entry or exit it closes/.test(demo.text) && /Demo\s*SPY replay · closes 30 s after a request/.test(demo.text) && /SPY replay \(demo\) perpetual pool/.test(demo.text)
        && /Demo pool: a day closes 30 s after its first request/.test(demo.text) && /Next close\s*On demand\s*about 30 s after the first request/.test(demo.text) && /A day nobody uses closes after 10 min/.test(demo.text) && !/Closed for the last 5 minutes/.test(demo.text),
      demo.text.slice(0, 400).replace(/\s+/g, " "));
    const href = await demo.page.evaluate(() => document.querySelector(".pdemo a")?.getAttribute("href") ?? "");
    const served = href ? Buffer.from(await (await fetch(SITE + href)).arrayBuffer()) : Buffer.alloc(0);
    check("the banner links the recorded file, served byte for byte", served.equals(fs.readFileSync(path.join(REPO, P.replay.fixture))), href);
    check("the order panel speaks of SPY, never of the pool's key", /If SPY moves at the next close/.test(demo.text) && !/REPLAY/.test(demo.text), (demo.text.match(/If \S+ moves at the next close/) ?? [""])[0]);
    const rules = await demo.page.evaluate(() => { const d = document.querySelector("details.prules"); if (d) d.open = true; return d?.innerText ?? ""; });
    check("its rules: on demand, a 5-second dispute window, no second server", /On demand\. A demo day stays open until its first entry or exit; about 30 s later it closes/.test(rules) && /dispute for 5 seconds/.test(rules) && /No second server checks it/.test(rules), rules.slice(0, 300).replace(/\s+/g, " "));
    const live = await open("/?s=SPY", "perpetual pool");
    check("pool page, SPY tab: no demo banner, both tabs shown", !/is a demo pool/.test(live.text) && /Demo\s*SPY replay/.test(live.text) && /SPY\s*S&P 500 ETF/.test(live.text), live.text.slice(0, 300).replace(/\s+/g, " "));
    const hist = await open("/history?s=REPLAY", "Replayed session");
    check("history, demo tab: the banner, each day names the session it replayed, no second-source line", /is a demo pool/.test(hist.text) && /Replayed session/.test(hist.text) && hist.text.includes(`SPY's real close of ${new Date(`${R.replayed(fx, exitDay).date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}`) && !/Nasdaq had not published/.test(hist.text),
      (hist.text.match(/Replayed session[^\n]*\n?[^\n]*/) ?? [""])[0]);
    const me = await open(`/me?address=${K.alice.publicKey.toBase58()}`, "SPY replay \\(demo\\)");
    check("my activity: alice's rows are named SPY replay (demo), its closes SPY's", /SPY replay \(demo\)/.test(me.text) && /SPY closed/.test(me.text) && !/REPLAY/.test(me.text), (me.text.match(/\S+ closed [^\n]*/) ?? [""])[0]);
    check("no script error on any page", errors.length === 0, errors.slice(0, 3).join(" | "));
    await browser.close();
  }

  // ---------------------------------------------------------------- the demo bots seed the replay pool (BOT_REPLAY=only FORCE=1), as the deploy does
  // (the job now runs with a daily budget already spent: the bots' requests must still bring their close, and no day after it may open)
  try { process.kill(-jobProc.pid, "SIGTERM"); } catch {}
  children.splice(children.indexOf(jobProc), 1);
  jobProc = job({ PERP_REPLAY_DAILY_SOL: "0.000001" });
  const room = await roomyDay(Math.min(25, DAY_SECS - 3));
  const bot = spawnSync(process.execPath, ["server/solana-perp/bot.mjs"], { cwd: REPO, encoding: "utf8", timeout: 300_000, env: { ...env, KEYS_DIR: path.join(DIR, "bots"), STATE_FILE: path.join(DIR, "bot-state.json"), FAUCET_KEYPAIR: path.join(DIR, "faucet.json"), BOT_REPLAY: "only", FORCE: "1", BOT_MARGIN_SECS: "3" } });
  fs.writeFileSync(path.join(DIR, "bot.log"), bot.stdout + bot.stderr);
  const inReplay = await Promise.all(bots.map(async (b) => (await Promise.all([0, 1, 2, 3, 4].map((t) => program.account.position.fetchNullable(C.posPda(replayPool, b.publicKey, t))))).some(Boolean)));
  const inSpy = await Promise.all(bots.map(async (b) => (await Promise.all([0, 1, 2, 3, 4].map((t) => program.account.position.fetchNullable(C.posPda(spyPool, b.publicKey, t))))).some(Boolean)));
  check("the demo bots seed the replay pool (both sides: their personas) and never touch the SPY pool", inReplay.filter(Boolean).length >= 5 && !inSpy.some(Boolean),
    `${inReplay.filter(Boolean).length} of 6 entered (from day ${room.day}); bot.log: ${(bot.stdout.match(/asked to enter/g) ?? []).length} entries`);
  // ---------------------------------------------------------------- the daily budget: past it, no new day opens (the bots' close still comes)
  const botDay = room.day;
  await waitFor(`the bots' day ${botDay} settled`, async () => (await st()).lastSettled >= botDay, DAY_SECS * 3 + DISPUTE * 3 + 600);
  await sleep(8000);   // ticks after it
  const sb = await st(), nb = await now();
  const jl = fs.readFileSync(path.join(DIR, "replay.log"), "utf8");
  check("past the daily budget: the bots' requests still brought their close, but no new day opens, and the job says why", sb.lastScheduled === botDay && !(await C.currentDay(P, sb, nb)) && /daily SOL budget is spent/.test(jl),
    `last scheduled ${sb.lastScheduled}, settled ${sb.lastSettled}`);
  const daysOpened = sb.lastScheduled;
  check(`the whole run opened ${daysOpened} days (idle, two visitors' closes, the bots' close): ~${(daysOpened * 0.0079).toFixed(3)} SOL of rent`, daysOpened <= 4, "");
  cleanup();
  log(failures ? `${failures} FAILED` : "all passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); cleanup(); process.exit(1); });
