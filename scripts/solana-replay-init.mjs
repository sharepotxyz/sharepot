// One-off, by hand (scripts/solana-replay-deploy.sh runs it): creates the demo replay pool "SPY replay (demo)" — a
// second pool on the same program and the same SPYx mint as the network's first pool (id 2: its own pool account and
// vault), five tiers as the SPY pool, a short dispute window (`--dispute`, 30 s; the program takes any window >= 0 per
// pool), no user lead and no vaults — and with --write-config adds it to `replayPools` in the perps file. The guardian
// and the treasury are the SPY pool's (read from its account); the operator is the replay job's own key (--operator,
// a public key: the job's key never comes here), and with --admin-to <that key> the same transaction hands it the
// pool's admin too: the on-demand clock moves a day's cutoff earlier (reschedule), which only a pool's admin may. That
// key then administers this pool alone (it can pause it, propose and settle at once, change its fee within the 1 %
// cap): never the SPY pool. Prints what it would do unless --yes; never prints a key.
//   SOLANA_PERP_NET=devnet CLUSTER_RPC_FILE=<file with the RPC URL> node scripts/solana-replay-init.mjs \
//     --admin <admin key.json> --operator <pubkey> [--id 2] [--symbol REPLAY] [--name "SPY replay (demo)"] \
//     [--admin-to <pubkey>] [--day-secs 300] [--idle-secs 86400] [--dispute 30] [--fee-bps 10] [--funding-bps 10] \
//     [--fixture server/fixtures/spy-replay.json] [--write-config] [--yes]
// Idempotent: a pool already at that address with this admin and mint is left as it is (only the config is written).
import fs from "node:fs";
import path from "node:path";
import anchor from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const YES = args.includes("--yes"), WRITE = args.includes("--write-config");
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const C = await import("../server/solana-perp/chain.mjs");
const { loadFixture } = await import("../server/solana-perp/replay.mjs");
const say = (...a) => console.log(...a);

const adminFile = opt("admin"); if (!adminFile || !fs.existsSync(adminFile)) throw new Error("--admin <key.json> is required");
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(adminFile, "utf8"))));
const operator = new PublicKey(opt("operator") ?? "");
const id = Number(opt("id", 2)), symbol = String(opt("symbol", "REPLAY")).toUpperCase(), name = String(opt("name", "SPY replay (demo)"));
const adminTo = opt("admin-to") ? new PublicKey(opt("admin-to")) : null;
const daySecs = Number(opt("day-secs", 300)), idleSecs = Number(opt("idle-secs", 86_400)), dispute = Number(opt("dispute", 30)), feeBps = Number(opt("fee-bps", 10)), fundingBps = Number(opt("funding-bps", 10));
const fixture = String(opt("fixture", "server/fixtures/spy-replay.json"));
if (!Number.isSafeInteger(id) || id < 2) throw new Error("--id must be 2 or more (1 is the SPY pool)");
if (!/^[A-Z]{1,6}$/.test(symbol)) throw new Error("--symbol: 1 to 6 capital letters");
if (!(daySecs >= 10) || !(dispute >= 0) || dispute >= daySecs) throw new Error("--day-secs >= 10 and 0 <= --dispute < --day-secs (a day must settle before the next one closes)");
if (!(idleSecs >= 2 * daySecs) || idleSecs > 29 * 86_400) throw new Error("--idle-secs: at least twice --day-secs, at most 29 days");
const fx = loadFixture(fixture);

