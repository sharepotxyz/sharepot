// SharePot Perp on Solana (solana.sharepot.xyz): the network, the program and the reads every page shares. Decided at
// build time (scripts/build-solana-perp.sh): VITE_SPERP_CLUSTER (devnet / localnet / mainnet), VITE_SPERP_RPC,
// VITE_SPERP_PROGRAM_ID, VITE_SPERPS (the pools as JSON, from server/solana-perps.json), VITE_SPERP_REPLAYS (the demo
// replay pools: minutes-long days replaying SPY's recorded moves, server/solana-perp/replay.mjs). The pages are the Base
// site's (perp.ts, perp-me.ts, perp-history.ts); vite.sperp.config.ts swaps in the Solana versions of the modules
// they import (sperp-core for perp-core, sperp-wallet for wallet-evm, sperp-shell for perp-shell).
import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import idl from "../../idl/sharepot_perp.json";

export type Cluster = "localnet" | "devnet" | "mainnet";
export const CLUSTER = ((import.meta.env.VITE_SPERP_CLUSTER as Cluster | undefined) ?? "devnet");
export const RPC_URL = (import.meta.env.VITE_SPERP_RPC as string | undefined) ?? (CLUSTER === "localnet" ? "http://127.0.0.1:8899" : CLUSTER === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
export const PROGRAM_ID = new PublicKey((import.meta.env.VITE_SPERP_PROGRAM_ID as string | undefined) ?? (idl as any).address);
export const connection = new Connection(RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: false });
const ro = new AnchorProvider(connection, { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t } as any, { commitment: "confirmed" });
export const program = new Program({ ...(idl as any), address: PROGRAM_ID.toBase58() } as Idl, ro);
export const IS_TEST = CLUSTER !== "mainnet";

export const isB58 = (s: unknown): s is string => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const isSig = (s: unknown): s is string => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s);
/** Explorer links: a localnet build points the explorer at its own RPC (custom cluster). */
const suffix = CLUSTER === "mainnet" ? "" : CLUSTER === "devnet" ? "?cluster=devnet" : `?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`;
export const explorerTx = (sig: string) => (isSig(sig) ? `https://explorer.solana.com/tx/${sig}${suffix}` : "");
export const explorerAddr = (a: string) => (isB58(a) ? `https://explorer.solana.com/address/${a}${suffix}` : "");

/** A demo replay pool: its name on every page, its day length, and the recorded sessions it replays. */
/** `daySecs`: how long after a day's first request it closes; `idleSecs`: when a day nobody uses closes. */
export type Demo = { name: string; daySecs: number; idleSecs: number; from: string | null; to: string | null; sessions: number | null; file: string };
/** One pool: the stock, its token (the mint the pool takes) and the pool account; `demo` on a replay pool. */
export type SPool = { symbol: string; tokenSymbol: string; address: string; token: string; retired: boolean; demo?: Demo };
function pools(): SPool[] {
  try {
    const raw = JSON.parse((import.meta.env.VITE_SPERPS as string | undefined) ?? "[]");
    return (Array.isArray(raw) ? raw : []).filter((p: any) => p && isB58(p.pool) && isB58(p.mint) && /^[A-Z]{1,6}$/.test(p.symbol ?? "") && /^[A-Za-z]{1,8}$/.test(p.tokenSymbol ?? ""))
      .map((p: any) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, address: p.pool, token: p.mint, retired: false }));
  } catch { return []; }
}
export const SPOOLS = pools();
const ymd = (s: unknown) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
function replays(): SPool[] {
  try {
    const raw = JSON.parse((import.meta.env.VITE_SPERP_REPLAYS as string | undefined) ?? "[]");
    return (Array.isArray(raw) ? raw : []).filter((p: any) => p && isB58(p.pool) && isB58(p.mint) && /^[A-Z]{1,6}$/.test(p.symbol ?? "") && /^[A-Za-z]{1,8}$/.test(p.tokenSymbol ?? "") && Number.isSafeInteger(p.daySecs) && p.daySecs >= 10
        && !SPOOLS.some((q) => q.symbol === p.symbol || q.address === p.pool))
      .map((p: any) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, address: p.pool, token: p.mint, retired: false,
        demo: { name: String(p.name ?? `${p.symbol} (demo)`).slice(0, 40), daySecs: p.daySecs, idleSecs: Number.isSafeInteger(p.idleSecs) ? p.idleSecs : 86_400, from: ymd(p.from), to: ymd(p.to), sessions: Number.isSafeInteger(p.sessions) ? p.sessions : null, file: String(p.file ?? "") } }));
  } catch { return []; }
}
/** The demo replay pools: shown as their own tab, never among SPOOLS (texts, the wallet's balances, the faucet). */
export const SREPLAYS = replays();

export const dayPda = (pool: string, d: number) => PublicKey.findProgramAddressSync([Buffer.from("day"), new PublicKey(pool).toBuffer(), new BN(d).toArrayLike(Buffer, "le", 8)], PROGRAM_ID)[0];
export const posPda = (pool: string, owner: string, tier: number) => PublicKey.findProgramAddressSync([Buffer.from("pos"), new PublicKey(pool).toBuffer(), new PublicKey(owner).toBuffer(), Buffer.from([tier])], PROGRAM_ID)[0];
export const vaultPda = (pool: string) => PublicKey.findProgramAddressSync([Buffer.from("vault"), new PublicKey(pool).toBuffer()], PROGRAM_ID)[0];

