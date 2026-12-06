// SharePot Perp demo bots on Solana devnet. They are OURS and labelled as such on the site (solana-perps.json
// demoWallets → /api/health → the pool card, How it works, My activity): the hackathon must never see them presented
// as users. Every pool, each on its own. Each run:
//   1. tops every bot up from the faucet key: devnet SOL for fees when low, the pool's test token when low (and test
//      USDC when the network has vaults: the faucet key is the mock USDC's mint authority)
//   2. withdraws every filled exit — bots, like people, withdraw their own (and claims what a vault owes it)
//   3. once per trading day per pool, with probability ACT_P per run, enters or exits along its persona
//   4. with vaults on the network, three of them (bull: stock vault, hedger: stable vault, dice: either) also hold small
//      vault deposits: once per trading day, with probability VAULT_P per run, deposit $20–100 or withdraw half
// No request is sent after the day's user cutoff (cutoff − the pool's user_lead_secs) minus BOT_MARGIN_SECS: the pool
// refuses users then (UserWindowClosed) while the vaults decide, and a bot never sends a transaction bound to fail.
//   node server/solana-perp/bot.mjs          one run (cron)
//   node server/solana-perp/bot.mjs status   addresses, SOL, tokens, positions
//   node server/solana-perp/bot.mjs balance  the demo pools' balance step alone (DRY_RUN=1: the plan only)
//   node server/solana-perp/bot.mjs keys     creates the missing bot keys (test networks only) and prints the addresses
//                                            to put in solana-perps.json demoWallets
// BOT_REPLAY=1 lets them trade the demo replay pools too (chain.mjs REPLAY_POOLS: minutes-long days), with a margin
// of at most a quarter of such a day and no vaults; BOT_REPLAY=only acts on those pools alone (with FORCE=1: seed one).
// Standing in for the vaults those pools lack, each such run ends with balanceDemo: the bull3x bot tops the long side
// up so a visitor's Hedge there is fully matched (BOT_DEMO_HEADROOM, default 5 SPYx of exposure).
// env: SOLANA_PERP_NET (devnet), CLUSTER_RPC, KEYS_DIR (~/secrets/bots-solana-perp), FAUCET_KEYPAIR,
//      STATE_FILE (~/bots/solana-perp-state.json), BOTS (6), ACT_P (0.2), VAULT_P (0.1), DRY_RUN=1, FORCE=1 (act now),
//      BOT_REPLAY (off)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createMintToInstruction } from "@solana/spl-token";
import { NET, POOLS, REPLAY_POOLS, cfg, chainNow, conn, currentDay, fillingDay, normPos, posPda, program, readPool, send, tokenProgramOf, userIxs } from "./chain.mjs";
import { STABLE, STOCK, USDC_MINT, VAULTS_ON, memberBookDays, memberShares, readMember, readVault, vaultIxs } from "../solana-vault/vchain.mjs";

const HOME = process.env.HOME ?? os.homedir();
const KEYS_DIR = process.env.KEYS_DIR ?? `${HOME}/secrets/bots-solana-perp`;
const STATE_FILE = process.env.STATE_FILE ?? `${HOME}/bots/solana-perp-state.json`;
const N = Number(process.env.BOTS ?? 6), ACT_P = Number(process.env.ACT_P ?? 0.2), VAULT_P = Number(process.env.VAULT_P ?? 0.1);
const USDC_MIN = 50_000_000n, USDC_TOPUP = 500_000_000n;   // $50 / $500 of test USDC
const DRY = process.env.DRY_RUN === "1", FORCE = process.env.FORCE === "1";
const ONE = 100_000_000n, SOL_MIN = 0.02 * LAMPORTS_PER_SOL, SOL_TOPUP = 0.05 * LAMPORTS_PER_SOL;
const TOK_MIN = 2n * ONE, TOK_TOPUP = 10n * ONE;
// no request in the last minutes before the user cutoff (it could land after it); a local test with minute-long days shortens it
const MARGIN = Number(process.env.BOT_MARGIN_SECS ?? 300);
const REPLAY = process.env.BOT_REPLAY ?? "";
/** The pools the bots trade this run: the live ones, plus (BOT_REPLAY=1) or only (=only) the demo replay pools. */
const TRADED = REPLAY === "only" ? REPLAY_POOLS : REPLAY === "1" ? [...POOLS, ...REPLAY_POOLS] : POOLS;
const marginOf = (pool) => (pool.replay ? Math.min(MARGIN, Math.floor(pool.replay.daySecs / 4)) : MARGIN);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const rand = (a, b) => a + Math.random() * (b - a);
const msg = (e) => String(e?.message ?? e).split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 140);

