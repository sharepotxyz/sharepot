// SharePot Perp demo bots on Solana devnet. They are OURS and labelled as such on the site (solana-perps.json
// demoWallets → /api/health → the pool card, How it works, My activity): the hackathon must never see them presented
// as users. Every pool, each on its own. Each run:
//   1. tops every bot up from the faucet key: devnet SOL for fees when low, the pool's test token when low
//   2. withdraws every filled exit — bots, like people, withdraw their own
//   3. once per trading day per pool, with probability ACT_P per run, enters or exits along its persona
//   node server/solana-perp/bot.mjs          one run (cron)
//   node server/solana-perp/bot.mjs status   addresses, SOL, tokens, positions
//   node server/solana-perp/bot.mjs keys     creates the missing bot keys (test networks only) and prints the addresses
//                                            to put in solana-perps.json demoWallets
// env: SOLANA_PERP_NET (devnet), CLUSTER_RPC, KEYS_DIR (~/secrets/bots-solana-perp), FAUCET_KEYPAIR,
//      STATE_FILE (~/bots/solana-perp-state.json), BOTS (6), ACT_P (0.2), DRY_RUN=1, FORCE=1 (act now)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import { NET, POOLS, cfg, chainNow, conn, currentDay, fillingDay, normPos, posPda, program, readPool, send, tokenProgramOf, userIxs } from "./chain.mjs";

const HOME = process.env.HOME ?? os.homedir();
const KEYS_DIR = process.env.KEYS_DIR ?? `${HOME}/secrets/bots-solana-perp`;
const STATE_FILE = process.env.STATE_FILE ?? `${HOME}/bots/solana-perp-state.json`;
const N = Number(process.env.BOTS ?? 6), ACT_P = Number(process.env.ACT_P ?? 0.2);
const DRY = process.env.DRY_RUN === "1", FORCE = process.env.FORCE === "1";
const ONE = 100_000_000n, SOL_MIN = 0.02 * LAMPORTS_PER_SOL, SOL_TOPUP = 0.05 * LAMPORTS_PER_SOL;
const TOK_MIN = 2n * ONE, TOK_TOPUP = 10n * ONE;
// no request in the last minutes before a bell (it could land after it); a local test with minute-long days shortens it
const MARGIN = Number(process.env.BOT_MARGIN_SECS ?? 300);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const rand = (a, b) => a + Math.random() * (b - a);
const msg = (e) => String(e?.message ?? e).split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 140);

// Tiers: 0 long 3x, 1 long 2x, 2 hedge, 3 short 1x, 4 short 2x. Sizes in SPYx (one is ~$750). Both sides are
// represented so the pool has a counterparty either way; the longs are a little bigger, as in the Base pools after 11-21.
const PERSONAS = [
  { name: "bull", tiers: [1], size: [1, 3], exitP: 0.08 },
  { name: "bull3x", tiers: [0], size: [0.5, 2], exitP: 0.1 },
  { name: "hedger", tiers: [2], size: [1, 3], exitP: 0.1 },
  { name: "bear", tiers: [3], size: [0.5, 1.5], exitP: 0.2 },
  { name: "bear2x", tiers: [4], size: [0.3, 1], exitP: 0.25 },
  { name: "dice", tiers: [0, 1, 2, 3, 4], size: [0.2, 1], exitP: 0.3 },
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
  if (ixs.length) log(b.tag, `topped up (${await tx(ixs, [faucet])})`);
  return true;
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
  const faucet = process.env.FAUCET_KEYPAIR && fs.existsSync(process.env.FAUCET_KEYPAIR) ? loadKey(process.env.FAUCET_KEYPAIR) : null;
  const now = await chainNow(), st = loadState();
  for (const b of list) {
    try {
      if (!(await topUp(b, faucet))) continue;
      for (const pool of POOLS) {
        const ps = await readPool(pool);
        await withdraw(b, pool, ps);
        const open = await currentDay(pool, ps, now), key = `${pool.address}:${b.addr.toBase58()}`;
        if (open && open.cutoff > now + MARGIN && st.acted[key] !== open.day && (FORCE || Math.random() < ACT_P)) {
          await act(b, pool, open.day, ps);
          st.acted[key] = open.day; saveState(st);
        }
      }
    } catch (e) { log(b.tag, "FAILED:", msg(e)); }
  }
  saveState(st);
}
main().then(() => process.exit(0), (e) => { log("FAILED:", msg(e)); process.exit(1); });
