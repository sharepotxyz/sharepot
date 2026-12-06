// End-to-end run of the SharePot vaults on a local validator (started by scripts/solana-vault-e2e.sh; see that file).
// The scripted users and members act on their own keys; the keeper, the desk, the perp daily job, the site and the bots
// are the real programs, run as separate processes. Every amount checked is recomputed here from the chain. As
// deployed, the keeper keeps its own data dir and publishes its plan, history and status into the site's (through
// fake scp/ssh here), and the desk quotes the fake calendar's live price. Since the pre-launch audit of 2026-12-02 it
// also checks: a stranger's close_day does not cost the stock vault its half/half, the stable vault is 0x on its
// entry day, /api/health sees the keeper, its transactions carry a priority fee and it raised no unexpected alert.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, TOKEN_PROGRAM_ID as TCL, ExtensionType, AccountState, getMintLen, createInitializeMintInstruction, createInitializeMetadataPointerInstruction,
  createInitializePermanentDelegateInstruction, createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction, createInitializeTransferHookInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, createTransferInstruction,
} from "@solana/spl-token";

const { BN, AnchorProvider, Program, Wallet } = anchor;
const DIR = process.env.E2E_DIR, RPC = process.env.E2E_RPC, PORT = Number(process.env.E2E_PORT), REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SITE = `http://127.0.0.1:${PORT}`;
const DAY = 60, LEAD = 24, MARGIN = 5, DISPUTE = 4, DAY1_IN = 200;
const ONE = 100_000_000n, USD = 1_000_000n;
const conn = new Connection(RPC, "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(), log = (...a) => console.log(`[e2e +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const results = []; let failures = 0;
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); if (!ok) failures++; log(ok ? "PASS" : "FAIL", name, detail); };
const save = (f, kp) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 }); return f; };
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const chainNow = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed")).data.readBigInt64LE(32));
const addDays = (date, n) => new Date(Date.parse(date + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const tok = (raw) => (Number(raw) / 1e8).toFixed(4), usd = (raw) => "$" + (Number(raw) / 1e6).toFixed(2);
const isqrt = (n) => { if (n < 2n) return n; let x = 1n << BigInt((n.toString(2).length + 1) >> 1); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; } };
const children = [];
function cleanup() { for (const c of children) { try { process.kill(-c.pid, "SIGTERM"); } catch {} } }
process.on("exit", cleanup); process.on("SIGINT", () => { cleanup(); process.exit(130); }); process.on("SIGTERM", () => { cleanup(); process.exit(143); });
// E2E_WAIT_SCALE (default 1) stretches every wait: on a loaded host the local validator's clock runs slow
const WAIT_SCALE = Math.max(1, Number(process.env.E2E_WAIT_SCALE) || 1);
const waitFor = async (what, fn, secs) => { for (let i = 0; i < secs * 2 * WAIT_SCALE; i++) { const v = await fn(); if (v) return v; await sleep(500); } throw new Error(`timed out waiting for ${what}`); };
const errText = (e) => `${e?.message ?? e} ${(e?.logs ?? []).join(" ")} ${(e?.transactionLogs ?? []).join(" ")}`;

async function main() {
  // ---------------------------------------------------------------- keys, the mock SPYx, the pool
  const admin = load(process.env.E2E_ADMIN);
  const names = ["operator", "guardian", "treasury0", "faucet", "keeper", "desk", "longA", "shortB", "alice", "bob", "carol", "mallory"];
  const K = Object.fromEntries(names.map((n) => [n, Keypair.generate()]));
  const keyFile = Object.fromEntries(names.map((n) => [n, save(path.join(DIR, "keys", `${n}.json`), K[n])]));
  const bots = Array.from({ length: 6 }, (_, i) => { const k = Keypair.generate(); save(path.join(DIR, "bots", `bot-${i}.json`), k); return k; });
  for (const n of names) await conn.confirmTransaction(await conn.requestAirdrop(K[n].publicKey, 30 * LAMPORTS_PER_SOL), "confirmed");
  const provider = new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" });
  const perp = new Program(JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8")), provider);
  const m = Keypair.generate(), exts = [ExtensionType.MetadataPointer, ExtensionType.PermanentDelegate, ExtensionType.DefaultAccountState, ExtensionType.ScaledUiAmountConfig, ExtensionType.PausableConfig, ExtensionType.TransferHook];
  const len = getMintLen(exts);
  await provider.sendAndConfirm(new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
    createInitializeMetadataPointerInstruction(m.publicKey, admin.publicKey, m.publicKey, T22), createInitializePermanentDelegateInstruction(m.publicKey, admin.publicKey, T22),
    createInitializeDefaultAccountStateInstruction(m.publicKey, AccountState.Initialized, T22), createInitializeScaledUiAmountConfigInstruction(m.publicKey, admin.publicKey, 1, T22),
    createInitializePausableConfigInstruction(m.publicKey, admin.publicKey, T22), createInitializeTransferHookInstruction(m.publicKey, admin.publicKey, PublicKey.default, T22),
    createInitializeMintInstruction(m.publicKey, 8, admin.publicKey, admin.publicKey, T22)), [m]);
  const mint = m.publicKey, sAta = (owner) => getAssociatedTokenAddressSync(mint, owner, true, T22);
  const mintTx = new Transaction();
  for (const [k, n] of [[K.faucet, 1_000_000n], [K.longA, 1_000n], [K.shortB, 1_000n], [K.carol, 10n], [K.mallory, 1n]]) mintTx.add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, sAta(k.publicKey), k.publicKey, mint, T22), createMintToInstruction(mint, sAta(k.publicKey), admin.publicKey, n * ONE, [], T22));
  await provider.sendAndConfirm(mintTx);
  const id = new BN(1);
  const pool = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id.toArrayLike(Buffer, "le", 8)], perp.programId)[0];
  const perpVault = PublicKey.findProgramAddressSync([Buffer.from("vault"), pool.toBuffer()], perp.programId)[0];
  await perp.methods.initPool({ id, operator: K.operator.publicKey, guardian: K.guardian.publicKey, treasury: K.treasury0.publicKey, feeBps: 10, fundingBps: 10, disputeWindowSecs: new BN(DISPUTE), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 })
    .accountsPartial({ pool, vault: perpVault, mint, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
  const perpsFile = path.join(DIR, "perps.json");
  const writeCfg = (usdcMint) => fs.writeFileSync(perpsFile, JSON.stringify({ localnet: { name: "Local validator", cluster: "localnet", rpc: RPC, mainnetRpc: "http://127.0.0.1:1", programId: perp.programId.toBase58(), test: true,
    pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: pool.toBase58() }], demoWallets: bots.map((b) => b.publicKey.toBase58()),
    vaultProgramId: process.env.E2E_VAULT_ID, usdcMint } }, null, 1));
  writeCfg("");
  log(`pool ${pool.toBase58()} mint ${mint.toBase58()}`);
  // the real site (the web pages as built for production), against this chain
  const env0 = { ...process.env, SOLANA_PERPS_FILE: perpsFile, SOLANA_PERP_NET: "localnet" };
  const web = spawnSync("nice", ["-n", "10", "bash", "scripts/build-solana-perp.sh"], { cwd: REPO, env: { ...env0, VITE_SPERP_RPC: RPC, VITE_OUT_DIR: "dist-solana-perp-vault-e2e" }, encoding: "utf8" });
  fs.writeFileSync(path.join(DIR, "web-build.log"), web.stdout + web.stderr);
  check("the site builds (web pages incl. the vault page) against this chain", web.status === 0 && fs.existsSync(path.join(REPO, "web/dist-solana-perp-vault-e2e/sperp-vault.html")), (web.stdout + web.stderr).slice(-300));

  // ---------------------------------------------------------------- fake calendar; the perp job
  const env = { ...process.env, SOLANA_PERPS_FILE: perpsFile, SOLANA_PERP_NET: "localnet", CLUSTER_RPC: RPC, TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(DIR, "notify.json"), DATA_DIR: path.join(DIR, "data") };
  const cutoff1 = (await chainNow()) + DAY1_IN, start = cutoff1 - DAY, base = "2030-01-01";
  const closes = { 1: 100, 2: 101, 3: 100.5, 4: 101, 5: 103, 6: 102, 7: 101, 8: 102, 9: 103, 10: 104, 11: 105, 12: 104 };
  const fakeFile = path.join(DIR, "fake.json");
  fs.writeFileSync(fakeFile, JSON.stringify({ start, daySecs: DAY, base, closes: Object.fromEntries(Object.entries(closes).map(([i, c]) => [addDays(base, Number(i)), c])) }));
  const cutoff = (d) => start + d * DAY;
  const run = (name, cmd, extra) => { const out = fs.openSync(path.join(DIR, `${name}.log`), "a"); const c = spawn("bash", ["-c", cmd], { cwd: REPO, env: { ...env, ...extra }, stdio: ["ignore", out, out], detached: true }); children.push(c); return c; };
  run("job", "while true; do node server/solana-perp/perp.mjs; sleep 2; done", { SOLANA_PERP_OPERATOR_KEY_FILE: keyFile.operator, SOLANA_PERP_FAKE_FILE: fakeFile, PERP_PROPOSE_DELAY_SECS: "1", PERP_AHEAD_DAYS: "4" });
  const poolAcc = () => perp.account.pool.fetch(pool, "confirmed");
  await waitFor("day 1 scheduled", async () => (await poolAcc()).lastScheduled.toNumber() >= 1, 90);

  // ---------------------------------------------------------------- the init script: dry run, for real, and again
  const init = (yes) => spawnSync("node", ["scripts/solana-vault-init.mjs", "setup", "--admin", process.env.E2E_ADMIN, "--keeper-key", keyFile.keeper, "--desk-key", keyFile.desk, "--faucet-key", keyFile.faucet,
    "--user-lead", String(LEAD), "--desk-usdc", "1000000", "--desk-stock", "2000", "--keeper-sol", "20", ...(yes ? ["--yes"] : [])], { cwd: REPO, env, encoding: "utf8" });
  const dry = init(false);
  check("init script: a dry run sends nothing and lists every step", dry.status === 0 && /dry run/.test(dry.stdout) && (dry.stdout.match(/would:/g) ?? []).length >= 8 && !/[A-Za-z0-9]{87,88}\b/.test(dry.stdout),
    `${(dry.stdout.match(/would:/g) ?? []).length} steps; ${dry.stderr.slice(-200)}`);
  const real = init(true);
  const lastJson = (out) => { const l = out.trim().split("\n").filter((x) => x.startsWith("{\"result\"")).pop(); return l ? JSON.parse(l) : null; };
  const res = lastJson(real.stdout);
  check("init script: setup sends every step", real.status === 0 && res?.result === "sent", (real.stdout + real.stderr).slice(-400));
  fs.writeFileSync(path.join(DIR, "init.log"), dry.stdout + "\n-----\n" + real.stdout + real.stderr);
  writeCfg(res.usdcMint);   // the printed mint goes into solana-perps.json; a second run must then find nothing to do
  const again = init(true);
  fs.appendFileSync(path.join(DIR, "init.log"), "\n-----\n" + again.stdout + again.stderr);
  check("init script: run again, everything is already done", again.status === 0 && !/would:|: [1-9A-HJ-NP-Za-km-z]{80,90}$/m.test(again.stdout) && (again.stdout.match(/done:/g) ?? []).length >= 9, (again.stdout.match(/done:[^\n]*/g) ?? []).length + " done");
  const usdcMint = new PublicKey(res.usdcMint);
  writeCfg(usdcMint.toBase58());
  process.env.SOLANA_PERPS_FILE = perpsFile; process.env.SOLANA_PERP_NET = "localnet"; process.env.CLUSTER_RPC = RPC;
  const C = await import("../server/solana-perp/chain.mjs");
  const VC = await import("../server/solana-vault/vchain.mjs");
  const ST = await import("../server/solana-vault/strategy.mjs");
  const P = C.POOLS[0];
  const st = () => C.readPool(P);
  const vaultOf = (kind) => VC.readVault(P, kind);
  const authOf = (kind) => VC.authAddr(VC.vaultAddr(P.address, kind));
  const vposOf = async (kind) => { const v = await vaultOf(kind); const a = await perp.account.position.fetchNullable(C.posPda(P.address, authOf(kind), v.tier), "confirmed"); return a ? C.normPos(a) : null; };
  const uAta = (owner) => getAssociatedTokenAddressSync(usdcMint, owner, true, TCL);
  const bal = async (a) => { try { return BigInt((await conn.getTokenAccountBalance(a, "confirmed")).value.amount); } catch { return 0n; } };
  const s0 = await st();
  // the 12-04 layout: the vaults are fee-free as listed vaults; the treasury stays the platform's fee account (setup
  // without --treasury leaves it: treasury0, which init_pool set)
  check("pool after setup: user lead, the two vault Authorities listed (fee-free), the platform's fee account still the treasury", s0.userLeadSecs === LEAD && s0.vaults[0] === authOf(0).toBase58() && s0.vaults[1] === authOf(1).toBase58() && s0.treasury === K.treasury0.publicKey.toBase58(),
    JSON.stringify({ lead: s0.userLeadSecs, vaults: s0.vaults, treasury: s0.treasury }));

  // ---------------------------------------------------------------- keeper (pausable, on "its own host"), site
  // As deployed: the keeper keeps its own data dir (the Tokyo host) and copies its public files into the site's (the
  // VPS) with scp + ssh — here fake ones on its PATH that copy into this run's DIR (the "site user's home").
  const pauseFile = path.join(DIR, "keeper.pause"), pausedFile = path.join(DIR, "keeper.paused"), keeperData = path.join(DIR, "keeper-data"), bin = path.join(DIR, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "scp"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -q) shift;; -o|-i) shift 2;; *) break;; esac; done\nfor a in "$@"; do last="$a"; done\ndir="$FAKE_REMOTE/\${last#*:}"; [ -d "$dir" ] || { echo "scp: $dir: no such directory" >&2; exit 1; }\nn=$#; i=1; for a in "$@"; do [ $i -lt $n ] && cp "$a" "$dir"; i=$((i+1)); done\n`, { mode: 0o755 });
  // its alerts go to a spool, as on Tokyo (the root wrapper forwards them): kept to check nothing went wrong it reported
  const alertsFile = path.join(DIR, "keeper-alerts.jsonl");
  const keeperAlerts = () => { try { return fs.readFileSync(alertsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).title); } catch { return []; } };
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o|-i) shift 2;; *) break;; esac; done\nshift; cd "$FAKE_REMOTE" && sh -c "$*"\n`, { mode: 0o755 });
  run("keeper", `while true; do if [ -f '${pauseFile}' ]; then touch '${pausedFile}'; else rm -f '${pausedFile}'; node server/solana-vault/keeper.mjs; fi; sleep 1; done`,
    { VAULT_KEEPER_KEY_FILE: keyFile.keeper, VAULT_DESK_KEY_FILE: keyFile.desk, FAUCET_KEYPAIR: "", VAULT_GAP_MARGIN_SECS: String(MARGIN), VAULT_RUN_DEADLINE_SECS: "60",
      DATA_DIR: keeperData, SOLANA_PERP_FAKE_FILE: fakeFile, VAULT_PUSH_HOST: "sharepot@site.invalid", VAULT_PUSH_KEY: path.join(DIR, "keys", "no-such-key"), VAULT_PUSH_DIR: "data",
      PATH: `${bin}:${process.env.PATH}`, FAKE_REMOTE: DIR, NOTIFY_EXEC: "", NOTIFY_SPOOL: alertsFile, NOTIFY_STATE: path.join(DIR, "keeper-notify.json") });
  // as on Tokyo the keeper holds no faucet key: the desk's top-ups run beside it with that key (fix review R3-5)
  run("restock", "while true; do node server/solana-vault/desk-restock.mjs; sleep 20; done", { FAUCET_KEYPAIR: keyFile.faucet, VAULT_DESK_KEY_FILE: keyFile.desk, RESTOCK_STATE: path.join(DIR, "desk-restock.json") });
  run("site", "exec node server/solana-perp/site.mjs", { PORT: String(PORT), STATIC_DIR: path.join(REPO, "web/dist-solana-perp-vault-e2e"), FAUCET_KEYPAIR: keyFile.faucet, FAUCET_TOKENS: "20", FAUCET_USDC: "10000", SYNC_SECS: "5", SOLANA_PERP_FAKE_FILE: fakeFile });
  await waitFor("site", async () => { try { return (await fetch(`${SITE}/api/health`)).ok; } catch { return false; } }, 60);
  const health = await waitFor("health with the user lead", async () => { const h = await (await fetch(`${SITE}/api/health`)).json(); return h.userLeadSecs === LEAD ? h : null; }, 90);
  check("health: both vaults, the USDC mint, the user lead", health.vaults.length === 2 && health.vaults[0].vault === VC.vaultAddr(P.address, 0).toBase58() && health.vaults[1].authority === authOf(1).toBase58() && health.usdcMint === usdcMint.toBase58(),
    JSON.stringify({ vaults: health.vaults, usdcMint: health.usdcMint, userLeadSecs: health.userLeadSecs }).slice(0, 300));

  // ---------------------------------------------------------------- faucet: test USDC (and the stock token)
  const faucet = (address, token) => fetch(`${SITE}/api/faucet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(token ? { address, token } : { address }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const fa = await faucet(K.alice.publicKey.toBase58(), "usdc"), fb = await faucet(K.bob.publicKey.toBase58(), "usdc"), fbs = await faucet(K.bob.publicKey.toBase58());
  check("faucet USDC: {token: \"usdc\"} mints 10,000 test USDC", fa.status === 200 && (await bal(uAta(K.alice.publicKey))) === 10_000n * USD && fb.status === 200, JSON.stringify(fa.body));
  check("faucet: the same address may also take the stock tokens; a second USDC claim is refused", fbs.status === 200 && (await bal(sAta(K.bob.publicKey))) === 20n * ONE && (await faucet(K.bob.publicKey.toBase58(), "usdc")).status === 429);

  // ---------------------------------------------------------------- day 1: users and members
  const curDay = async () => C.currentDay(P, await st(), await chainNow());
  const userDo = async (who, f) => { const s = await st(), u = await C.userIxs(P, who.publicKey, s); return C.send([await f(u, s)], [who]); };
  const d1 = (await curDay()).day;
  check("day 1 is the open day", d1 === 1, `day ${d1}`);
  await userDo(K.longA, (u) => u.deposit(1, 1, 100n * ONE));
  await userDo(K.shortB, (u) => u.deposit(1, 3, 20n * ONE));
  const member = async (kind, who, f) => { const v = await vaultOf(kind), vix = await VC.vaultIxs(P, v), book = await VC.memberBookDays(v, who.publicKey); return C.send([await f(vix, book, v)], [who]); };
  await member(0, K.alice, (x, book) => x.deposit(K.alice.publicKey, 1, 5000n * USD, 0n, book));
  // audit ⑥: before the pool's first close the stock has no value, so a stock deposit is refused (NoPrice)
  let noPrice = "";
  try { await member(1, K.bob, (x, book) => x.deposit(K.bob.publicKey, 1, 2000n * USD, 10n * ONE, book)); noPrice = "accepted!"; } catch (e) { noPrice = errText(e); }
  check("a stock deposit before the pool's first close is refused (NoPrice)", /NoPrice/.test(noPrice), noPrice.slice(0, 160));
  await member(1, K.bob, (x, book) => x.deposit(K.bob.publicKey, 1, 3000n * USD, 0n, book));
  log("day 1: longA 100 SPYx Long 2x, shortB 20 SPYx Short 1x; alice $5,000 → stable vault; bob $3,000 → stock vault");

  const waitSettled = (d) => waitFor(`day ${d} settled`, async () => (await st()).lastSettled >= d, DAY * 4);
  const waitPriced = (kind, d) => waitFor(`${kind ? "stock" : "stable"} vault priced day ${d}`, async () => (await vaultOf(kind)).lastPricedDay >= d, DAY * 2);
  // the plan as the site has it (copied there by the keeper) and the keeper's own copy
  const planFile = path.join(DIR, "data", "perp", "solana-localnet", P.address, "vault-plan.json");
  const keeperDir = path.join(keeperData, "perp", "solana-localnet", P.address);
  const plan = () => { try { return JSON.parse(fs.readFileSync(planFile, "utf8")); } catch { return null; } };
  const waitPlan = (what, fn, secs = DAY * 2) => waitFor(`plan: ${what}`, async () => { const p = plan(); return p && fn(p) ? p : null; }, secs);

  // audit 清單外 B: a stranger prices the first close of both vaults before the keeper can (close_day is anyone's)
  fs.writeFileSync(pauseFile, "");
  await waitFor("keeper paused", async () => fs.existsSync(pausedFile), 90);
  await waitSettled(1);
  for (const kind of [0, 1]) { const v = await vaultOf(kind), vix = await VC.vaultIxs(P, v); await C.send([await vix.closeDay(1, [1])], [K.mallory]); }
  check("a stranger prices day 1 for both vaults (close_day needs no signer)", (await vaultOf(0)).lastPricedDay === 1 && (await vaultOf(1)).lastPricedDay === 1);
  fs.rmSync(pauseFile);
  // the stock vault's half/half follows from its state, at the desk's live price (the last close, right after it)
  const sv1 = await waitFor("the stock vault half/half after a close someone else sent", async () => { const v = await vaultOf(1); return (await bal(new PublicKey(v.usdcAccount))) < 3000n * USD ? v : null; }, DAY);
  const u1 = await bal(new PublicKey(sv1.usdcAccount)), s1 = await bal(new PublicKey(sv1.stockAccount));
  // at the desk's live price: the last close right after it ($100: exactly 15), day 2's ($101) later in the day
  check("stock vault, first close priced by a stranger: $3,000 at $100 still becomes $1,500 + ≈15 SPYx (bought from the desk from its state, not tied to the close)",
    u1 >= 1500n * USD && u1 < 1500n * USD + 10_000n && s1 > (1485n * ONE) / 100n && s1 <= 15n * ONE, `USDC ${usd(u1)}, stock ${tok(s1)}`);
  const stv1 = await vaultOf(0);
  const s1st = await st(), fees1 = s1st.feeShares;
  check("stable vault, first close: alice's $5,000 priced at 1e6 shares per raw unit, NAV exactly $5,000; day 1's entry fees are the platform's (fee shares for the pool's treasury, not the vault)",
    stv1.totalShares === 5000n * USD * 1_000_000n && (await bal(new PublicKey(stv1.usdcAccount))) === 5000n * USD && stv1.lastNav === 5000n * USD && fees1 > 0n && s1st.treasury === K.treasury0.publicKey.toBase58(), `last NAV ${usd(stv1.lastNav)}, fee shares ${fees1}, treasury ${s1st.treasury}`);
  const p2 = await waitPlan("day 2, longs ahead for 1 close", (p) => p.day === 2 && p.streak.long === 1);
  check("plan day 2: stable waits (longs ahead for 1 close), stock stays out", p2.vaults.stable.action === "wait" && /longs ahead 43% for 1 close; enters after 3/.test(p2.vaults.stable.reason) && p2.vaults.stock.action === "stay-out" && p2.vaults.stock.exposure === 0.5 && p2.vaults.stable.exposure === 0,
    `${p2.vaults.stable.action}: ${p2.vaults.stable.reason} | ${p2.vaults.stock.action}: ${p2.vaults.stock.reason} | exposure ${p2.vaults.stable.exposure}/${p2.vaults.stock.exposure}`);

  // ---------------------------------------------------------------- day 4's gap: the stable vault enters, a user is refused
  const p4 = await waitPlan("day 4 with 3 closes of longs ahead", (p) => p.day === 4 && p.streak.long === 3, DAY * 4);
  check("plan day 4 (before the gap): the stable vault will enter, not final yet", p4.vaults.stable.action === "enter" && p4.final === false && p4.userCutoff === cutoff(4) - LEAD, `${p4.vaults.stable.action} ${p4.vaults.stable.amount}: ${p4.vaults.stable.reason}`);
  const navBefore4 = BigInt(p4.vaults.stable.navUsd);   // at day 3's close, before it enters
  await waitFor("day 4's gap", async () => (await chainNow()) >= cutoff(4) - LEAD + 1, DAY * 2);
  // the bots run once inside the gap (in the background: six of them take ~15 s); they must send nothing
  const botEnv = { KEYS_DIR: path.join(DIR, "bots"), STATE_FILE: path.join(DIR, "bot-state.json"), FAUCET_KEYPAIR: keyFile.faucet, FORCE: "1", BOT_MARGIN_SECS: "3" };
  const runBots = () => { const out = []; return new Promise((ok) => { const c = spawn("node", ["server/solana-perp/bot.mjs"], { cwd: REPO, env: { ...env, ...botEnv } }); c.stdout.on("data", (d) => out.push(d)); c.stderr.on("data", (d) => out.push(d)); c.on("exit", (code) => ok({ code, text: Buffer.concat(out).toString("utf8") })); }); };
  const botsInGap = runBots();
  let refused = "";
  try { await userDo(K.carol, (u) => u.deposit(4, 1, ONE)); refused = "accepted!"; } catch (e) { refused = errText(e); }
  check("a user's entry in the gap is refused (UserWindowClosed)", /UserWindowClosed|0x1785|6021/.test(refused), refused.slice(0, 160));
  let mRefused = "";
  try { await member(0, K.alice, (x, book) => x.deposit(K.alice.publicKey, 4, 1n * USD, 0n, book)); mRefused = "accepted!"; } catch (e) { mRefused = errText(e); }
  check("a member's deposit for day 4 in the gap is refused too (members stop with the users; it belongs to day 5 now)", /WrongDay/.test(mRefused), mRefused.slice(0, 160));
  const entry4 = await waitFor("the stable vault's entry for day 4", async () => (await vposOf(0))?.entries.find((e) => e.day === 4), LEAD);
  const pf4 = await waitPlan("day 4 final", (p) => p.day === 4 && p.final, LEAD);
  // V* from the chain, independently: others = everything but the vault's own hedge and its entry. The pool's fee shares
  // are the treasury's: the vault's own only were it the treasury (before 12-04); now the platform's, so part of "others"
  const s4 = await st(), day4 = await C.readDay(P, 4), pos4 = await vposOf(0), h4 = s4.tiers[2];
  const ownFee4 = s4.treasury === authOf(0).toBase58() && s4.feeGen === h4.gen ? s4.feeShares : 0n;
  const feeTok = ((pos4.gen === h4.gen ? pos4.shares : 0n) + ownFee4) * h4.held / h4.shares;
  const after = (i) => s4.tiers[i].held + day4.batches[i][0].depIn + day4.batches[i][1].depIn;
  const L4 = 2n * after(0) + after(1), S4 = after(2) - feeTok - entry4.dep + 2n * after(3) + 3n * after(4), T4 = L4 + S4;
  const vstar = isqrt(T4 * T4 + T4 * (L4 - S4)) - T4;
  const stv4 = await vaultOf(0), navUsd4 = await bal(new PublicKey(stv4.usdcAccount)) + entry4.dep * s4.lastValue * 1_000_000n / (100_000_000n * ONE) - stv4.owedUsdc - stv4.pendingUsdc;
  check(`stable vault enters V* = T(√(1+r)−1) = ${tok(vstar)} SPYx (r ${(Number(L4 - S4) / Number(T4) * 100).toFixed(1)}%) less the ${tok(feeTok)} it already holds in Hedge, in the gap, bought from the desk in the same transaction, fee-free (a listed vault)`,
    entry4.dep === vstar - feeTok && entry4.exempt === true, `entry ${entry4.dep} vs V* ${vstar}; stable USDC left ${usd(await bal(new PublicKey(stv4.usdcAccount)))}; NAV ≈ ${usd(navUsd4)}`);
  check("plan day 4 final: action enter, amount = the entry on-chain, others and streak as on-chain",
    pf4.vaults.stable.action === "enter" && pf4.vaults.stable.amount === entry4.dep.toString() && pf4.others.long === L4.toString() && pf4.others.short === S4.toString() && pf4.streak.long === 3 && pf4.vaults.stock.action === "stay-out",
    `amount ${pf4.vaults.stable.amount}, others ${pf4.others.long}/${pf4.others.short} vs ${L4}/${S4}`);
  const shape = (p) => ["at", "pool", "day", "userCutoff", "cutoff", "final", "value", "tiers", "others", "streak", "vaults", "forecast"].every((k) => k in p) && p.tiers.length === 5 && p.tiers.every((t) => ["i", "c", "isLong", "tokens", "queueIn", "queueOut"].every((k) => k in t) && typeof t.tokens === "string")
    && ["stable", "stock"].every((n) => ["vault", "kind", "inPool", "action", "amount", "reason", "navUsd", "exposure"].every((k) => k in p.vaults[n])) && ["long", "short", "matchedLong", "matchedShort", "fundingBpsPerDay", "payer"].every((k) => k in p.forecast);
  check("plan: every field of the interface, amounts as decimal strings", shape(pf4) && pf4.pool === P.address && pf4.cutoff === cutoff(4) && pf4.value === s4.lastValue.toString() && pf4.tiers[2].queueIn === (day4.batches[2][0].depIn + day4.batches[2][1].depIn).toString() && pf4.forecast.payer === "long",
    JSON.stringify(pf4.forecast));
  const api = await fetch(`${SITE}/api/vault-plan?s=SPY`), apiText = await api.text();
  check("/api/vault-plan serves the keeper's file as written, cached 30 s", apiText === fs.readFileSync(planFile, "utf8") && api.headers.get("cache-control") === "max-age=30", api.headers.get("cache-control"));
  const stockPos4 = await vposOf(1);
  check("never both: the stock vault requested nothing at day 4", !stockPos4 || (stockPos4.entries.length === 0 && stockPos4.shares === 0n));
  const botGap = await botsInGap;
  fs.writeFileSync(path.join(DIR, "bots-gap.log"), botGap.text);
  check("bots in the gap send no request at all (no refused transactions)", botGap.code === 0 && !/asked to|FAILED|UserWindowClosed/.test(botGap.text) && (await chainNow()) < cutoff(4) + 30, botGap.text.split("\n").filter((l) => /asked|FAILED/.test(l)).join(" | ").slice(0, 300));

  // ---------------------------------------------------------------- day 4 → 5: hedged NAV
  await waitSettled(4);
  await waitFor("the stable vault's entry booked", async () => { const p = await vposOf(0); return p && p.entries.length === 0 && p.shares > 0n; }, DAY);
  const nav = async (kind) => {
    const s = await st(), v = await vaultOf(kind), p = await vposOf(kind), t = s.tiers[v.tier];
    let sh = p && p.gen === t.gen ? p.shares : 0n; if (kind === 0 && s.treasury === authOf(0).toBase58() && s.feeGen === t.gen) sh += s.feeShares;
    const tokens = (await bal(new PublicKey(v.stockAccount))) + (t.shares > 0n ? (sh * t.held) / t.shares : 0n);
    return (await bal(new PublicKey(v.usdcAccount))) + (tokens * s.lastValue * 1_000_000n) / (100_000_000n * ONE) - v.owedUsdc - v.pendingUsdc - (v.pendingStock * s.lastValue * 1_000_000n) / (100_000_000n * ONE);
  };
  const navA = await nav(0);
  // reliability 清單外-5: it bought its hedge in the gap at the live price (day 4's close), not at day 3's, so the day's
  // move did not touch it: its NAV moved only by funding (the old desk: ≈ +0.27 % here; no fee dust since 12-04)
  check(`stable vault 0x on its entry day: NAV ${usd(navBefore4)} at day 3's close → ${usd(navA)} at day 4's (the stock +0.5 %), bought at the live price`,
    navA - navBefore4 < (navBefore4 * 5n) / 10_000n && navBefore4 - navA < (navBefore4 * 5n) / 10_000n, `moved ${(Number(navA - navBefore4) / Number(navBefore4) * 100).toFixed(4)} %`);

  // ---------------------------------------------------------------- day 5: alice withdraws 60 %; freed in the gap; paid right after the close
  const sv = await vaultOf(0), am0 = await VC.readMember(sv.address, K.alice.publicKey), unbooked = await VC.memberShares(sv, am0);
  await member(0, K.alice, (x, book) => x.syncMember(K.alice.publicKey, book));   // anyone may book her priced deposit
  const am = await VC.readMember(sv.address, K.alice.publicKey);
  check("a member's priced deposit: memberShares() before booking = sync_member's result", am0.shares === 0n && unbooked === am.shares && am.shares === 5000n * USD * 1_000_000n, `${unbooked} vs ${am.shares}`);
  const red = (am.shares * 6n) / 10n;
  await member(0, K.alice, (x, book) => x.withdraw(K.alice.publicKey, 5, red, book));
  log(`day 5: alice asked to withdraw 60 % of her stable vault shares (NAV now ${usd(navA)})`);
  const exit5 = await waitFor("the stable vault's exit for day 5", async () => (await vposOf(0))?.exits.find((x) => x.day === 5), DAY * 2);
  const pf5 = await waitPlan("day 5 final", (p) => p.day === 5 && p.final, LEAD);
  const pos5 = await vposOf(0);
  const minExit = ST.ceilDiv((pos5.shares + exit5.red) * 6n, 10n);
  check("day 5's gap: the stable vault frees at least the leavers' 60 % of its hedge (in shares, rounded up) before the close",
    exit5.red >= minExit && pf5.vaults.stable.action === "reduce" && /withdrawals due/.test(pf5.vaults.stable.reason), `exit ${exit5.red} shares ≥ ${minExit}; ${pf5.vaults.stable.reason}`);
  await waitSettled(5);
  const settledAt = Date.now();
  await waitPriced(0, 5);
  const a0 = await bal(uAta(K.alice.publicKey));
  let paid = "";
  try { await member(0, K.alice, (x, book) => x.claim(K.alice.publicKey, book)); paid = "ok"; } catch (e) { paid = errText(e); }
  const got = (await bal(uAta(K.alice.publicKey))) - a0, vd5 = (await VC.readVdays(VC.vaultAddr(P.address, 0), [5]))[0];
  check(`alice's withdrawal is paid right after the close (claim ${((Date.now() - settledAt) / 1000).toFixed(1)} s after the settlement, first try)`, paid === "ok" && got > 0n && got === vd5.usdcOut,
    `${paid.slice(0, 120)}; got ${usd(got)}, owed ${usd(vd5.usdcOut)}`);
  check("hedged: 60 % of a stable vault NAV of " + usd(navA) + " paid out ≈ 60 % (the price moved +2 %, the NAV only by funding/fees)",
    Number(got) > 0.6 * Number(navA) * 0.997 && Number(got) < 0.6 * Number(navA) * 1.003, `paid ${usd(got)} vs 60 % = ${usd((navA * 6n) / 10n)}`);
  const stv5 = await vaultOf(0);
  check("the stable vault holds no loose stock after the close (sold with it)", (await bal(new PublicKey(stv5.stockAccount))) === 0n);

  // ---------------------------------------------------------------- day 6: shorts crowd in; bots act outside the gap
  await C.send([await C.ix.credit(P, K.longA.publicKey, 1, K.longA.publicKey, [1])], [K.longA]);   // books its day-1 entry
  const lp = C.normPos(await perp.account.position.fetch(C.posPda(P.address, K.longA.publicKey, 1), "confirmed"));
  await userDo(K.longA, (u) => u.redeem(6, 1, (lp.shares * 8n) / 10n));
  await userDo(K.shortB, (u) => u.deposit(6, 3, 60n * ONE));
  log("day 6: longA exits 80 % of Long 2x, shortB adds 60 SPYx Short 1x");
  const exit6 = await waitFor("the stable vault's full exit for day 6", async () => { const p = await vposOf(0); return p?.exits.find((x) => x.day === 6) && p.shares === 0n ? p : null; }, DAY * 2);
  const pf6 = await waitPlan("day 6 final", (p) => p.day === 6 && p.final, LEAD);
  check("day 6: longs no longer ahead: the stable vault exits fully; the stock vault waits for its streak",
    pf6.vaults.stable.action === "exit" && pf6.vaults.stock.action === "wait" && /shorts ahead \d+% for 0 closes; enters after 3/.test(pf6.vaults.stock.reason), `${pf6.vaults.stable.action} | ${pf6.vaults.stock.action}: ${pf6.vaults.stock.reason}`);

  // ---------------------------------------------------------------- bots act for day 7 (in the background) while …
  await waitFor("day 6's cutoff", async () => (await chainNow()) >= cutoff(6) + 1, DAY);
  const botDone = runBots();

  // ---------------------------------------------------------------- … someone claims the vault's exit behind its back
  fs.writeFileSync(pauseFile, "");
  await waitFor("keeper paused", async () => fs.existsSync(pausedFile), 90);
  await waitSettled(6);
  const auth0 = authOf(0), stray = getAssociatedTokenAddressSync(mint, auth0, true, T22);
  await C.send([createAssociatedTokenAccountIdempotentInstruction(K.mallory.publicKey, stray, auth0, mint, T22),
    await perp.methods.claim(new BN(6)).accountsPartial({ pool, position: C.posPda(P.address, auth0, 2), settledDay: C.dayPda(P.address, 6), vault: perpVault, mint, ownerToken: stray, tokenProgram: T22 }).instruction()], [K.mallory]);
  const strayBal = await bal(stray), v6 = await vaultOf(0);
  check("a stranger claims the stable vault's filled exit into another account of its Authority", strayBal > 0n && v6.pexits.length === 1, `${tok(strayBal)} SPYx in ${stray.toBase58().slice(0, 8)}…, mirror ${v6.pexits.length}`);
  fs.rmSync(pauseFile);
  await waitFor("the keeper sweeps and resolves it", async () => { const v = await vaultOf(0); return v.pexits.length === 0 && (await bal(stray)) === 0n && (await bal(new PublicKey(v.stockAccount))) === 0n; }, 60);
  const klog = fs.readFileSync(path.join(DIR, "keeper.log"), "utf8");
  check("the keeper swept the stray tokens back (one listing of the Authority's accounts), resolved the exit and sold them", /swept .* back into the vault/.test(klog) && /resolved its exit\(s\) of day 6/.test(klog), "");
  const stv6 = await vaultOf(0);
  check("the stable vault is all USDC again; its books are whole (NAV ≈ what alice's 40 % is worth)", stv6.pendingStock === 0n && Number(await nav(0)) > 0.4 * Number(navA) * 0.99, `NAV ${usd(await nav(0))}`);

  const { code: botCode, text: botText } = await botDone;
  fs.writeFileSync(path.join(DIR, "bots-day7.log"), botText);
  check("bots outside the gap: enter the pool and hold small vault deposits (ours, labelled)", botCode === 0 && (botText.match(/asked to enter|asked to exit/g) ?? []).length >= 5 && /deposit \$\d+ into the (stable|stock) vault/.test(botText) && !/FAILED/.test(botText),
    botText.split("\n").filter((l) => /vault|FAILED/.test(l)).join(" | ").slice(0, 400));

  // ---------------------------------------------------------------- days 7–9: shorts ahead for 3 closes → the stock vault enters
  const p9 = await waitPlan("day 9 with 3 closes of shorts ahead", (p) => p.day === 9 && p.streak.short === 3, DAY * 5);
  check("plan day 9: the stock vault will enter Long 2x; the stable vault stays out", p9.vaults.stock.action === "enter" && ["stay-out", "wait"].includes(p9.vaults.stable.action), `${p9.vaults.stock.action} ${tok(p9.vaults.stock.amount)}: ${p9.vaults.stock.reason}`);
  const entry9 = await waitFor("the stock vault's entry for day 9", async () => (await vposOf(1))?.entries.find((e) => e.day === 9), DAY * 2);
  const pf9 = await waitPlan("day 9 final", (p) => p.day === 9 && p.final, LEAD);
  const sv9 = await vaultOf(1), s9 = await st(), sp9 = await vposOf(0);
  const usdc9 = await bal(new PublicKey(sv9.usdcAccount)) - sv9.pendingUsdc - sv9.owedUsdc;
  const worth9 = (entry9.dep * s9.lastValue * 1_000_000n) / (100_000_000n * ONE);
  check("stock vault enters Long 2x when shorts are crowded, within its 1x (Long 2x tokens worth ≤ its own USDC)", entry9.dep > 0n && worth9 <= usdc9 && pf9.vaults.stock.amount === entry9.dep.toString(), `entry ${tok(entry9.dep)} worth ${usd(worth9)} ≤ USDC ${usd(usdc9)}`);
  // its own Hedge only (plus the fee shares, were it the treasury): the pool's fee shares are the platform's
  const h9 = s9.tiers[2], ownFee9 = s9.treasury === authOf(0).toBase58() && s9.feeGen === h9.gen ? s9.feeShares : 0n;
  const dust9 = ((sp9.gen === h9.gen ? sp9.shares : 0n) + ownFee9) * h9.held / h9.shares, nav9 = await nav(0);
  check("never both in: while the stock vault enters, the stable vault holds at most dust in the pool (< 1 % of its NAV), requests nothing",
    sp9.entries.length === 0 && (dust9 * s9.lastValue * 1_000_000n) / (100_000_000n * ONE) * 100n < nav9 && !["enter", "top-up"].includes(pf9.vaults.stable.action), `in the pool ${tok(dust9)} SPYx, NAV ${usd(nav9)}, ${pf9.vaults.stable.action}`);
  await waitSettled(9);
  await waitFor("the stock vault's entry booked", async () => { const p = await vposOf(1); return p && p.entries.length === 0 && p.shares > 0n; }, DAY);
  const p10 = await waitPlan("day 10", (p) => p.day === 10 && p.vaults.stock.inPool !== "0", DAY);
  check("plan day 10: the stock vault holds, about 1x the stock", ["hold", "top-up", "reduce"].includes(p10.vaults.stock.action) && p10.vaults.stock.exposure > 0.9 && p10.vaults.stock.exposure < 1.1, `${p10.vaults.stock.action}, exposure ${p10.vaults.stock.exposure}`);

  // ---------------------------------------------------------------- a gift is not money of the vault (audit F-A)
  // USDC sent straight to the stable vault's account: its books ignore it, so neither its NAV (the keeper's plan, the
  // program's) nor anyone's share price moves; only the admin's top_up adds to the books
  const stvG = await vaultOf(0), giftAta = uAta(K.mallory.publicKey);
  const navG0 = BigInt(plan().vaults.stable.navUsd);
  await C.send([createAssociatedTokenAccountIdempotentInstruction(K.mallory.publicKey, giftAta, K.mallory.publicKey, usdcMint, TCL), createMintToInstruction(usdcMint, giftAta, K.faucet.publicKey, 1000n * USD, [], TCL),
    createTransferInstruction(giftAta, new PublicKey(stvG.usdcAccount), K.mallory.publicKey, 1000n * USD, [], TCL)], [K.mallory, K.faucet]);
  const giftAt = await chainNow();
  const pG = await waitPlan("a plan after the gift", (p) => p.at > giftAt + 2, DAY);
  const stvG1 = await vaultOf(0), balG = await bal(new PublicKey(stvG1.usdcAccount));
  check("a gift of $1,000 into the stable vault's USDC account is not counted: its books, its NAV and the plan ignore it",
    balG - stvG1.usdcLedger >= 1000n * USD && BigInt(pG.vaults.stable.navUsd) - navG0 < 10n * USD && navG0 - BigInt(pG.vaults.stable.navUsd) < 10n * USD,
    `balance ${usd(balG)}, ledger ${usd(stvG1.usdcLedger)}, plan NAV ${usd(navG0)} → ${usd(BigInt(pG.vaults.stable.navUsd))}`);

  // ---------------------------------------------------------------- the site's indexes and the keeper's history
  const getJson = async (p) => (await fetch(`${SITE}${p}`)).json();
  const auth0s = authOf(0).toBase58();
  const act0 = await waitFor("the stable vault's perp requests in the index", async () => { const a = await getJson(`/api/activity/${auth0s}`); return a.rows.some((r) => r.ev === "RedeemRequested" && r.day === 6) ? a : null; }, 30).catch(() => null);
  check("/api/activity of the stable vault's Authority lists its own perp entries and exits (emitted inside the vault program's CPI)",
    act0 && act0.rows.some((r) => r.ev === "DepositRequested" && r.day === 4 && r.amount === entry4.dep.toString()) && act0.rows.some((r) => r.ev === "RedeemRequested" && r.day === 5),
    act0 ? act0.rows.map((r) => `${r.ev}@${r.day}`).join(",") : "not indexed");
  const va = await getJson(`/api/vault-activity/${K.alice.publicKey.toBase58()}`);
  check("/api/vault-activity: alice's deposit, withdrawal request, booking and claim", ["Deposited", "WithdrawRequested", "MemberSynced", "Claimed"].every((e) => va.rows.some((r) => r.ev === e && r.kind === 0)) && va.rows.find((r) => r.ev === "Claimed").usdc === got.toString(),
    va.rows.map((r) => `${r.ev}${r.day ? "@" + r.day : ""}`).join(","));
  const ve = await getJson("/api/vault-events?s=SPY&kind=0"), vs = await getJson("/api/vault-events?s=SPY&kind=1");
  check("/api/vault-events: the vaults' closes, trades and perp actions", ["DayClosed", "DayPriced", "Traded", "PerpEntered", "PerpExitRequested", "PerpClaimed", "Swept", "ExitResolved"].every((e) => ve.rows.some((r) => r.ev === e)) && ["DayClosed", "Traded", "PerpEntered"].every((e) => vs.rows.some((r) => r.ev === e)),
    `stable: ${[...new Set(ve.rows.map((r) => r.ev))].join(",")} | stock: ${[...new Set(vs.rows.map((r) => r.ev))].join(",")}`);
  const hist = await waitFor("the history of day 10 (the stock vault's first close in Long 2x)", async () => { const h = await getJson("/api/vault-history?s=SPY"); return h.closes.some((c) => c.day === 10) ? h : null; }, DAY * 3), hd = (d) => hist.closes.find((c) => c.day === d);
  check("/api/vault-history: per close, the stable vault's funding while hedged with longs crowded (day 5), and no fees at day 6 (they are the platform's: a listed vault collects none)",
    hd(5)?.vaults.stable && BigInt(hd(5).vaults.stable.fundingTokens) > 0n && BigInt(hd(5).vaults.stable.fundingUsd) > 0n && hd(6)?.vaults.stable && hd(6).vaults.stable.feeTokens === "0" && hd(9)?.vaults.stock,
    JSON.stringify([hd(5)?.vaults.stable, hd(6)?.vaults.stable]).slice(0, 400));
  check("/api/vault-history: the stock vault in Long 2x (filled at day 9) earns funding from the crowded shorts at day 10", hd(10)?.vaults.stock && BigInt(hd(10).vaults.stock.inPool) > 0n && BigInt(hd(10).vaults.stock.fundingTokens) > 0n && hd(10).vaults.stock.feeTokens === "0", JSON.stringify(hd(10)?.vaults.stock));

  // ---------------------------------------------------------------- the vault page in a browser, against the real keeper
  // puppeteer is not a dependency of the repo (it downloads a Chrome): `npm i --no-save puppeteer`, or PUPPETEER_FROM=<a file in a project that has it>
  const puppeteer = createRequire(process.env.PUPPETEER_FROM || process.env.SHAREPOT_PUPPETEER_FROM || import.meta.url)("puppeteer");
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });
  const errors = [];
  for (const [w, lang] of [[1280, "en"], [375, "zh-TW"]]) {
    const pg = await browser.newPage();
    await pg.setViewport({ width: w, height: 900 });
    pg.on("console", (m) => { if (m.type() === "error") errors.push(`${lang}: ${m.text()}`); });
    pg.on("pageerror", (e) => errors.push(`${lang}: ${e.message}`));
    const resp = await pg.goto(`${SITE}/vault?lang=${lang}`, { waitUntil: "networkidle2" });
    await sleep(4000);
    const text = await pg.evaluate(() => document.body.innerText);
    const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
    fs.mkdirSync(path.join(DIR, "shots"), { recursive: true });
    await pg.screenshot({ path: path.join(DIR, "shots", `vault-${lang}-${w}.png`), fullPage: true });
    fs.writeFileSync(path.join(DIR, "shots", `vault-${lang}-${w}.txt`), text);
    check(`/vault ${lang} ${w}px: loads with the real keeper running, fits the width`, resp.status() === 200 && text.length > 300 && sw <= w, `${text.length} chars, scrollWidth ${sw}: ${text.replace(/\s+/g, " ").slice(0, 240)}`);
    await pg.close();
  }
  await browser.close();
  check("/vault: no console errors", errors.filter((e) => !/favicon/.test(e)).length === 0, errors.slice(0, 4).join(" | ").slice(0, 400));

  // ---------------------------------------------------------------- the keeper's own record, its host and the site's
  const kl = fs.readFileSync(path.join(DIR, "keeper.log"), "utf8").split("\n");
  const failed = kl.filter((l) => /FAILED/.test(l));
  check("keeper: no failed run (and every publish to the site went through)", failed.length === 0, failed.slice(0, 3).join(" | ").slice(0, 400));
  const streaks = JSON.parse(fs.readFileSync(path.join(keeperDir, "vault-streaks.json"), "utf8"));
  const siteDir = path.join(DIR, "data", "perp", "solana-localnet", P.address), vfiles = (d) => fs.readdirSync(d).filter((f) => /^vault-[a-z]+\.json$/.test(f)).sort().join(",");
  check("the keeper keeps its streaks, gap record and in-flight sends on its own host and publishes the plan, the history and its status to the site's",
    streaks.pool === P.address && streaks.short >= 3 && vfiles(keeperDir) === "vault-gap.json,vault-history.json,vault-inflight.json,vault-plan.json,vault-status.json,vault-streaks.json" && vfiles(siteDir) === "vault-history.json,vault-plan.json,vault-status.json"
    && fs.readFileSync(path.join(siteDir, "vault-history.json"), "utf8") === fs.readFileSync(path.join(keeperDir, "vault-history.json"), "utf8"), `${vfiles(keeperDir)} | ${vfiles(siteDir)}`);
  const hk = await getJson("/api/health");
  check("/api/health: the keeper is fresh, its last gap is recorded, ok", hk.ok === true && hk.vaultKeeper.length === 1 && hk.vaultKeeper[0].stale === false && hk.vaultKeeper[0].ageSecs < 60 && ["done", "none"].includes(hk.vaultKeeper[0].lastGap?.result) && hk.vaultKeeper[0].keeperSol > 1,
    JSON.stringify(hk.vaultKeeper).slice(0, 400));
  const gapRec = JSON.parse(fs.readFileSync(path.join(keeperDir, "vault-gap.json"), "utf8"));
  const bad = keeperAlerts().filter((t) => !/claimed outside the vault/.test(t));
  check("the keeper raised no alert but the expected one (the exit claimed behind its back): no missed gap, no failure, no stale publish", bad.length === 0 && keeperAlerts().length >= 1 && !/missed/.test(JSON.stringify(gapRec)), bad.slice(0, 4).join(" | ").slice(0, 400));
  const entrySig = ve.rows.find((r) => r.ev === "PerpEntered")?.tx, entryTx = entrySig && await conn.getTransaction(entrySig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const progs = entryTx ? entryTx.transaction.message.compiledInstructions.map((i) => entryTx.transaction.message.staticAccountKeys[i.programIdIndex].toBase58()) : [];
  check("the keeper's transactions carry a compute-unit price (priority fee)", progs[0] === "ComputeBudget111111111111111111111111111111", progs.join(","));

  // ---------------------------------------------------------------- the desk's top-ups by the root side (R3-5)
  const deskStock = async () => bal(sAta(K.desk.publicKey));
  const s0d = await deskStock(), minStock = Number(s0d / ONE) + 50;
  const restockRun = () => spawnSync("node", ["server/solana-vault/desk-restock.mjs"], { cwd: REPO, encoding: "utf8", env: { ...env, FAUCET_KEYPAIR: keyFile.faucet, VAULT_DESK_KEY_FILE: keyFile.desk, RESTOCK_STATE: path.join(DIR, "desk-restock-check.json"), DESK_MIN_STOCK: String(minStock) } });
  const rs1 = restockRun(), s1d = await deskStock(), rs2 = restockRun();
  check("desk-restock: below DESK_MIN_STOCK the desk is topped up to twice it from the faucet key; at it, nothing to do",
    rs1.status === 0 && /desk topped up: stock \+/.test(rs1.stdout) && s1d === 2n * BigInt(minStock) * ONE && rs2.status === 0 && /desk stocked/.test(rs2.stdout), `${rs1.stdout.trim()} | ${rs2.stdout.trim()} | ${tok(s0d)} → ${tok(s1d)}`);
  const rlog = fs.readFileSync(path.join(DIR, "restock.log"), "utf8");
  check("the keeper ran without the faucet key; the desk's top-ups ran beside it without a failure", !/FAILED/.test(rlog) && /desk stocked/.test(rlog), rlog.split("\n").filter((l) => /FAILED/.test(l)).slice(0, 2).join(" | "));

  // ---------------------------------------------------------------- the platform's seed deposit (fix review R-9)
  const seedFile = save(path.join(DIR, "keys", "seed.json"), Keypair.generate());
  const seedRun = (yes) => spawnSync("node", ["scripts/solana-vault-init.mjs", "seed", "--seed-key", seedFile, "--faucet-key", keyFile.faucet, "--usdc", "1000", ...(yes ? ["--yes"] : [])], { cwd: REPO, env, encoding: "utf8" });
  await waitFor("a member window", async () => { const s = await st(), now = await chainNow(), c = await C.currentDay(P, s, now); return c && now < c.cutoff - LEAD - 8; }, DAY * 2);
  const sd = seedRun(false), sy = seedRun(true), sa = seedRun(false);
  fs.writeFileSync(path.join(DIR, "seed.log"), [sd, sy, sa].map((r) => r.stdout + r.stderr).join("\n-----\n"));
  const seedPk = load(seedFile).publicKey, sm = await Promise.all([0, 1].map(async (k) => VC.readMember((await vaultOf(k)).address, seedPk)));
  check("seed: a dry run sends nothing; --yes deposits $1,000 into each vault; a second run finds both done",
    sd.status === 0 && (sd.stdout.match(/would deposit \$1000/g) ?? []).length === 2 && sy.status === 0 && (sy.stdout.match(/sent: /g) ?? []).length === 2 && sa.status === 0 && (sa.stdout.match(/: done/g) ?? []).length === 2
    && sm.every((m) => m && m.depUsdc === 1000n * USD), (sd.stdout + sy.stdout + sa.stdout + sy.stderr).replace(/\s+/g, " ").slice(-400));

  console.log(JSON.stringify({ passed: results.filter((r) => r.ok).length, failed: failures, results }, null, 1));
  fs.writeFileSync(path.join(DIR, "results.json"), JSON.stringify(results, null, 1));
  process.exitCode = failures ? 1 : 0;
}
main().catch((e) => { console.error("E2E FAILED:", e?.stack ?? e); process.exitCode = 2; }).finally(() => cleanup());