// Tiers: 0 long 3x, 1 long 2x, 2 hedge, 3 short 1x, 4 short 2x. Sizes in SPYx (one is ~$750). Both sides are
// represented so the pool has a counterparty either way; the longs are a little bigger, as in the Base pools after 11-21.
// `vaults`: the vaults it may hold a small deposit in (stable: STABLE, stock: STOCK)
const PERSONAS = [
  { name: "bull", tiers: [1], size: [1, 3], exitP: 0.08, vaults: [STOCK] },
  { name: "bull3x", tiers: [0], size: [0.5, 2], exitP: 0.1, vaults: [] },
  { name: "hedger", tiers: [2], size: [1, 3], exitP: 0.1, vaults: [STABLE] },
  { name: "bear", tiers: [3], size: [0.5, 1.5], exitP: 0.2, vaults: [] },
  { name: "bear2x", tiers: [4], size: [0.3, 1], exitP: 0.25, vaults: [] },
  { name: "dice", tiers: [0, 1, 2, 3, 4], size: [0.2, 1], exitP: 0.3, vaults: [STABLE, STOCK] },
];
const keyFile = (i) => path.join(KEYS_DIR, `bot-${i}.json`);
const loadKey = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
function bots() {
  return Array.from({ length: N }, (_, i) => {
    if (!fs.existsSync(keyFile(i))) throw new Error(`missing ${keyFile(i)}: run "bot.mjs keys" first`);
    const kp = loadKey(keyFile(i)), p = PERSONAS[i % PERSONAS.length];
    return { i, kp, addr: kp.publicKey, persona: p, tag: `sperpbot${i}/${p.name}` };
  });
}
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return { acted: {} }; } };
const saveState = (s) => { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(s, null, 1)); fs.renameSync(STATE_FILE + ".tmp", STATE_FILE); };
const tx = async (ixs, signers) => (DRY ? "dry-run" : send(ixs, signers));
async function tokenBalance(pool, owner) {
  const tp = await tokenProgramOf(pool.mint), ata = getAssociatedTokenAddressSync(new PublicKey(pool.mint), owner, false, tp);
  try { return BigInt((await conn.getTokenAccountBalance(ata, "confirmed")).value.amount); } catch { return 0n; }
}

async function topUp(b, faucet) {
  const ixs = [];
  if ((await conn.getBalance(b.addr, "confirmed")) < SOL_MIN) {
    if (!faucet) { log(b.tag, "low on SOL and no faucet key"); return false; }
    ixs.push(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: b.addr, lamports: SOL_TOPUP }));
  }
  for (const pool of POOLS) {
    if ((await tokenBalance(pool, b.addr)) >= TOK_MIN || !faucet) continue;
    const mint = new PublicKey(pool.mint), tp = await tokenProgramOf(pool.mint);
    const to = getAssociatedTokenAddressSync(mint, b.addr, false, tp), from = getAssociatedTokenAddressSync(mint, faucet.publicKey, false, tp);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, to, b.addr, mint, tp), createTransferCheckedInstruction(from, mint, to, faucet.publicKey, TOK_TOPUP, 8, [], tp));
  }
  if (VAULTS_ON && faucet && b.persona.vaults.length && (await usdcMintAuthority()) === faucet.publicKey.toBase58()) {
    const tp = await tokenProgramOf(USDC_MINT.toBase58()), to = getAssociatedTokenAddressSync(USDC_MINT, b.addr, false, tp);
    if ((await balanceOf(to)) < USDC_MIN) ixs.push(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, to, b.addr, USDC_MINT, tp), createMintToInstruction(USDC_MINT, to, faucet.publicKey, USDC_TOPUP, [], tp));
  }
  if (ixs.length) log(b.tag, `topped up (${await tx(ixs, [faucet])})`);
  return true;
}

