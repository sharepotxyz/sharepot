// One-off, by hand: create a SharePot Perp pool on Solana, then (once the daily job has scheduled day 1) seed the
// platform's hedge with the treasury key. Prints what it would do unless --yes.
//   node scripts/solana-perp-init.mjs init --rpc <url> --admin <key.json> --mint <mint> --operator <pubkey> \
//        --guardian <pubkey> --treasury <pubkey> [--id 1] [--fee-bps 10] [--funding-bps 10] [--dispute 21600] [--yes]
//   SOLANA_PERP_NET=devnet CLUSTER_RPC=<url> node scripts/solana-perp-init.mjs seed --treasury-key <key.json> \
//        --amount <tokens> [--symbol SPY] [--yes]
// Tiers are fixed: long 3x (c 2), long 2x (c 1), hedge (c 1, short), short 1x (c 2), short 2x (c 3); hedge tier 2.
// After `init`, put { symbol, tokenSymbol, id, mint, mainnetMint (the real issuer's mint, for reference), pool } into
// server/solana-perps.json.
import fs from "node:fs";
import path from "node:path";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";

const args = process.argv.slice(3), mode = process.argv[2];
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const YES = args.includes("--yes");
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

if (mode === "init") {
  const conn = new Connection(opt("rpc"), "confirmed"), admin = load(opt("admin"));
  const idl = JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8"));
  const program = new anchor.Program(idl, new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" }));
  const mint = new PublicKey(opt("mint")), id = new anchor.BN(Number(opt("id", 1)));
  const tokenProgram = (await conn.getAccountInfo(mint)).owner;
  const pool = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id.toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const vault = PublicKey.findProgramAddressSync([Buffer.from("vault"), pool.toBuffer()], program.programId)[0];
  const a = { id, operator: new PublicKey(opt("operator")), guardian: new PublicKey(opt("guardian")), treasury: new PublicKey(opt("treasury")), feeBps: Number(opt("fee-bps", 10)), fundingBps: Number(opt("funding-bps", 10)),
    disputeWindowSecs: new anchor.BN(Number(opt("dispute", 21600))), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 };
  console.log(JSON.stringify({ program: program.programId.toBase58(), admin: admin.publicKey.toBase58(), pool: pool.toBase58(), vault: vault.toBase58(), mint: mint.toBase58(), tokenProgram: tokenProgram.toBase58(),
    ...Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v?.toBase58 ? v.toBase58() : v?.toString?.() ?? v])) }, null, 1));
  if (!YES) { console.log("dry run: add --yes to send"); process.exit(0); }
  console.log("initPool:", await program.methods.initPool(a).accountsPartial({ pool, vault, mint, admin: admin.publicKey, tokenProgram, systemProgram: SystemProgram.programId }).rpc());
} else if (mode === "seed") {
  const C = await import("../server/solana-perp/chain.mjs");
  const pool = C.POOLS.find((p) => p.symbol === opt("symbol", "SPY")); if (!pool) throw new Error("no such pool in solana-perps.json");
  const t = load(opt("treasury-key")), st = await C.readPool(pool);
  if (st.treasury !== t.publicKey.toBase58()) throw new Error(`that key is not the pool's treasury ${st.treasury}`);
  const now = await C.chainNow(), cur = await C.currentDay(pool, st, now);
  if (!cur) throw new Error("no day open for requests yet: let the daily job schedule first");
  const amount = BigInt(Math.round(Number(opt("amount")) * 1e8)), u = await C.userIxs(pool, t.publicKey, st);
  console.log(`treasury ${t.publicKey.toBase58()} → hedge tier ${st.hedgeTier}, ${Number(amount) / 1e8} ${pool.tokenSymbol}, day ${cur.day} (cutoff ${new Date(cur.cutoff * 1000).toISOString()})`);
  if (!YES) { console.log("dry run: add --yes to send"); process.exit(0); }
  console.log("seed:", await C.send([await u.deposit(cur.day, st.hedgeTier, amount)], [t]));
} else {
  console.log("usage: solana-perp-init.mjs init|seed … (see the header)"); process.exit(2);
}
process.exit(0);