const big = (v: any) => BigInt(v.toString());
const num = (v: any) => Number(v.toString());
export type RTier = { i: number; c: number; isLong: boolean; gen: number; held: bigint; shares: bigint };
export type RPool = { mint: string; treasury: string; feeBps: number; fundingBps: number; disputeWindowSecs: number; paused: boolean; hedgeTier: number; tiers: RTier[];
  lastScheduled: number; lastCutoff: number; lastSettled: number; lastValue: bigint; openEpoch: number; feeShares: bigint; feeGen: number;
  /** Ordinary requests for a day stop this long before its cutoff (0 = at the cutoff); `vaults` may request until it. */
  userLeadSecs: number; vaults: string[] };
export type Batch = { depIn: bigint; sharesOut: bigint; redIn: bigint; tokensOut: bigint; gen: number };
/** `redQueued[tier][bucket]`: shares asking to exit at this day's close (counted when `redGen[tier]` is the tier's gen). */
export type RDay = { day: number; cutoff: number; prevCutoff: number; state: number; proposedAt: number; value: bigint; rolledTo: number; coversFrom: number; batches: Batch[][]; redQueued: bigint[][]; redGen: number[] };
export type RPos = { shares: bigint; gen: number; entries: { day: number; dep: bigint; exempt: boolean }[]; exits: { day: number; red: bigint; redGen: number; exempt: boolean }[] };
const coder = (program as any).coder.accounts;
export const decodePool = (data: Buffer): RPool => {
  const a = coder.decode("pool", data);
  return { mint: a.mint.toBase58(), treasury: a.treasury.toBase58(), feeBps: a.feeBps, fundingBps: a.fundingBps, disputeWindowSecs: num(a.disputeWindowSecs), paused: a.paused, hedgeTier: a.hedgeTier,
    tiers: a.tiers.slice(0, a.nTiers).map((t: any, i: number) => ({ i, c: t.c, isLong: t.isLong, gen: t.gen, held: big(t.held), shares: big(t.shares) })),
    lastScheduled: num(a.lastScheduled), lastCutoff: num(a.lastCutoff), lastSettled: num(a.lastSettled), lastValue: big(a.lastValue), openEpoch: num(a.openEpoch), feeShares: big(a.feeShares), feeGen: a.feeGen,
    userLeadSecs: num(a.userLeadSecs ?? 0), vaults: (a.vaults ?? []).map((k: PublicKey) => k.toBase58()).filter((k: string) => k !== PublicKey.default.toBase58()) };
};
export const decodeDay = (data: Buffer): RDay => {
  const a = coder.decode("day", data);
  return { day: num(a.day), cutoff: num(a.cutoff), prevCutoff: num(a.prevCutoff), state: a.state, proposedAt: num(a.proposedAt), value: big(a.value), rolledTo: num(a.rolledTo), coversFrom: num(a.coversFrom),
    batches: a.batches.map((b: any[]) => b.map((x: any) => ({ depIn: big(x.depIn), sharesOut: big(x.sharesOut), redIn: big(x.redIn), tokensOut: big(x.tokensOut), gen: x.gen }))),
    redQueued: a.redQueued.map((q: any[]) => q.map(big)), redGen: a.redGen.map(Number) };
};
export const decodePos = (data: Buffer): RPos => {
  const a = coder.decode("position", data);
  return { shares: big(a.shares), gen: a.gen, entries: a.entries.slice(0, a.nEntries).map((e: any) => ({ day: num(e.day), dep: big(e.dep), exempt: e.exempt })),
    exits: a.exits.slice(0, a.nExits).map((x: any) => ({ day: num(x.day), red: big(x.red), redGen: x.redGen, exempt: x.exempt })) };
};
/** Many accounts in as few requests as possible (getMultipleAccounts takes 100 at a time); null where none exists. */
export async function getMany(keys: PublicKey[]) {
  const out: (Buffer | null)[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const r = await connection.getMultipleAccountsInfo(keys.slice(i, i + 100), "confirmed");
    r.forEach((a) => out.push(a ? Buffer.from(a.data) : null));
  }
  return out;
}
export const clockOf = (data: Buffer | null) => (data ? Number(data.readBigInt64LE(32)) : Math.floor(Date.now() / 1000));
export { SYSVAR_CLOCK_PUBKEY, BN };

/** The settled day that filled the requests of day `d` (following skipped days), or null while it has not settled. */
export async function fillingDay(pool: string, d: number, cache = new Map<number, RDay | null>()): Promise<RDay | null> {
  let cur = d;
  for (let i = 0; i < 70; i++) {
    if (!cache.has(cur)) { const [b] = await getMany([dayPda(pool, cur)]); cache.set(cur, b ? decodeDay(b) : null); }
    const day = cache.get(cur);
    if (!day) return null;
    if (day.state === 3) return day.coversFrom <= d && d <= day.day ? day : null;
    if (day.state === 4 && day.rolledTo) { cur = day.rolledTo; continue; }
    return null;
  }
  return null;
}