async function balanceOf(ata) { try { return BigInt((await conn.getTokenAccountBalance(ata, "confirmed")).value.amount); } catch { return 0n; } }
let usdcAuth;
const usdcMintAuthority = async () => (usdcAuth ??= (await conn.getParsedAccountInfo(USDC_MINT, "confirmed")).value?.data?.parsed?.info?.mintAuthority ?? null);

// ---------------------------------------------------------------- vaults (small, labelled deposits of our own)
/** Claims whatever a vault owes the bot (priced withdrawals), when the vault has the USDC. */
async function vaultClaims(b, pool) {
  for (const kind of b.persona.vaults) {
    const v = await readVault(pool, kind); if (!v) continue;
    const m = await readMember(v.address, b.addr); if (!m) continue;
    const book = await memberBookDays(v, b.addr);
    if (m.owedUsdc === 0n && !(m.redDay && book.includes(m.redDay))) continue;
    const vix = await vaultIxs(pool, v), tp = vix.usdcTp, ata = getAssociatedTokenAddressSync(USDC_MINT, b.addr, false, tp);
    try { log(b.tag, `${pool.symbol}: claimed what the ${kind === STABLE ? "stable" : "stock"} vault owes it (${await tx([createAssociatedTokenAccountIdempotentInstruction(b.addr, ata, b.addr, USDC_MINT, tp), await vix.claim(b.addr, book)], [b.kp])})`); }
    catch (e) { log(b.tag, `${pool.symbol}: vault claim not yet: ${msg(e)}`); }
  }
}
/** Deposits $20–100 into one of its vaults, or withdraws half of its shares there, for the member window of `day`. */
async function vaultAct(b, pool, day) {
  const kind = b.persona.vaults[Math.floor(Math.random() * b.persona.vaults.length)];
  const v = await readVault(pool, kind); if (!v) return;
  const m = await readMember(v.address, b.addr), book = await memberBookDays(v, b.addr), vix = await vaultIxs(pool, v), name = kind === STABLE ? "stable" : "stock";
  const busy = (d) => d && d !== day && !book.includes(d);   // a request of an earlier day still waiting for its price
  if (m && (busy(m.depDay) || busy(m.redDay))) { log(b.tag, `${pool.symbol}: its ${name} vault request is still waiting for a price`); return; }
  const shares = await memberShares(v, m);   // booked + a priced deposit the withdrawal books first
  if (shares > 1n && Math.random() < b.persona.exitP) {
    log(b.tag, `${pool.symbol}: asked to withdraw half of its ${name} vault shares at day ${day}'s close (${await tx([await vix.withdraw(b.addr, day, shares / 2n, book)], [b.kp])})`);
    return;
  }
  if (v.paused) return;
  const usdc = BigInt(Math.round(rand(20, 100))) * 1_000_000n;
  if ((await balanceOf(getAssociatedTokenAddressSync(USDC_MINT, b.addr, false, vix.usdcTp))) < usdc) { log(b.tag, `${pool.symbol}: not enough test USDC for a vault deposit`); return; }
  log(b.tag, `${pool.symbol}: asked to deposit $${Number(usdc) / 1e6} into the ${name} vault at day ${day}'s close (${await tx([await vix.deposit(b.addr, day, usdc, 0n, book)], [b.kp])})`);
}

const positionOf = async (pool, owner, tier) => { const a = await program.account.position.fetchNullable(posPda(pool.address, owner, tier)); return a ? normPos(a) : null; };
/** Booked shares plus filled entries not booked yet (they are the bot's from their close on). */
async function sharesOf(pool, st, owner, tier) {
  const p = await positionOf(pool, owner, tier); if (!p) return 0n;
  const t = st.tiers[tier]; let sh = p.gen === t.gen ? p.shares : 0n;
  for (const e of p.entries) { const s = await fillingDay(pool, e.day); if (s) { const bt = s.batches[tier][e.exempt ? 1 : 0]; if (bt.depIn > 0n && bt.gen === t.gen) sh += (e.dep * bt.sharesOut) / bt.depIn; } }
  return sh;
}

