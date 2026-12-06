// SharePot Perp on Solana: the network, the program and the pools, shared by the daily job (perp.mjs), the site
// (site.mjs), the demo bots (bot.mjs) and the vault keeper (../solana-vault). Config: server/solana-perps.json (or
// SOLANA_PERPS_FILE), the entry named by SOLANA_PERP_NET (default devnet). Reads go through the RPC in CLUSTER_RPC when
// set (the hosts' private endpoint), or the first https URL in the file CLUSTER_RPC_FILE (so the private URL never sits
// on a command line or in a process environment others can list), else the entry's public `rpc`. Every RPC request gives up after RPC_TIMEOUT_MS
// (30 s; a timeout is a transient error for withRetry), so a node that stops answering cannot hold a run forever.
import fs from "node:fs";
import path from "node:path";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import idlJson from "../../idl/sharepot_perp.json" with { type: "json" };
import { sendSigned } from "../tx.mjs";
import { withRetry } from "../retry.mjs";

const { AnchorProvider, Program, BN } = anchor;

export const NET = process.env.SOLANA_PERP_NET ?? "devnet";
const CFG_FILE = process.env.SOLANA_PERPS_FILE ?? new URL("../solana-perps.json", import.meta.url).pathname;
export const cfg = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"))[NET];
if (!cfg) throw new Error(`${CFG_FILE}: no "${NET}" entry`);
/** Names this network in data paths, logs and alerts: solana-devnet, solana-localnet … */
export const CHAIN_KEY = `solana-${NET}`;
const rpcFromFile = (f) => { if (!f) return null; const m = fs.readFileSync(f, "utf8").match(/https?:\/\/\S+/); if (!m) throw new Error(`CLUSTER_RPC_FILE ${f} holds no URL`); return m[0]; };
export const RPC = process.env.CLUSTER_RPC || rpcFromFile(process.env.CLUSTER_RPC_FILE) || cfg.rpc;
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS ?? 30_000);
/** fetch with a deadline on every JSON-RPC request (web3.js has none of its own). */
export const timedFetch = (url, opts = {}) => fetch(url, RPC_TIMEOUT_MS > 0 && !opts.signal ? { ...opts, signal: AbortSignal.timeout(RPC_TIMEOUT_MS) } : opts);
export const conn = new Connection(RPC, { commitment: "confirmed", disableRetryOnRateLimit: false, fetch: timedFetch });
export const programId = new PublicKey(cfg.programId);
const idl = { ...idlJson, address: programId.toBase58() };
const roProvider = new AnchorProvider(conn, { publicKey: PublicKey.default, signTransaction: async (t) => t, signAllTransactions: async (t) => t }, { commitment: "confirmed" });
export const program = new Program(idl, roProvider);
// the Program camel-cases the IDL (account fields, event fields): every decoder here goes through its coder
export const coder = program.coder;
export { BN };

export const State = { None: 0, Scheduled: 1, Proposed: 2, Settled: 3, Skipped: 4 };
/** Tier order of every pool: long 3x, long 2x, hedge, short 1x, short 2x (c and side come from the pool account). */
export const TIER_NAMES = ["long3x", "long2x", "hedge", "short1x", "short2x"];

const isB58 = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
export const poolPda = (mint, id) => PublicKey.findProgramAddressSync([Buffer.from("pool"), new PublicKey(mint).toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)], programId)[0];
export const vaultPda = (pool) => PublicKey.findProgramAddressSync([Buffer.from("vault"), new PublicKey(pool).toBuffer()], programId)[0];
export const dayPda = (pool, d) => PublicKey.findProgramAddressSync([Buffer.from("day"), new PublicKey(pool).toBuffer(), new BN(d).toArrayLike(Buffer, "le", 8)], programId)[0];
export const posPda = (pool, owner, tier) => PublicKey.findProgramAddressSync([Buffer.from("pos"), new PublicKey(pool).toBuffer(), new PublicKey(owner).toBuffer(), Buffer.from([tier])], programId)[0];

/** The network's pools in config order. Each: { symbol, tokenSymbol, id, mint, mainnetMint, address, label }. A pool
 *  whose address is not the PDA of its mint and id is refused: a typo must never point the job at another account. */