const spy = C.POOLS[0]; if (!spy) throw new Error(`no pool in the ${C.NET} entry: the replay pool takes the first pool's mint`);
const st = await C.readPool(spy);
const mint = new PublicKey(spy.mint), poolPda = C.poolPda(mint, id), vault = C.vaultPda(poolPda);
const tokenProgram = (await C.conn.getAccountInfo(mint, "confirmed")).owner;
const plan = { network: C.NET, program: C.programId.toBase58(), admin: admin.publicKey.toBase58(), spyPool: spy.address, spyAdmin: st.admin, pool: poolPda.toBase58(), vault: vault.toBase58(), id, symbol, name, mint: mint.toBase58(),
  tokenProgram: tokenProgram.toBase58(), operator: operator.toBase58(), adminAfter: (adminTo ?? admin.publicKey).toBase58(), guardian: st.guardian, treasury: st.treasury, feeBps, fundingBps, disputeWindowSecs: dispute,
  clock: `on demand: an idle day closes ${idleSecs} s after it opens; a request moves its close to ${daySecs} s from then`, tiers: "long 3x, long 2x, hedge, short 1x, short 2x",
  fixture: `${fixture} (${fx.n} sessions ${fx.sessions[1].date} … ${fx.sessions[fx.n].date}, sha256 ${fx.sha256.slice(0, 16)}…)`,
  costs: `one Day account per day the pool runs (~0.0079 SOL of rent each, paid by the operator): ~${((86_400 / idleSecs) * 0.0079).toFixed(4)} SOL a day idle, ~0.016 SOL per visitor's cycle (an entry's close and an exit's)` };
say(JSON.stringify(plan, null, 1));
if (st.admin !== admin.publicKey.toBase58()) say(`NOTE: this admin key is not the SPY pool's admin (${st.admin}); the replay pool's admin will be ${admin.publicKey.toBase58()}`);
if (C.REPLAY_POOLS.some((p) => p.address === poolPda.toBase58())) say(`already in the config as ${C.REPLAY_POOLS.find((p) => p.address === poolPda.toBase58()).symbol}`);

const existing = await C.conn.getAccountInfo(poolPda, "confirmed");
if (existing) {
  const p = C.normPool(C.decodePool(existing.data));
  if (![admin.publicKey.toBase58(), adminTo?.toBase58()].includes(p.admin) || p.mint !== mint.toBase58()) throw new Error(`${poolPda.toBase58()} exists with another admin or mint`);
  say(`the pool exists already (operator ${p.operator}, dispute ${p.disputeWindowSecs} s, ${p.lastScheduled} days scheduled): not created again`);
} else if (!YES) {
  say("dry run: add --yes to create the pool");
} else {
  const provider = new anchor.AnchorProvider(C.conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8"));
  const program = new anchor.Program({ ...idl, address: C.programId.toBase58() }, provider);
  const a = { id: new anchor.BN(id), operator, guardian: new PublicKey(st.guardian), treasury: new PublicKey(st.treasury), feeBps, fundingBps, disputeWindowSecs: new anchor.BN(dispute), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 };
  const init = program.methods.initPool(a).accountsPartial({ pool: poolPda, vault, mint, admin: admin.publicKey, tokenProgram, systemProgram: SystemProgram.programId });
  // one transaction: the pool never exists with the deployer as its admin for the job to trip over
  const handOver = adminTo && !adminTo.equals(admin.publicKey) ? [await program.methods.configure({ admin: { 0: adminTo } }).accountsPartial({ pool: poolPda, signer: admin.publicKey }).instruction()] : [];
  const sig = await init.postInstructions(handOver).rpc();
  say(`initPool${handOver.length ? ` + admin handed to ${adminTo.toBase58()}` : ""}: ${sig}`);
}

if (WRITE) {
  const file = process.env.SOLANA_PERPS_FILE ?? path.join(REPO, "server/solana-perps.json");
  const all = JSON.parse(fs.readFileSync(file, "utf8")), entry = all[C.NET];
  const row = { symbol, name, tokenSymbol: spy.tokenSymbol, id, mint: mint.toBase58(), pool: poolPda.toBase58(), replay: { fixture, daySecs, idleSecs } };
  entry.replayPools = [...(entry.replayPools ?? []).filter((p) => p.pool !== row.pool && p.symbol !== symbol), row];
  if (!existing && !YES) say(`dry run: would write to ${file}: ${JSON.stringify(row)}`);
  else { fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n"); say(`wrote replayPools ${symbol} into ${file} (${C.NET})`); }
}
process.exit(0);