async function withdraw(b, pool, st) {
  const u = await userIxs(pool, b.addr, st);
  for (let tier = 0; tier < st.tiers.length; tier++) {
    const p = await positionOf(pool, b.addr, tier); if (!p) continue;
    for (const x of p.exits) {
      const s = await fillingDay(pool, x.day); if (!s) continue;
      try { log(b.tag, `${pool.symbol}: withdrew exit of day ${x.day} tier ${tier} (${await tx([u.ensureAta(), await u.claim(tier, x.day, s.day)], [b.kp])})`); }
      catch (e) { log(b.tag, `${pool.symbol}: withdraw day ${x.day} tier ${tier} not yet: ${msg(e)}`); }
    }
  }
}

async function act(b, pool, day, st) {
  const p = b.persona, tier = p.tiers[Math.floor(Math.random() * p.tiers.length)], u = await userIxs(pool, b.addr, st);
  const shares = await sharesOf(pool, st, b.addr, tier);
  if (shares > 0n && Math.random() < p.exitP) {
    log(b.tag, `${pool.symbol}: asked to exit half of tier ${tier} at day ${day}'s close (${await tx([await u.redeem(day, tier, shares / 2n)], [b.kp])})`);
    return;
  }
  const bal = await tokenBalance(pool, b.addr);
  let amount = BigInt(Math.round(rand(...p.size) * 1e8));
  if (amount > bal) amount = bal / 2n;
  if (amount < ONE / 100n) { log(b.tag, `${pool.symbol}: not enough ${pool.tokenSymbol} to enter`); return; }
  log(b.tag, `${pool.symbol}: asked to enter tier ${tier} with ${Number(amount) / 1e8} ${pool.tokenSymbol} at day ${day}'s close (${await tx([await u.deposit(day, tier, amount)], [b.kp])})`);
}

/** How much more exposure the long side of a demo replay pool keeps than the short side (tokens × the tier's c, so 5
 *  SPYx of Hedge): a visitor's Hedge of up to that much is fully matched there. */
const DEMO_HEADROOM = BigInt(Math.round(Number(process.env.BOT_DEMO_HEADROOM ?? 5) * 1e8));
const fmt = (x) => (Number(x) / 1e8).toFixed(3);
/** A demo replay pool has no vaults, so after their turns the bots stand in for the stock vault (2026-12-07): when the
 *  short side's exposure at the coming close (held, plus the entries waiting for it, less the long side's waiting exits)
 *  plus DEMO_HEADROOM is more than the long side's, the bull3x bot enters Long 3x with its own SPYx for the gap. Its
 *  wallet is labelled as ours like every bot; the live pools are never touched (their vaults do this). */
async function balanceDemo(list) {
  const b = list.find((x) => x.persona.name === "bull3x");
  if (!b) return;
  for (const pool of TRADED.filter((p) => p.replay)) {
    try {
      const now = await chainNow(), ps = await readPool(pool), open = await currentDay(pool, ps, now);
      if (!(open && open.cutoff - ps.userLeadSecs > now + marginOf(pool))) { log(b.tag, `${pool.symbol}: demo balance: no open day to enter`); continue; }
      let L = 0n, S = 0n;
      for (const t of ps.tiers) {
        const bs = open.batches[t.i] ?? [], dep = bs.reduce((a, x) => a + x.depIn, 0n);
        const red = t.isLong && t.shares > 0n ? (bs.reduce((a, x) => a + x.redIn, 0n) * t.held) / t.shares : 0n;
        const e = (t.held + dep - red) * BigInt(t.c);
        if (t.isLong) L += e; else S += e;
      }
      const gap = S + DEMO_HEADROOM - L, long3 = ps.tiers.find((t) => t.isLong && t.c === 2);
      if (gap <= 0n) { log(b.tag, `${pool.symbol}: demo balance: long ${fmt(L)} covers short ${fmt(S)} + ${fmt(DEMO_HEADROOM)}`); continue; }
      if (!long3) { log(b.tag, `${pool.symbol}: demo balance: no Long 3x tier`); continue; }
      let amount = (gap + BigInt(long3.c) - 1n) / BigInt(long3.c);
      const bal = await tokenBalance(pool, b.addr);
      if (amount > bal) amount = bal;
      if (amount < ONE / 100n) { log(b.tag, `${pool.symbol}: demo balance: not enough ${pool.tokenSymbol} (short ${fmt(S)}, long ${fmt(L)})`); continue; }
      const u = await userIxs(pool, b.addr, ps);
      log(b.tag, `${pool.symbol}: demo balance: long ${fmt(L)} < short ${fmt(S)} + ${fmt(DEMO_HEADROOM)}: asked to enter Long 3x with ${fmt(amount)} ${pool.tokenSymbol} at day ${open.day}'s close (${await tx([await u.deposit(open.day, long3.i, amount)], [b.kp])})`);
    } catch (e) { log(b.tag, `${pool.symbol}: demo balance FAILED: ${msg(e)}`); }
  }
}