export const POOLS = (cfg.pools ?? []).filter((p) => isB58(p.mint) && isB58(p.pool) && /^[A-Z]{1,6}$/.test(p.symbol ?? "")).map((p) => {
  const derived = poolPda(p.mint, p.id ?? 1).toBase58();
  if (derived !== p.pool) throw new Error(`${CFG_FILE} ${NET}: ${p.symbol} pool ${p.pool} is not the PDA of mint ${p.mint} id ${p.id ?? 1} (${derived})`);
  return { symbol: p.symbol, tokenSymbol: p.tokenSymbol ?? `${p.symbol}x`, id: Number(p.id ?? 1), mint: p.mint, mainnetMint: isB58(p.mainnetMint) ? p.mainnetMint : null, address: p.pool, label: `sol-${p.symbol}` };
});
/** The demo replay pools (`replayPools` in the entry, same fields as `pools` plus `name`, the label every page shows,
 *  and `replay`: { fixture (the recorded sessions, relative to the repo), daySecs (how long after the first request a
 *  day closes: 300), idleSecs (the cutoff of a day nobody has used yet: 86400) }): a pool on the same program whose
 *  value moves by SPY's real past total return, replayed in order, on a clock that runs on demand (replay.mjs). Never in POOLS: the daily job, its verifier, the
 *  vaults and their keeper, the faucet and the bots only see POOLS; the site and `perp.mjs replay` see these too. */
