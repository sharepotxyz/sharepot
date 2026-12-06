// SharePot Perp on Solana: wallets (Phantom, Solflare, Backpack … over Wallet Standard, plus a browser test wallet on
// test networks) and the one write path the shared pages use, session.write({ address, functionName, args }), mapped
// onto the program's instructions. vite.sperp.config.ts resolves every "./wallet-evm" import to this file.
//   requestDeposit [tier, amount]   → request_deposit at the current day (the day whose window holds the chain's clock)
//   requestRedeem  [tier, shares]   → request_redeem  at the current day
//   cancelDeposit  [tier, 0]        → cancel_deposit  of the current day's entry
//   claim          [user, day, tier] → claim(day) against the settled day that filled it
// Every request also passes the settled days that filled the wallet's pending entries, so they get booked.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { BN, CLUSTER, SPOOLS, SREPLAYS, SYSVAR_CLOCK_PUBKEY, clockOf, connection, dayPda, decodeDay, decodePool, decodePos, fillingDay, getMany, posPda, program, vaultPda, type RDay } from "./sperp-chain";
import { ataOf } from "./sperp-core";

export type WalletChoice = { name: string; icon?: string; handle: unknown };
export type Session = {
  label: string; address: string;
  write?: (call: { address: string; abi?: readonly unknown[]; functionName: string; args: readonly unknown[] }, onSent?: (txid: string) => void) => Promise<string>;
  /** Solana only: sends instructions built by the page (the vault page), simulated first like `write`. */
  send?: (ixs: TransactionInstruction[], onSent?: (txid: string) => void) => Promise<string>;
  disconnect: () => Promise<void>;
  /** for the faucet page: sign nothing, only say which key */
  publicKey: PublicKey;
  /** The browser test wallet only: its secret key (base58, as Phantom and Solflare import it), for the backup the
   *  wallet menu shows on request (black-box 12-03 #18). Never logged, never sent anywhere. */
  exportKey?: () => string;
};
const chain = CLUSTER === "mainnet" ? "solana:mainnet" : CLUSTER === "devnet" ? "solana:devnet" : "solana:localnet";

export function listWallets(): WalletChoice[] {
  return getWallets().get().filter((w) => "solana:signAndSendTransaction" in w.features || "solana:signTransaction" in w.features).map((w) => ({ name: w.name, icon: w.icon, handle: w }));
}

/** Confirm by polling (no websocket). "Not seen yet" is reported as unconfirmed, never as failed. */
async function confirm(sig: string, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let st; try { st = (await connection.getSignatureStatuses([sig])).value[0]; } catch { st = undefined; }
    if (st?.err) {
      let logs: string[] = [];
      try { logs = (await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))?.meta?.logMessages ?? []; } catch {}
      throw Object.assign(new Error("Transaction failed: " + JSON.stringify(st.err)), { logs });
    }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw Object.assign(new Error("Not confirmed after " + timeoutMs / 1000 + "s. Check signature " + sig), { unconfirmed: true, txid: sig });
}

/** The pool's current day (requests at the chain's `now` belong to it) and the settled days that fill `user`'s pending
 *  entries in `tier` (booked by the same instruction). */
async function context(poolAddr: string, user: PublicKey, tier: number) {
  const [pb, cb, posb] = await getMany([new PublicKey(poolAddr), SYSVAR_CLOCK_PUBKEY, posPda(poolAddr, user.toBase58(), tier)]);
  if (!pb) throw new Error("pool not found");
  const p = decodePool(pb), now = clockOf(cb);
  const from = Math.max(p.openEpoch, p.lastSettled + 1, 1), ds: number[] = [];
  for (let d = from; d <= Math.min(p.lastScheduled, from + 20); d++) ds.push(d);
  const days = (await getMany(ds.map((d) => dayPda(poolAddr, d)))).map((b) => (b ? decodeDay(b) : null));
  const cur = days.find((d) => d && d.prevCutoff <= now && now < d.cutoff) ?? null;
  const cache = new Map<number, RDay | null>(); days.forEach((d) => d && cache.set(d.day, d));
  const book = new Set<number>();
  if (posb) for (const e of decodePos(posb).entries) { const s = await fillingDay(poolAddr, e.day, cache); if (s) book.add(s.day); }
  return { p, now, cur, cache, remaining: [...book].map((d) => ({ pubkey: dayPda(poolAddr, d), isSigner: false, isWritable: false })) };
}