async function main() {
  const mode = process.argv[2] ?? "run";
  if (mode === "keys") {
    if (!cfg.test) throw new Error(`${NET} is not a test network: bot keys are made by hand there`);
    fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    for (let i = 0; i < N; i++) if (!fs.existsSync(keyFile(i))) fs.writeFileSync(keyFile(i), JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    console.log(JSON.stringify(Array.from({ length: N }, (_, i) => loadKey(keyFile(i)).publicKey.toBase58())));
    return;
  }
  const list = bots();
  if (mode === "status") {
    for (const b of list) {
      const sol = await conn.getBalance(b.addr, "confirmed");
      const per = await Promise.all(POOLS.map(async (pool) => { const st = await readPool(pool); const sh = await Promise.all(st.tiers.map((t) => sharesOf(pool, st, b.addr, t.i))); return `${Number(await tokenBalance(pool, b.addr)) / 1e8} ${pool.tokenSymbol} shares ${sh.map((x) => (x > 0n ? "y" : "-")).join("")}`; }));
      console.log(b.tag.padEnd(20), b.addr.toBase58(), `${(sol / LAMPORTS_PER_SOL).toFixed(4)} SOL`, per.join(" · "));
    }
    return;
  }
  if (mode === "balance") { await balanceDemo(list); return; }   // the demo pools' balance step alone (DRY_RUN=1: the plan only)
  const faucet = process.env.FAUCET_KEYPAIR && fs.existsSync(process.env.FAUCET_KEYPAIR) ? loadKey(process.env.FAUCET_KEYPAIR) : null;
  const st = loadState();
  for (const b of list) {
    try {
      const now = await chainNow();   // per bot: six bots' top-ups and requests can outlast the margin
      if (!(await topUp(b, faucet))) continue;
      for (const pool of TRADED) {
        const ps = await readPool(pool), vaultsHere = VAULTS_ON && !pool.replay;   // a replay pool has no vaults
        await withdraw(b, pool, ps);
        if (vaultsHere && b.persona.vaults.length) await vaultClaims(b, pool);
        // users (and vault members) stop at the user cutoff: no request after it minus the margin
        const open = await currentDay(pool, ps, now), key = `${pool.address}:${b.addr.toBase58()}`;
        const userOpen = open && open.cutoff - ps.userLeadSecs > now + marginOf(pool);
        if (userOpen && st.acted[key] !== open.day && (FORCE || Math.random() < ACT_P)) {
          await act(b, pool, open.day, ps);
          st.acted[key] = open.day; saveState(st);
        }
        const vkey = `${key}:vault`;
        if (vaultsHere && b.persona.vaults.length && userOpen && st.acted[vkey] !== open.day && (FORCE || Math.random() < VAULT_P)) {
          await vaultAct(b, pool, open.day);
          st.acted[vkey] = open.day; saveState(st);
        }
      }
    } catch (e) { log(b.tag, "FAILED:", msg(e)); }
  }
  saveState(st);
  await balanceDemo(list);
}
main().then(() => process.exit(0), (e) => { log("FAILED:", msg(e)); process.exit(1); });