export const REPLAY_POOLS = (cfg.replayPools ?? []).filter((p) => isB58(p.mint) && isB58(p.pool) && /^[A-Z]{1,6}$/.test(p.symbol ?? "")).map((p) => {
  const derived = poolPda(p.mint, p.id).toBase58();
  if (!Number.isSafeInteger(p.id) || derived !== p.pool) throw new Error(`${CFG_FILE} ${NET}: replay pool ${p.symbol} ${p.pool} is not the PDA of mint ${p.mint} id ${p.id} (${derived})`);
  if (POOLS.some((q) => q.symbol === p.symbol || q.address === p.pool)) throw new Error(`${CFG_FILE} ${NET}: replay pool ${p.symbol} has a live pool's symbol or address`);
  const daySecs = Number(p.replay?.daySecs ?? 300), idleSecs = Number(p.replay?.idleSecs ?? 86_400), fixture = String(p.replay?.fixture ?? "server/fixtures/spy-replay.json");
  if (!Number.isSafeInteger(daySecs) || daySecs < 10 || !Number.isSafeInteger(idleSecs) || idleSecs < 2 * daySecs || idleSecs > 29 * 86_400 || !/^[\w./-]+\.json$/.test(fixture) || fixture.includes("..")) throw new Error(`${CFG_FILE} ${NET}: replay pool ${p.symbol}: bad replay settings`);
  return { symbol: p.symbol, tokenSymbol: p.tokenSymbol ?? "SPYx", id: p.id, mint: p.mint, mainnetMint: null, address: p.pool, label: `sol-${p.symbol}`, name: String(p.name ?? `${p.symbol} (demo)`).slice(0, 40), replay: { fixture, daySecs, idleSecs } };
});
/** The pools this run works on: all, or only PERP_SYMBOL's symbols (comma-separated). */
/** The replay pools `perp.mjs replay` works on: all, or only PERP_SYMBOL's. */
export function selectedReplayPools() {
  const only = (process.env.PERP_SYMBOL ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return only.length ? REPLAY_POOLS.filter((p) => only.includes(p.symbol)) : REPLAY_POOLS;
}
export function selectedPools() {
  const only = (process.env.PERP_SYMBOL ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const ps = only.length ? POOLS.filter((p) => only.includes(p.symbol)) : POOLS;
  if (!ps.length) throw new Error(`solana-perps ${NET}: no pool${only.length ? ` for ${only.join(",")}` : ""} (pools: ${POOLS.map((p) => p.symbol).join(", ") || "none"})`);
  return ps;
}

// ---------------------------------------------------------------- reads
const big = (v) => BigInt(v.toString());
const num = (v) => Number(v.toString());
export function normPool(a) {
  return {
    id: num(a.id), mint: a.mint.toBase58(), vault: a.vault.toBase58(), admin: a.admin.toBase58(), operator: a.operator.toBase58(), guardian: a.guardian.toBase58(), treasury: a.treasury.toBase58(),
    feeBps: a.feeBps, fundingBps: a.fundingBps, maxMoveBps: a.maxMoveBps, disputeWindowSecs: num(a.disputeWindowSecs), paused: a.paused, hedgeTier: a.hedgeTier, nTiers: a.nTiers,
    tiers: a.tiers.slice(0, a.nTiers).map((t, i) => ({ i, c: t.c, isLong: t.isLong, gen: t.gen, held: big(t.held), shares: big(t.shares) })),
    lastScheduled: num(a.lastScheduled), lastCutoff: num(a.lastCutoff), lastSettled: num(a.lastSettled), lastValue: big(a.lastValue), openEpoch: num(a.openEpoch),
    dust: big(a.dust), pooled: big(a.pooled), skipRun: num(a.skipRun), feeShares: big(a.feeShares), feeGen: a.feeGen,
    // appended 2026-12-03 (zero on a pool not migrated yet): users stop this long before each cutoff; the vaults may go on
    userLeadSecs: num(a.userLeadSecs ?? 0), vaults: (a.vaults ?? []).map((k) => k.toBase58()),
  };
}
export function normDay(a) {
  return {
    day: num(a.day), cutoff: num(a.cutoff), prevCutoff: num(a.prevCutoff), state: a.state, proposedAt: num(a.proposedAt), value: big(a.value),
    evidence: "0x" + Buffer.from(a.evidence).toString("hex"), rolledTo: num(a.rolledTo), coversFrom: num(a.coversFrom), cancelFee: big(a.cancelFee),
    batches: a.batches.map((b) => b.map((x) => ({ depIn: big(x.depIn), sharesOut: big(x.sharesOut), redIn: big(x.redIn), tokensOut: big(x.tokensOut), gen: x.gen }))),
    redQueued: a.redQueued.map((r) => r.map(big)), redGen: a.redGen,
  };
}
export function normPos(a) {
  return {
    owner: a.owner.toBase58(), tier: a.tier, shares: big(a.shares), gen: a.gen,
    entries: a.entries.slice(0, a.nEntries).map((e) => ({ day: num(e.day), dep: big(e.dep), exempt: e.exempt })),
    exits: a.exits.slice(0, a.nExits).map((x) => ({ day: num(x.day), red: big(x.red), redGen: x.redGen, exempt: x.exempt })),
  };
}
/** A Pool account's data as the current layout. A pool created before `user_lead_secs` / `vaults` were appended (and not
 *  migrated yet: perp `migrate_pool`) is shorter; it reads as the same pool with those fields zero, which is exactly
 *  how the program treats it once migrated. So this code works on both sides of the upgrade. */
export function decodePool(data) {
  if (data.length === POOL_LEN - POOL_ADDED) data = Buffer.concat([data, Buffer.alloc(POOL_ADDED)]);
  return coder.accounts.decode("pool", data);
}
// the account size of the IDL's Pool (discriminator included); its last two fields (8 + 32 x 2) were appended 2026-12-03
const POOL_ADDED = 8 + 32 * 2;
export const POOL_LEN = coder.accounts.size("pool");
export async function readPool(pool) {
  const info = await withRetry(() => conn.getAccountInfo(new PublicKey(pool.address), "confirmed"), 4, `${pool.label} pool`);
  if (!info) throw new Error(`${pool.label} pool ${pool.address} not found`);
  if (!info.owner.equals(programId)) throw new Error(`${pool.label} pool ${pool.address} is not owned by the perp program`);
  return normPool(decodePool(info.data));
}
export async function readDay(pool, d) {
  const a = await withRetry(() => program.account.day.fetchNullable(dayPda(pool.address, d)), 4, `${pool.label} day ${d}`);
  return a ? normDay(a) : null;
}
/** Several days in one request (getMultipleAccounts); null for a day account that does not exist. */
export async function readDays(pool, ds) {
  const out = [];
  for (let i = 0; i < ds.length; i += 100) {
    const chunk = ds.slice(i, i + 100);
    const accs = await withRetry(() => program.account.day.fetchMultiple(chunk.map((d) => dayPda(pool.address, d))), 4, `${pool.label} days`);
    accs.forEach((a) => out.push(a ? normDay(a) : null));
  }
  return out;
}
/** The chain's clock (the Clock sysvar), not this host's: the program decides by it. */
export async function chainNow() {
  const info = await withRetry(() => conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed"), 4, "clock");
  return Number(info.data.readBigInt64LE(32));
}
/** The token program that owns `mint` (Token-2022 for xStocks). */
const tokenPrograms = new Map();
export async function tokenProgramOf(mint) {
  if (!tokenPrograms.has(mint)) { const a = await withRetry(() => conn.getAccountInfo(new PublicKey(mint)), 4, "mint"); if (!a) throw new Error(`mint ${mint} not found`); tokenPrograms.set(mint, a.owner); }
  return tokenPrograms.get(mint);
}

/** The settled day that filled the requests queued for day `d` (following skipped days), or null while it is not settled. */
export async function fillingDay(pool, d, cache = new Map()) {
  let cur = d;
  for (let i = 0; i < 70; i++) {
    const day = cache.has(cur) ? cache.get(cur) : await readDay(pool, cur);
    cache.set(cur, day);
    if (!day) return null;
    if (day.state === State.Settled) return day.coversFrom <= d && d <= day.day ? day : null;
    if (day.state === State.Skipped && day.rolledTo) { cur = day.rolledTo; continue; }
    return null;
  }
  return null;
}

// ---------------------------------------------------------------- keys and sends
export function keypairFrom(file) {
  if (!file || !fs.existsSync(file)) throw new Error(`key file ${file ?? "(unset)"} is missing`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}
/** Signs, sends and waits for confirmation: the signature. "Did not land" (blockhash expired) is an error.
 *  `beforeSend(sig)` runs once the signature is known, before anything reaches the network (to record it). */
export async function send(ixs, signers, { beforeSend } = {}) {
  const tx = new Transaction().add(...ixs);
  const { sig, landed } = await sendSigned(conn, tx, signers, { beforeSend });
  if (!landed) throw new Error(`transaction ${sig} did not land before its blockhash expired`);
  return sig;
}

// ---------------------------------------------------------------- instructions
export const ix = {
  /** Books `owner`'s filled entries in `tier` (anyone; `payer` funds the position account if it does not exist yet). */
  credit: (pool, owner, tier, payer, days = []) => program.methods.credit(tier).accountsPartial({ pool: new PublicKey(pool.address), position: posPda(pool.address, owner, tier), owner: new PublicKey(owner), payer, systemProgram: SystemProgram.programId })
    .remainingAccounts(days.map((d) => ({ pubkey: dayPda(pool.address, d), isSigner: false, isWritable: false }))).instruction(),
  /** Admin: moves scheduled day `day`'s cutoff (`next`: the following day, when `day` is not the last scheduled). */
  reschedule: (pool, day, signer, cutoff, next = null) => program.methods.reschedule(new BN(cutoff)).accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), signer })
    .remainingAccounts(next ? [{ pubkey: dayPda(pool.address, next), isSigner: false, isWritable: true }] : []).instruction(),
  schedule: (pool, day, signer, cutoff) => program.methods.schedule(new BN(cutoff)).accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), signer, systemProgram: SystemProgram.programId }).instruction(),
  propose: (pool, day, signer, value, evidence32) => program.methods.propose(new BN(value.toString()), [...evidence32]).accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), signer }).instruction(),
  reject: (pool, day, signer) => program.methods.reject().accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), signer }).instruction(),
  settle: (pool, day, signer) => program.methods.settle().accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), signer }).instruction(),
  skip: (pool, day, signer) => program.methods.skip().accountsPartial({ pool: new PublicKey(pool.address), day: dayPda(pool.address, day), next: dayPda(pool.address, day + 1), signer }).instruction(),
};
/** Request instructions for a user (bots, tests): the settled days that filled the position's pending entries are
 *  passed as remaining accounts so they get booked. */