async function buildIxs(user: PublicKey, call: { address: string; functionName: string; args: readonly unknown[] }): Promise<TransactionInstruction[]> {
  const pool = [...SPOOLS, ...SREPLAYS].find((x) => x.address === call.address);   // the demo replay pools too (2026-12-06)
  if (!pool) throw new Error("not one of this site's pools");
  const P = new PublicKey(pool.address), mint = new PublicKey(pool.token);
  const tokenProgram = (await connection.getAccountInfo(mint))!.owner;
  const userToken = await ataOf(pool, user.toBase58());
  const fn = call.functionName;
  if (fn === "claim") {
    const day = Number(call.args[1]), tier = Number(call.args[2]);
    const { remaining, cache } = await context(pool.address, user, tier);
    const s = await fillingDay(pool.address, day, cache);
    if (!s) throw new Error("this exit's close has not settled yet");
    const ix = await program.methods.claim(new BN(day)).accountsPartial({ pool: P, position: posPda(pool.address, user.toBase58(), tier), settledDay: dayPda(pool.address, s.day), vault: vaultPda(pool.address), mint, ownerToken: userToken, tokenProgram })
      .remainingAccounts(remaining.filter((r) => !r.pubkey.equals(dayPda(pool.address, s.day)))).instruction();
    return [createAssociatedTokenAccountIdempotentInstruction(user, userToken, user, mint, tokenProgram), ix];
  }
  const tier = Number(call.args[0]);
  const { cur, remaining } = await context(pool.address, user, tier);
  if (!cur) throw new Error("no trading day is open for requests right now");
  const base = { pool: P, day: dayPda(pool.address, cur.day), position: posPda(pool.address, user.toBase58(), tier) };
  if (fn === "requestDeposit") {
    return [await program.methods.requestDeposit(tier, new BN(String(call.args[1]))).accountsPartial({ ...base, vault: vaultPda(pool.address), mint, userToken, user, tokenProgram, systemProgram: SystemProgram.programId }).remainingAccounts(remaining).instruction()];
  }
  if (fn === "requestRedeem") return [await program.methods.requestRedeem(tier, new BN(String(call.args[1]))).accountsPartial({ ...base, user }).remainingAccounts(remaining).instruction()];
  if (fn === "cancelDeposit") return [await program.methods.cancelDeposit(tier, new BN(String(call.args[1] ?? 0))).accountsPartial({ ...base, vault: vaultPda(pool.address), mint, userToken, user, tokenProgram }).instruction()];
  throw new Error(`no ${fn} on Solana`);
}

function sessionFor(label: string, publicKey: PublicKey, signAndSend: (tx: Transaction) => Promise<string>, disconnect: () => Promise<void>): Session {
  const write: NonNullable<Session["write"]> = async (call, onSent) => send(await buildIxs(publicKey, call), onSent);
  const send: NonNullable<Session["send"]> = async (ixs, onSent) => {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    // simulate first: a request that would fail says why before the wallet asks to sign
    const sim = await connection.simulateTransaction(tx);
    if (sim.value.err) { const logs = sim.value.logs ?? []; throw Object.assign(new Error("This transaction would fail: " + JSON.stringify(sim.value.err)), { logs }); }
    const sig = await signAndSend(tx);
    onSent?.(sig);
    await confirm(sig);
    return sig;
  };
  return { label, address: publicKey.toBase58(), publicKey, write, send, disconnect };
}

const enc58 = (bytes: Uint8Array) => {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let x = 0n; for (const b of bytes) x = x * 256n + BigInt(b);
  let s = ""; while (x > 0n) { s = A[Number(x % 58n)] + s; x /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
};

export async function connectWallet(choice: WalletChoice): Promise<Session> {
  const w = choice.handle as Wallet;
  const { accounts } = await (w.features as any)["standard:connect"].connect();
  const acc: WalletAccount = accounts.find((a: WalletAccount) => a.chains.includes(chain as any)) ?? accounts[0];
  if (!acc) throw new Error("wallet returned no account");
  const publicKey = new PublicKey(acc.publicKey);
  const signAndSend = async (tx: Transaction) => {
    const f = w.features as any, bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    if (f["solana:signAndSendTransaction"]) { const [{ signature }] = await f["solana:signAndSendTransaction"].signAndSendTransaction({ account: acc, chain, transaction: bytes }); return enc58(signature); }
    const [{ signedTransaction }] = await f["solana:signTransaction"].signTransaction({ account: acc, chain, transaction: bytes });
    return connection.sendRawTransaction(signedTransaction, { skipPreflight: false });
  };
  return sessionFor(w.name, publicKey, signAndSend, async () => { try { await (w.features as any)["standard:disconnect"]?.disconnect(); } catch {} });
}

/** Test networks only: a burner key kept in this browser's localStorage. */
export function devWallet(): Session | null {
  if (CLUSTER === "mainnet") return null;
  let kp: Keypair;
  try {
    const raw = localStorage.getItem("sharepot.sperp.devwallet");
    kp = raw ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))) : Keypair.generate();
    localStorage.setItem("sharepot.sperp.devwallet", JSON.stringify(Array.from(kp.secretKey)));
  } catch { kp = Keypair.generate(); }
  const signAndSend = async (tx: Transaction) => {
    tx.sign(kp);
    for (let i = 0; ; i++) {
      try { return await connection.sendRawTransaction(tx.serialize()); }
      catch (e: any) { if (i >= 4 || !/429|rate limit/i.test(String(e?.message ?? e))) throw e; await new Promise((r) => setTimeout(r, 800 * 2 ** i)); }
    }
  };
  return { ...sessionFor("Test wallet (browser)", kp.publicKey, signAndSend, async () => {}), exportKey: () => enc58(kp.secretKey) };
}
