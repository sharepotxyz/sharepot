// End-to-end run of SharePot Perp on Solana on a local validator (started by scripts/solana-perp-e2e.sh). See that file.
// Every number checked on screen is computed here independently with the program's integer arithmetic (a port of
// engine.rs process/shift/fund) from the chain state before each close, and compared with the chain after it.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, ExtensionType, AccountState, getMintLen, createInitializeMintInstruction, createInitializeMetadataPointerInstruction,
  createInitializePermanentDelegateInstruction, createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction, createInitializeTransferHookInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";

// puppeteer is not a dependency of the repo (it downloads a Chrome): `npm i --no-save puppeteer`, or PUPPETEER_FROM=<a file in a project that has it>
const puppeteer = createRequire(process.env.PUPPETEER_FROM || process.env.SHAREPOT_PUPPETEER_FROM || import.meta.url)("puppeteer");
const { BN, AnchorProvider, Program, Wallet } = anchor;
const DIR = process.env.E2E_DIR, RPC = process.env.E2E_RPC, PORT = Number(process.env.E2E_PORT), REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SITE = `http://127.0.0.1:${PORT}`;
const DAY = 90, DAY1_IN = 150, DISPUTE = 20, FUNDING_BPS = 10;
const ONE = 100_000_000n;
const conn = new Connection(RPC, "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(), log = (...a) => console.log(`[e2e +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const results = []; let failures = 0;
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); if (!ok) failures++; log(ok ? "PASS" : "FAIL", name, detail); };
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const save = (f, kp) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 }); return f; };
const chainNow = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed")).data.readBigInt64LE(32));
const addDays = (date, n) => new Date(Date.parse(date + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const children = [];
function cleanup() { for (const c of children) { try { process.kill(-c.pid, "SIGTERM"); } catch {} } }
process.on("exit", cleanup); process.on("SIGINT", () => { cleanup(); process.exit(130); }); process.on("SIGTERM", () => { cleanup(); process.exit(143); });

// ---------------------------------------------------------------- program arithmetic (port of engine.rs, display-independent)
const md = (a, b, c) => (a * b) / c;
function settle(tiers, v, prev, fundingBps) {
  const x = tiers.map((t) => BigInt(t.c) * t.held), held = tiers.map((t) => t.held);
  let el = 0n, es = 0n; tiers.forEach((t, i) => { if (t.isLong) el += x[i]; else es += x[i]; });
  const m = el < es ? el : es;
  const shift = (payersLong, a, b, c, d, eRecv) => {
    let paid = 0n;
    tiers.forEach((t, i) => { if (t.isLong !== payersLong || x[i] === 0n) return; let p = md(md(x[i], a, b), c, d); if (p > held[i]) p = held[i]; held[i] -= p; paid += p; });
    if (paid === 0n) return;
    tiers.forEach((t, i) => { if (t.isLong === payersLong || x[i] === 0n) return; held[i] += md(paid, x[i], eRecv); });
  };
  if (m !== 0n && prev !== 0n) {
    if (v > prev) shift(false, m, es, v - prev, v, el); else if (v < prev) shift(true, m, el, prev - v, v, es);
    if (fundingBps && el !== es) {
      const longsPay = el > es, imb = longsPay ? el - es : es - el;
      let total = md(md(BigInt(fundingBps) * imb, m, 10_000n * (el + es)), prev, v); if (total > m) total = m;
      if (total !== 0n) { if (longsPay) shift(true, total, el, 1n, 1n, es); else shift(false, total, es, 1n, 1n, el); }
    }
  }
  return held;
}
const tokStr = (raw) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 4 });
const usdStr = (v) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function main() {
  // ---------------------------------------------------------------- keys, mint, pool
  const admin = load(process.env.E2E_ADMIN);
  const K = {}; for (const n of ["operator", "guardian", "treasury", "faucet", "sam", "browser"]) K[n] = Keypair.generate();
  const keyFile = Object.fromEntries(Object.entries(K).map(([n, k]) => [n, save(path.join(DIR, "keys", `${n}.json`), k)]));
  const bots = Array.from({ length: 6 }, (_, i) => { const k = Keypair.generate(); save(path.join(DIR, "bots", `bot-${i}.json`), k); return k; });
  for (const k of [K.operator, K.guardian, K.treasury, K.faucet, K.sam]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 50 * LAMPORTS_PER_SOL), "confirmed");
  const provider = new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8"));
  const program = new Program(idl, provider);
  const m = Keypair.generate(), exts = [ExtensionType.MetadataPointer, ExtensionType.PermanentDelegate, ExtensionType.DefaultAccountState, ExtensionType.ScaledUiAmountConfig, ExtensionType.PausableConfig, ExtensionType.TransferHook];
  const len = getMintLen(exts);
  await provider.sendAndConfirm(new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
    createInitializeMetadataPointerInstruction(m.publicKey, admin.publicKey, m.publicKey, T22), createInitializePermanentDelegateInstruction(m.publicKey, admin.publicKey, T22),
    createInitializeDefaultAccountStateInstruction(m.publicKey, AccountState.Initialized, T22), createInitializeScaledUiAmountConfigInstruction(m.publicKey, admin.publicKey, 1, T22),
    createInitializePausableConfigInstruction(m.publicKey, admin.publicKey, T22), createInitializeTransferHookInstruction(m.publicKey, admin.publicKey, PublicKey.default, T22),
    createInitializeMintInstruction(m.publicKey, 8, admin.publicKey, admin.publicKey, T22)), [m]);
  const mint = m.publicKey, ata = (owner) => getAssociatedTokenAddressSync(mint, owner, false, T22);
  const mintTx = new Transaction();
  for (const [k, n] of [[K.faucet, 1_000_000n], [K.treasury, 1_000n], [K.sam, 50n]]) mintTx.add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(k.publicKey), k.publicKey, mint, T22), createMintToInstruction(mint, ata(k.publicKey), admin.publicKey, n * ONE, [], T22));
  await provider.sendAndConfirm(mintTx);
  const id = new BN(1);
  const pool = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id.toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const vault = PublicKey.findProgramAddressSync([Buffer.from("vault"), pool.toBuffer()], program.programId)[0];
  await program.methods.initPool({ id, operator: K.operator.publicKey, guardian: K.guardian.publicKey, treasury: K.treasury.publicKey, feeBps: 0, fundingBps: FUNDING_BPS, disputeWindowSecs: new BN(DISPUTE), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 })
    .accountsPartial({ pool, vault, mint, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
  const perpsFile = path.join(DIR, "perps.json");
  fs.writeFileSync(perpsFile, JSON.stringify({ localnet: { name: "Local validator", cluster: "localnet", rpc: RPC, mainnetRpc: "http://127.0.0.1:1", programId: program.programId.toBase58(), test: true,
    pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: pool.toBase58() }], demoWallets: bots.map((b) => b.publicKey.toBase58()) } }, null, 1));
  log(`pool ${pool.toBase58()} mint ${mint.toBase58()}`);

  // ---------------------------------------------------------------- build the site against this network
  const env = { ...process.env, SOLANA_PERPS_FILE: perpsFile, SOLANA_PERP_NET: "localnet", CLUSTER_RPC: RPC, TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(DIR, "notify.json") };
  const b = spawnSync("bash", ["scripts/build-solana-perp.sh"], { cwd: REPO, env: { ...env, VITE_PERP_LOCK_SECS: "15", VITE_SPERP_RPC: RPC, VITE_OUT_DIR: "dist-solana-perp-e2e" }, stdio: "inherit" });
  if (b.status !== 0) throw new Error("site build failed");

  // ---------------------------------------------------------------- fake calendar and closes (operator: A, verifier: B)
  const cutoff1 = (await chainNow()) + DAY1_IN, start = cutoff1 - DAY, base = "2030-01-01";
  // day 6 has no close in either source (audit F007): it is held, outlives its skip deadline and is rescued by the admin
  const closes = { 1: 100, 2: 105, 3: 99.75, 4: 101, 5: 102, 7: 101, 8: 102 };
  const fake = (over = {}) => ({ start, daySecs: DAY, base, closes: Object.fromEntries(Object.entries({ ...closes, ...over }).map(([i, c]) => [addDays(base, Number(i)), c])) });
  const fakeA = path.join(DIR, "fake-operator.json"), fakeB = path.join(DIR, "fake-verifier.json");
  fs.writeFileSync(fakeA, JSON.stringify(fake({ 4: 101.5 })));   // day 4: the operator's source is wrong on purpose
  fs.writeFileSync(fakeB, JSON.stringify(fake()));
  const cutoff = (d) => start + d * DAY;

  // ---------------------------------------------------------------- the processes
  const run = (name, cmd, extra) => { const out = fs.openSync(path.join(DIR, `${name}.log`), "a"); const c = spawn("bash", ["-c", cmd], { cwd: REPO, env: { ...env, ...extra }, stdio: ["ignore", out, out], detached: true }); children.push(c); return c; };
  run("site", "exec node server/solana-perp/site.mjs", { PORT: String(PORT), STATIC_DIR: path.join(REPO, "web/dist-solana-perp-e2e"), DATA_DIR: path.join(DIR, "data"), FAUCET_KEYPAIR: keyFile.faucet, FAUCET_TOKENS: "20", SYNC_SECS: "3", SOLANA_PERP_FAKE_FILE: fakeA });
  run("job", "while true; do node server/solana-perp/perp.mjs; sleep 3; done", { SOLANA_PERP_OPERATOR_KEY_FILE: keyFile.operator, SOLANA_PERP_FAKE_FILE: fakeA, PERP_PROPOSE_DELAY_SECS: "1", PERP_AHEAD_DAYS: "4", DATA_DIR: path.join(DIR, "data") });
  run("verify", "while true; do node server/solana-perp/perp.mjs verify; sleep 2; done", { PERP_GUARDIAN_KEY_FILE: keyFile.guardian, SOLANA_PERP_FAKE_FILE: fakeB, DATA_DIR: path.join(DIR, "verify-data") });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${SITE}/api/health`)).ok) break; } catch {} await sleep(1000); }

  process.env.SOLANA_PERPS_FILE = perpsFile; process.env.SOLANA_PERP_NET = "localnet"; process.env.CLUSTER_RPC = RPC;
  const C = await import("../server/solana-perp/chain.mjs");
  const P = C.POOLS[0];
  const st = () => C.readPool(P);
  const waitFor = async (what, fn, secs) => { for (let i = 0; i < secs; i++) { const v = await fn(); if (v) return v; await sleep(1000); } throw new Error(`timed out waiting for ${what}`); };
  const waitSettled = (d) => waitFor(`day ${d} settled`, async () => (await st()).lastSettled >= d, DAY * 3);
  await waitFor("day 1 scheduled", async () => (await st()).lastScheduled >= 1, 60);

  // the platform's hedge (the treasury) and a scripted Short 1x, both for day 1
  for (const [who, tier, amount] of [[K.treasury, 2, 100n], [K.sam, 3, 5n]]) {
    const s = await st(), now = await chainNow(), cur = await C.currentDay(P, s, now), u = await C.userIxs(P, who.publicKey, s);
    await C.send([await u.deposit(cur.day, tier, amount * ONE)], [who]);
  }
  log("treasury 100 SPYx hedge, sam 5 SPYx short 1x requested for day 1");

  // ---------------------------------------------------------------- the browser
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });
  const errors = [];
  const newPage = async (width = 1280, height = 900) => {
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    await page.evaluateOnNewDocument((sk) => { localStorage.setItem("sharepot.sperp.devwallet", sk); localStorage.setItem("sharepot.perp.wallet", "Test wallet (browser)"); }, JSON.stringify(Array.from(K.browser.secretKey)));
    page.on("console", (msg) => { if (msg.type() === "error") errors.push(`${page.url()}: ${msg.text()}`); });
    page.on("pageerror", (e) => errors.push(`${page.url()}: ${e.message}`));
    return page;
  };
  const shot = async (page, name) => { fs.mkdirSync(path.join(DIR, "shots"), { recursive: true }); await page.screenshot({ path: path.join(DIR, "shots", `${name}.png`), fullPage: true }); };
  const textOf = (page, sel) => page.$eval(sel, (e) => e.textContent).catch(() => "");
  const waitText = (page, sel, re, secs = 60) => waitFor(`${sel} ~ ${re}`, async () => { const t = await page.$$eval(sel, (els) => els.map((e) => e.textContent).join(" | ")).catch(() => ""); return re.test(t) ? t : null; }, secs);
  const page = await newPage();
  const W = K.browser.publicKey, bal = async () => { try { return BigInt((await conn.getTokenAccountBalance(ata(W), "confirmed")).value.amount); } catch { return 0n; } };

  // A. faucet
  await page.goto(`${SITE}/faucet`, { waitUntil: "networkidle2" });
  await waitFor("faucet button", () => page.$eval("#pclaim", (e) => !e.disabled).catch(() => false), 30);
  await page.click("#pclaim");
  await waitText(page, ".pmsg", /Sent you/, 60);
  check("faucet: one claim gives SOL and 20 SPYx", (await bal()) === 20n * ONE && (await conn.getBalance(W)) > 0, `balance ${tokStr(await bal())} SPYx, ${(await conn.getBalance(W)) / 1e9} SOL`);
  await shot(page, "1-faucet");

  // B. enter Long 2x with 10 SPYx for day 1
  await page.goto(`${SITE}/`, { waitUntil: "networkidle2" });
  await waitFor("order form", () => page.$("#penter"), 30);
  await page.click('button[data-tier="1"]');
  await page.type("#pamount", "10");
  await waitFor("enter enabled", () => page.$eval("#penter", (e) => !e.disabled).catch(() => false), 30);
  await page.click("#penter");
  const sent = await waitText(page, ".pord .pmsg", /Request sent|went wrong/, 90);
  check("enter Long 2x 10 SPYx from the browser", /Request sent/.test(sent), sent.slice(0, 160));
  await shot(page, "2-entered");

  // C. day 1 settles at 100: the position is 10 SPYx ≈ $1,000.00
  await waitSettled(1);
  const s1 = await st();
  await page.reload({ waitUntil: "networkidle2" });
  const v1 = await waitText(page, ".pposv b", /SPYx/, 60);
  check("day 1 (close $100): position shows 10 SPYx ≈ $1,000.00", v1.includes("10 SPYx ≈ $1,000.00"), v1);
  await shot(page, "3-day1");

  // D. the preview of a Short 1x entry: too few longs, so it acts long — say so, with the number
  await page.click('button[data-tier="3"]');
  await page.type("#pamount", "1");
  const L = s1.tiers.reduce((a, t) => a + (t.isLong ? t.c * Number(t.held) : 0), 0), S = s1.tiers.reduce((a, t) => a + (!t.isLong ? t.c * (Number(t.held) + (t.i === 3 ? 1e8 : 0)) : 0), 0);
  const k = 1 - 2 * (Math.min(L, S) / S);
  const acts = await waitText(page, ".pacts", /acts like holding/, 20);
  check("Short 1x preview: 'acts like holding SPY' with the fill-based multiple", acts.includes(`you +${k.toFixed(2)}%`), `expected +${k.toFixed(2)}%: ${acts.slice(0, 200)}`);
  const fillTxt = await page.$$eval(".pmk", (els) => els.map((e) => e.textContent).join(" "));
  await shot(page, "4-short-preview");
  await page.evaluate(() => { const i = document.getElementById("pamount"); i.value = ""; i.dispatchEvent(new Event("input")); });

  // E. day 2 settles at 105: compare chain and screen with the program's arithmetic
  const before2 = (await st()).tiers;
  await waitSettled(2);
  const after2 = (await st()).tiers, exp2 = settle(before2, 105n * ONE, 100n * ONE, FUNDING_BPS);
  check("day 2 (close $105): the chain moved exactly as the program's arithmetic says", after2.every((t, i) => t.held === exp2[i]), `held ${after2.map((t) => t.held).join(",")} vs ${exp2.join(",")}`);
  const noFunding = settle(before2, 105n * ONE, 100n * ONE, 0);
  const want2 = `${tokStr(exp2[1])} SPYx ≈ ${usdStr((Number(exp2[1]) / 1e8) * 105)}`;
  await page.reload({ waitUntil: "networkidle2" });
  const v2 = await waitText(page, ".pposv b", /SPYx/, 60);
  check(`day 2: Long 2x shows ${want2} (DESIGN ex.1 $1,100 = ${usdStr((Number(noFunding[1]) / 1e8) * 105)} before funding, + ${usdStr((Number(exp2[1] - noFunding[1]) / 1e8) * 105)} funding paid by the crowded short side)`, v2.includes(want2), v2);
  check("pool card shows the funding rate and the fill", /0\.0\d\d% a day|funding/i.test(fillTxt), fillTxt.slice(0, 200));
  await shot(page, "5-day2");

  // F. exit all of Long 2x at day 3's close
  await waitFor("exit-all button", () => page.$('button[data-exitall="1"]'), 30);
  await page.click('button[data-exitall="1"]');
  const ex = await waitText(page, ".ppos .pmsg", /Exit requested|went wrong/, 90);
  check("exit-all requested from the browser", /Exit requested/.test(ex), ex.slice(0, 160));

  // G. day 3 settles at 99.75: withdraw exactly what the arithmetic says
  const before3 = (await st()).tiers;
  await waitSettled(3);
  const exp3 = settle(before3, 9_975_000_000n, 105n * ONE, FUNDING_BPS);
  await page.reload({ waitUntil: "networkidle2" });
  const ready = await waitText(page, ".pready", /Ready to withdraw/, 60);
  check(`day 3 (close $99.75): exit ready for ${tokStr(exp3[1])} SPYx (≈ ${usdStr((Number(exp3[1]) / 1e8) * 99.75)}; DESIGN ex.1 $990 before funding = ${usdStr((Number(settle(before3, 9_975_000_000n, 105n * ONE, 0)[1]) / 1e8) * 99.75)})`, ready.includes(`${tokStr(exp3[1])} SPYx`), ready);
  const balBefore = await bal();
  await page.click("button[data-claim]");
  const wd = await waitText(page, ".ppos .pmsg", /Withdrawn|went wrong/, 90);
  const got = (await bal()) - balBefore;
  check("withdraw: the wallet receives exactly the exit's tokens", got === exp3[1], `received ${got}, expected ${exp3[1]} (${wd.slice(0, 120)})`);
  await shot(page, "6-withdrawn");

  // H. day 4: the operator's source is wrong; the verifier (guardian key) must reject it, then the right close settles
  const rejected = await waitFor("verifier reject of day 4", async () => /day 4 [^\n]*MISMATCH[^\n]*rejected/.test(fs.readFileSync(path.join(DIR, "verify.log"), "utf8")), DAY * 3).catch(() => false);
  check("verifier rejects a wrong day-4 proposal with the guardian key", !!rejected);
  fs.writeFileSync(fakeA, JSON.stringify(fake()));
  // bots act for the open day meanwhile (they are ours; the site labels them)
  const botEnv = { KEYS_DIR: path.join(DIR, "bots"), STATE_FILE: path.join(DIR, "bot-state.json"), FAUCET_KEYPAIR: keyFile.faucet, FORCE: "1", BOT_MARGIN_SECS: "10" };
  const bot1 = spawnSync("node", ["server/solana-perp/bot.mjs"], { cwd: REPO, env: { ...env, ...botEnv }, encoding: "utf8" });
  const entries = (bot1.stdout.match(/asked to enter/g) ?? []).length;
  check("bots: six demo wallets topped up and entered", bot1.status === 0 && entries >= 5, `${entries} entries; ${bot1.stdout.split("\n").filter((l) => /FAILED|not enough/.test(l)).join(" | ").slice(0, 300)}`);
  await waitSettled(4);
  const d4 = await C.readDay(P, 4);
  check("day 4 settled at the right close ($101) after the reject", d4.value === 101n * ONE, `value ${d4.value}`);
  await waitSettled(5);
  const bot2 = spawnSync("node", ["server/solana-perp/bot.mjs", "status"], { cwd: REPO, env: { ...env, ...botEnv }, encoding: "utf8" });
  check("bots: status lists positions after their entries settled", bot2.status === 0 && (bot2.stdout.match(/shares [-y]*y/g) ?? []).length >= 5, bot2.stdout.split("\n").slice(0, 6).join(" | ").slice(0, 400));

  // J. day 6 cannot be priced: the admin rescue refuses while the day can still be skipped, then (past day 7's cutoff,
  //    when the contract no longer lets anyone skip it) carries day 5's value over and settles at once
  const rescue = () => spawnSync("node", ["server/solana-perp/perp.mjs", "admin-rescue", "6"], { cwd: REPO, encoding: "utf8",
    env: { ...env, PERP_SYMBOL: "SPY", PERP_ADMIN_KEY_FILE: process.env.E2E_ADMIN, SOLANA_PERP_FAKE_FILE: fakeA, PERP_PROPOSE_DELAY_SECS: "1", DATA_DIR: path.join(DIR, "data") } });
  await waitFor("day 6's bell", async () => (await chainNow()) > cutoff(6) + 3, DAY * 2);
  const early = rescue(), d6early = await C.readDay(P, 6);
  check("rescue refuses while day 6 can still be skipped (before day 7's cutoff)", early.status !== 0 && /can still be skipped/.test(early.stdout + early.stderr) && d6early.state !== 3, (early.stdout + early.stderr).slice(-200));
  await waitFor("day 7's bell", async () => (await chainNow()) > cutoff(7) + 3, DAY * 2);
  const d6held = await C.readDay(P, 6);
  check("day 6 is still held after its skip deadline (no close in either source)", d6held.state === 1, `state ${d6held.state}`);
  const late = rescue(), d6 = await C.readDay(P, 6), d5 = await C.readDay(P, 5);
  check("rescue past the deadline settles day 6 at day 5's value", late.status === 0 && d6.state === 3 && d6.value === d5.value && d5.value === 102n * ONE, `${(late.stdout + late.stderr).slice(-200)} | state ${d6.state} value ${d6.value}`);
  const ev6 = JSON.parse(fs.readFileSync(path.join(DIR, "data", "perp", "solana-localnet", P.address, "evidence-6.json"), "utf8"));
  check("rescue evidence says why and carries day 5's value", ev6.kind === "rescue" && ev6.value === String(102n * ONE) && ev6.carriedFromDay === 5, JSON.stringify(ev6).slice(0, 200));
  await waitSettled(7);
  check("the pool moves on after the rescue: day 7 settles at its own close", (await C.readDay(P, 7)).value === 101n * ONE);

  // I. every page, desktop English and 375 px Traditional Chinese: renders, no console error, no sideways scroll
  for (const [w, lang] of [[1280, "en"], [375, "zh-TW"]]) {
    for (const p of ["/", "/history", "/me", "/faucet", "/docs"]) {
      const pg = await newPage(w, 812);
      await pg.goto(`${SITE}${p}?lang=${lang}`, { waitUntil: "networkidle2" });
      await sleep(2500);
      const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
      const body = await pg.evaluate(() => document.getElementById("perp")?.innerText ?? "");
      check(`${p} ${lang} ${w}px: rendered, fits the width`, sw <= w && body.length > 200, `scrollWidth ${sw}, ${body.length} chars`);
      await shot(pg, `page${p.replace("/", "-") || "-pool"}-${lang}-${w}`);
      await pg.close();
    }
  }
  // the evidence check on the history page: the file hashes to the hash on-chain
  const hp = await newPage();
  await hp.goto(`${SITE}/history?lang=en`, { waitUntil: "networkidle2" });
  await waitFor("check button", () => hp.$("button[data-check]"), 30);
  await hp.click("button[data-check]");
  const hc = await waitText(hp, ".pday, .card, main", /matches the hash on-chain|does NOT match/, 30).catch(() => "");
  check("history: Check hashes the evidence file in the browser and it matches on-chain", /matches the hash on-chain/.test(hc));
  await shot(hp, "7-history-check");
  // my activity: the browser wallet's entry, exit and withdrawal from the event index
  const mp = await newPage();
  await mp.goto(`${SITE}/me?lang=en`, { waitUntil: "networkidle2" });
  const me = await waitText(mp, "#perp", /Withdr/i, 30).catch(() => "");
  check("my activity lists the wallet's withdrawal from the index", /Withdr/i.test(me), me.slice(0, 200));
  await shot(mp, "8-me");
  const errs = errors.filter((e) => !/favicon/.test(e));
  check("no console errors on any page", errs.length === 0, errs.slice(0, 5).join(" | "));
  const ev = JSON.parse(fs.readFileSync(path.join(DIR, "data", "perp", "solana-localnet", P.address, "evidence-2.json"), "utf8"));
  // the total-return chain (2026-12-04): day 1's 100 × 105 / 100; the fake has no dividends, so it is the close × 1e8
  check("evidence file: value = last value x (close + dividend) / previous close", ev.rule === "total-return" && ev.value === String(105n * ONE) && ev.close === 105
    && ev.lastValue === String(100n * ONE) && ev.from === addDays(base, 1) && ev.sessions?.[0]?.prevClose === 100 && ev.sessions?.[0]?.dividend === 0 && ev.multiplier === undefined, `value ${ev.value} from ${ev.from} ${ev.lastValue}`);
  await browser.close();
  console.log(JSON.stringify({ passed: results.filter((r) => r.ok).length, failed: failures, results }, null, 1));
  fs.writeFileSync(path.join(DIR, "results.json"), JSON.stringify(results, null, 1));
  process.exitCode = failures ? 1 : 0;
}
main().catch((e) => { console.error("E2E FAILED:", e?.stack ?? e); process.exitCode = 2; }).finally(() => cleanup());