export async function bookingDays(pool, owner, tier) {
  const p = await withRetry(() => program.account.position.fetchNullable(posPda(pool.address, owner, tier)), 4, "position");
  if (!p) return [];
  const pos = normPos(p), seen = new Set(), cache = new Map();
  for (const e of pos.entries) { const s = await fillingDay(pool, e.day, cache); if (s) seen.add(s.day); }
  return [...seen].map((d) => ({ pubkey: dayPda(pool.address, d), isSigner: false, isWritable: false }));
}
/** The current day: the scheduled day whose window [prev_cutoff, cutoff) holds `now`, or null. */
export async function currentDay(pool, st, now) {
  if (now >= st.lastCutoff) return null;
  const from = Math.max(st.openEpoch, st.lastSettled + 1, 1);
  const ds = []; for (let d = from; d <= Math.min(st.lastScheduled, from + 20); d++) ds.push(d);
  const days = await readDays(pool, ds);
  return days.find((d) => d && d.prevCutoff <= now && now < d.cutoff) ?? null;
}
export async function userIxs(pool, user, st) {
  const P = new PublicKey(pool.address), mint = new PublicKey(pool.mint), tp = await tokenProgramOf(pool.mint);
  const ata = getAssociatedTokenAddressSync(mint, user, false, tp);
  return {
    ata, tp,
    deposit: async (day, tier, amount) => program.methods.requestDeposit(tier, new BN(amount.toString())).accountsPartial({ pool: P, day: dayPda(P, day), position: posPda(P, user, tier), vault: vaultPda(P), mint, userToken: ata, user, tokenProgram: tp, systemProgram: SystemProgram.programId }).remainingAccounts(await bookingDays(pool, user, tier)).instruction(),
    cancel: async (day, tier, amount) => program.methods.cancelDeposit(tier, new BN(amount.toString())).accountsPartial({ pool: P, day: dayPda(P, day), position: posPda(P, user, tier), vault: vaultPda(P), mint, userToken: ata, user, tokenProgram: tp }).instruction(),
    redeem: async (day, tier, shares) => program.methods.requestRedeem(tier, new BN(shares.toString())).accountsPartial({ pool: P, day: dayPda(P, day), position: posPda(P, user, tier), user }).remainingAccounts(await bookingDays(pool, user, tier)).instruction(),
    claim: async (tier, dayNo, settledDay) => program.methods.claim(new BN(dayNo)).accountsPartial({ pool: P, position: posPda(P, user, tier), settledDay: dayPda(P, settledDay), vault: vaultPda(P), mint, ownerToken: ata, tokenProgram: tp }).remainingAccounts(await bookingDays(pool, user, tier)).instruction(),
    ensureAta: () => createAssociatedTokenAccountIdempotentInstruction(user, ata, user, mint, tp),
  };
}

// ---------------------------------------------------------------- events
const plain = (v) => (v && typeof v === "object" && typeof v.toBase58 === "function" ? v.toBase58() : v && typeof v === "object" && typeof v.toString === "function" && (BN.isBN(v)) ? v.toString() : Array.isArray(v) ? "0x" + Buffer.from(v).toString("hex") : v);
/** The events `id`'s program emitted in one transaction's logs, decoded with `evCoder`, in order — wherever it ran:
 *  at the top level or inside another program's CPI (the vault program calls the perp; anchor 0.32's EventParser labels
 *  every nested invoke "cpi" and so drops the perp's own events there). Follows the invoke stack: "Program X invoke [n]"
 *  pushes, "Program X success" / "failed" pops, and a "Program data:" line belongs to the program on top. */
export function decodeEvents(id, evCoder, logs) {
  const stack = [], out = [];
  for (const l of logs ?? []) {
    let m;
    if ((m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[\d+\]$/.exec(l))) { stack.push(m[1]); continue; }
    if (/^Program [1-9A-HJ-NP-Za-km-z]{32,44} (success|failed)/.test(l)) { stack.pop(); continue; }
    if (stack[stack.length - 1] === id && l.startsWith("Program data: ")) {
      let e = null; try { e = evCoder.decode(l.slice("Program data: ".length)); } catch {}
      if (e) out.push(e);
    }
  }
  return out;
}
/** Rows [{ ev, li, a }] of decoded events (amounts as decimal strings, keys as base58, byte arrays as 0x-hex). */
export const eventRows = (events) => events.map((e, li) => ({ ev: e.name.charAt(0).toUpperCase() + e.name.slice(1), li, a: Object.fromEntries(Object.entries(e.data).map(([k, v]) => [k, plain(v)])) }));
/** The perp program's events in one transaction's logs, in order — the same row shape as the Base site's index. */
export const eventsOfLogs = (logs) => eventRows(decodeEvents(programId.toBase58(), program.coder.events, logs));
export const dataDir = (pool, dataRoot) => { const d = path.join(dataRoot, "perp", CHAIN_KEY, pool.address); fs.mkdirSync(d, { recursive: true }); return d; };
