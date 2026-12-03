// SharePot vaults on Solana: the vault program's addresses, reads and instructions, shared by the keeper (keeper.mjs),
// the desk (desk.mjs), the site (../solana-perp/site.mjs), the demo bots and the scripts. The program and the mock USDC
// of a network come from its server/solana-perps.json entry: `vaultProgramId` and `usdcMint` (both empty = no vaults on
// that network yet). One vault per (perp pool, kind): kind 0 = stable (hedge tier), kind 1 = stock (Long 2x tier).
// PDAs and accounts: programs/sharepot-vault/SPEC.md.
import anchor from "@coral-xyz/anchor";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import idlJson from "../../idl/sharepot_vault.json" with { type: "json" };
import { cfg, conn, programId as perpProgramId, dayPda, posPda, vaultPda as perpVaultPda, tokenProgramOf } from "../solana-perp/chain.mjs";
import { withRetry } from "../retry.mjs";

const { AnchorProvider, Program, BN } = anchor;
const isB58 = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

export const STABLE = 0, STOCK = 1;
export const KIND_NAMES = ["stable", "stock"];
export const VAULT_PROGRAM_ID = isB58(cfg.vaultProgramId) ? new PublicKey(cfg.vaultProgramId) : null;
/** The network's mock (or real) USDC mint, or null before the vaults are set up. */
export const USDC_MINT = isB58(cfg.usdcMint) ? new PublicKey(cfg.usdcMint) : null;
/** Vaults are live on this network when both the program and the USDC mint are configured. */
export const VAULTS_ON = !!(VAULT_PROGRAM_ID && USDC_MINT);
const roProvider = new AnchorProvider(conn, { publicKey: PublicKey.default, signTransaction: async (t) => t, signAllTransactions: async (t) => t }, { commitment: "confirmed" });
export const vprogram = VAULT_PROGRAM_ID ? new Program({ ...idlJson, address: VAULT_PROGRAM_ID.toBase58() }, roProvider) : null;

const pk = (x) => new PublicKey(x);
const u64le = (n) => new BN(n).toArrayLike(Buffer, "le", 8);
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, VAULT_PROGRAM_ID)[0];
export const vaultAddr = (pool, kind) => pda([Buffer.from("vault"), pk(pool).toBuffer(), Buffer.from([kind])]);
export const authAddr = (vault) => pda([Buffer.from("auth"), pk(vault).toBuffer()]);
export const usdcAccAddr = (vault) => pda([Buffer.from("usdc"), pk(vault).toBuffer()]);
export const stockAccAddr = (vault) => pda([Buffer.from("stock"), pk(vault).toBuffer()]);
export const vdayAddr = (vault, d) => pda([Buffer.from("vday"), pk(vault).toBuffer(), u64le(d)]);
export const memberAddr = (vault, owner) => pda([Buffer.from("member"), pk(vault).toBuffer(), pk(owner).toBuffer()]);

/** The two vaults of a perp pool as the site lists them (addresses only; derived, no RPC). */
export function vaultList(pool) {
  if (!VAULTS_ON) return [];
  return [STABLE, STOCK].map((kind) => { const v = vaultAddr(pool.address, kind); return { kind, vault: v.toBase58(), authority: authAddr(v).toBase58(), usdcMint: USDC_MINT.toBase58() }; });
}

// ---------------------------------------------------------------- reads
const big = (v) => BigInt(v.toString());
const num = (v) => Number(v.toString());
export function normVault(a, address) {
  return {
    address: address?.toBase58?.() ?? address ?? null, kind: a.kind, perpPool: a.perpPool.toBase58(), tier: a.tier, admin: a.admin.toBase58(), keeper: a.keeper.toBase58(), desk: a.desk.toBase58(),
    usdcMint: a.usdcMint.toBase58(), stockMint: a.stockMint.toBase58(), usdcAccount: a.usdcAccount.toBase58(), stockAccount: a.stockAccount.toBase58(),
    usdcDecimals: a.usdcDecimals, stockDecimals: a.stockDecimals, valueScale: big(a.valueScale), tradeBoundBps: a.tradeBoundBps, exposureSlackBps: a.exposureSlackBps,
    paused: a.paused, capUsd: big(a.capUsd), totalShares: big(a.totalShares), queuedShares: big(a.queuedShares), pendingUsdc: big(a.pendingUsdc), pendingStock: big(a.pendingStock),
    owedUsdc: big(a.owedUsdc), openDays: a.openDays.slice(0, a.nOpen).map(num), lastNav: big(a.lastNav), lastPricedDay: num(a.lastPricedDay), lastValue: big(a.lastValue),
    stockLedger: big(a.stockLedger), pexits: a.pexits.slice(0, a.nPexits).map((x) => ({ day: num(x.day), red: big(x.red), redGen: x.redGen, exempt: x.exempt })),
    // appended 2026-12-03 (audit fixes): the USDC books and the desk-trade turnover cap (SPEC.md, Deviations 9 / 14):
    // turnover_used = what the daily part gave since turnover_day; flow_left = the allowance carried from priced deposits
    // less priced withdrawals (close_day, fix review R3-1)
    usdcLedger: big(a.usdcLedger ?? 0), turnoverBps: Number(a.turnoverBps ?? 0), turnoverDay: num(a.turnoverDay ?? 0), turnoverUsed: big(a.turnoverUsed ?? 0), flowLeft: big(a.flowLeft ?? 0),
  };
}
/** The vault's books (SPEC.md): what its accounts hold that it can explain — min(ledger, balance); gifts sent straight
 *  to its accounts are not in them — and its own part: net of what it owes members and of their unpriced deposits.
 *  `usdcOwn` is signed (below 0: it owes more than it holds); the program floors it at 0. */
export function booksOf(v, usdcBalance, stockBalance) {
  const usdcHeld = v.usdcLedger < usdcBalance ? v.usdcLedger : usdcBalance, stockHeld = v.stockLedger < stockBalance ? v.stockLedger : stockBalance;
  return { usdcHeld, stockHeld, usdcOwn: usdcHeld - v.owedUsdc - v.pendingUsdc, stockOwn: stockHeld > v.pendingStock ? stockHeld - v.pendingStock : 0n };
}
export function normVday(a) {
  return { day: num(a.day), depUsdc: big(a.depUsdc), depStock: big(a.depStock), redShares: big(a.redShares), priced: a.priced, value: big(a.value), depUsd: big(a.depUsd),
    sharesOut: big(a.sharesOut), usdcOut: big(a.usdcOut), nav: big(a.nav), navHi: big(a.navHi), totalShares: big(a.totalShares), pricedAtDay: num(a.pricedAtDay) };
}
export function normMember(a) {
  return { owner: a.owner.toBase58(), shares: big(a.shares), depDay: num(a.depDay), depUsdc: big(a.depUsdc), depStock: big(a.depStock), redDay: num(a.redDay), redShares: big(a.redShares), owedUsdc: big(a.owedUsdc) };
}
/** The vault of `kind` for `pool`, or null when it does not exist (yet). */
export async function readVault(pool, kind) {
  const addr = vaultAddr(pool.address, kind);
  const a = await withRetry(() => vprogram.account.vault.fetchNullable(addr, "confirmed"), 4, `${pool.label} vault ${kind}`);
  return a ? normVault(a, addr) : null;
}
/** VaultDays of `vault` for days `ds` (null for one that does not exist). */
export async function readVdays(vault, ds) {
  if (!ds.length) return [];
  const accs = await withRetry(() => vprogram.account.vaultDay.fetchMultiple(ds.map((d) => vdayAddr(vault, d)), "confirmed"), 4, "vault days");
  return accs.map((a) => (a ? normVday(a) : null));
}
export async function readMember(vault, owner) {
  const a = await withRetry(() => vprogram.account.member.fetchNullable(memberAddr(vault, owner), "confirmed"), 4, "member");
  return a ? normMember(a) : null;
}
/** Raw balance of a token account (0n when it does not exist). */
export async function balanceOf(account) {
  const r = await withRetry(() => conn.getTokenAccountBalance(pk(account), "confirmed").catch((e) => (/could not find account|Invalid param/i.test(String(e?.message)) ? null : Promise.reject(e))), 4, "token balance");
  return r ? BigInt(r.value.amount) : 0n;
}
export const usdcAta = (owner) => getAssociatedTokenAddressSync(USDC_MINT, pk(owner), true, TOKEN_PROGRAM_ID);

// ---------------------------------------------------------------- instructions
const meta = (pubkey, isWritable = false) => ({ pubkey: pk(pubkey), isSigner: false, isWritable });

/** Builders for one vault. `v` = normVault, `pool` = the chain.mjs pool entry. Every account is passed explicitly. */
export async function vaultIxs(pool, v) {
  const V = pk(v.address), P = pk(pool.address), auth = authAddr(V), stockTp = await tokenProgramOf(v.stockMint), usdcTp = await tokenProgramOf(v.usdcMint);
  const position = posPda(P, auth, v.tier), perpVault = perpVaultPda(P);
  const base = { vault: V, authority: auth, perpPool: P, usdcMint: pk(v.usdcMint), stockMint: pk(v.stockMint), usdcAccount: pk(v.usdcAccount), stockAccount: pk(v.stockAccount), usdcTokenProgram: usdcTp, stockTokenProgram: stockTp };
  const days = (ds) => ds.map((d) => meta(dayPda(P, d)));
  return {
    auth, position, stockTp, usdcTp,
    /** remaining: every open VaultDay up to the settled day (writable). */
    closeDay: (settledDay, openDays) => vprogram.methods.closeDay().accountsPartial({ vault: V, perpPool: P, settledDay: dayPda(P, settledDay), authority: auth, position, usdcAccount: base.usdcAccount, stockAccount: base.stockAccount })
      .remainingAccounts(openDays.map((d) => meta(vdayAddr(V, d), true))).instruction(),
    perpEnter: (keeper, day, amount, bookDays = []) => vprogram.methods.perpEnter(new BN(amount.toString())).accountsPartial({ vault: V, keeper, authority: auth, perpPool: P, day: dayPda(P, day), position, perpVault, stockMint: base.stockMint,
      stockAccount: base.stockAccount, usdcAccount: base.usdcAccount, stockTokenProgram: stockTp, systemProgram: SystemProgram.programId, perpProgram: perpProgramId }).remainingAccounts(days(bookDays)).instruction(),
    /** `desk` signs too for the stable vault (it cannot be taken out of its hedge by the keeper alone); null for the stock vault. */
    perpExit: (keeper, day, shares, bookDays = [], desk = null) => vprogram.methods.perpExit(new BN(shares.toString())).accountsPartial({ vault: V, keeper, desk, authority: auth, perpPool: P, day: dayPda(P, day), position, perpProgram: perpProgramId })
      .remainingAccounts(days(bookDays)).instruction(),
    /** The admin's only (emergencies); the keeper never cancels (audit F-D). */
    perpCancel: (admin, day, amount) => vprogram.methods.perpCancel(new BN(amount.toString())).accountsPartial({ vault: V, admin, authority: auth, perpPool: P, day: dayPda(P, day), position, perpVault, stockMint: base.stockMint,
      stockAccount: base.stockAccount, stockTokenProgram: stockTp, perpProgram: perpProgramId }).instruction(),
    /** Stable vault: buys `stockOut` from the desk for `usdcIn` of its own USDC and enters exactly what arrived into its
     *  hedge for perp day `day`, in one instruction (keeper and desk sign). `bookDays` as perp_enter. */
    hedgeBuy: (keeper, desk, day, usdcIn, stockOut, deskUsdc, deskStock, bookDays = []) => vprogram.methods.hedgeBuy(new BN(usdcIn.toString()), new BN(stockOut.toString())).accountsPartial({ vault: V, keeper, desk, authority: auth, perpPool: P,
      day: dayPda(P, day), position, perpVault, usdcMint: base.usdcMint, stockMint: base.stockMint, usdcAccount: base.usdcAccount, stockAccount: base.stockAccount, deskUsdc, deskStock,
      usdcTokenProgram: usdcTp, stockTokenProgram: stockTp, systemProgram: SystemProgram.programId, perpProgram: perpProgramId }).remainingAccounts(days(bookDays)).instruction(),
    /** The admin's way out of Insolvent: USDC from its own account into the vault's books (a plain transfer is ignored). */
    topUp: (admin, amount, adminUsdc) => vprogram.methods.topUp(new BN(amount.toString())).accountsPartial({ vault: V, admin, usdcMint: base.usdcMint, usdcAccount: base.usdcAccount, adminUsdc, usdcTokenProgram: usdcTp }).instruction(),
    perpClaim: (dayNo, settledDay, bookDays = []) => vprogram.methods.perpClaim(new BN(dayNo)).accountsPartial({ vault: V, authority: auth, perpPool: P, position, settledDay: dayPda(P, settledDay), perpVault, stockMint: base.stockMint,
      stockAccount: base.stockAccount, stockTokenProgram: stockTp, perpProgram: perpProgramId }).remainingAccounts(days(bookDays)).instruction(),
    resolveExit: (dayNo, settledDay) => vprogram.methods.resolveExit(new BN(dayNo)).accountsPartial({ vault: V, authority: auth, position, settledDay: dayPda(P, settledDay), stockAccount: base.stockAccount }).instruction(),
    /** Moves the whole balance of another token account of the Authority (`from`, of `mint`) into the vault's own. */
    sweep: (mint, from) => { const usdc = pk(mint).equals(base.usdcMint); return vprogram.methods.sweep().accountsPartial({ vault: V, authority: auth, mint: pk(mint), from: pk(from), to: usdc ? base.usdcAccount : base.stockAccount, tokenProgram: usdc ? usdcTp : stockTp }).instruction(); },
    trade: (keeper, desk, buyStock, amountIn, amountOut, deskUsdc, deskStock) => vprogram.methods.trade(buyStock, new BN(amountIn.toString()), new BN(amountOut.toString())).accountsPartial({ vault: V, keeper, desk, perpPool: P, authority: auth, position,
      usdcMint: base.usdcMint, stockMint: base.stockMint, usdcAccount: base.usdcAccount, stockAccount: base.stockAccount, deskUsdc, deskStock, usdcTokenProgram: usdcTp, stockTokenProgram: stockTp }).instruction(),
    /** Stable vault: the desk alone buys `amountIn` of its loose stock for `amountOut` USDC (so a keeper cannot keep it unhedged). */
    deskSell: (desk, amountIn, amountOut, deskUsdc, deskStock) => vprogram.methods.deskSell(new BN(amountIn.toString()), new BN(amountOut.toString())).accountsPartial({ vault: V, desk, perpPool: P, authority: auth, position,
      usdcMint: base.usdcMint, stockMint: base.stockMint, usdcAccount: base.usdcAccount, stockAccount: base.stockAccount, deskUsdc, deskStock, usdcTokenProgram: usdcTp, stockTokenProgram: stockTp }).instruction(),
    // members (scripts, bots, tests): `book` = priced VaultDays of the member's pending requests
    deposit: (user, day, usdcAmount, stockAmount, book = []) => vprogram.methods.deposit(new BN(usdcAmount.toString()), new BN(stockAmount.toString())).accountsPartial({ vault: V, perpPool: P, day: dayPda(P, day), vday: vdayAddr(V, day), member: memberAddr(V, user),
      usdcMint: base.usdcMint, stockMint: base.stockMint, usdcAccount: base.usdcAccount, stockAccount: base.stockAccount,
      userUsdc: usdcAmount > 0n ? getAssociatedTokenAddressSync(base.usdcMint, pk(user), false, usdcTp) : null, userStock: stockAmount > 0n ? getAssociatedTokenAddressSync(base.stockMint, pk(user), false, stockTp) : null,
      user: pk(user), usdcTokenProgram: usdcTp, stockTokenProgram: stockTp, systemProgram: SystemProgram.programId }).remainingAccounts(book.map((d) => meta(vdayAddr(V, d)))).instruction(),
    withdraw: (user, day, shares, book = []) => vprogram.methods.withdraw(new BN(shares.toString())).accountsPartial({ vault: V, perpPool: P, day: dayPda(P, day), vday: vdayAddr(V, day), member: memberAddr(V, user), user: pk(user), systemProgram: SystemProgram.programId })
      .remainingAccounts(book.map((d) => meta(vdayAddr(V, d)))).instruction(),
    claim: (owner, book = []) => vprogram.methods.claim().accountsPartial({ vault: V, member: memberAddr(V, owner), authority: auth, usdcMint: base.usdcMint, usdcAccount: base.usdcAccount,
      ownerUsdc: getAssociatedTokenAddressSync(base.usdcMint, pk(owner), false, usdcTp), usdcTokenProgram: usdcTp }).remainingAccounts(book.map((d) => meta(vdayAddr(V, d)))).instruction(),
    syncMember: (owner, book = []) => vprogram.methods.syncMember().accountsPartial({ vault: V, member: memberAddr(V, owner) }).remainingAccounts(book.map((d) => meta(vdayAddr(V, d)))).instruction(),
  };
}

/** A member's shares including a priced deposit not booked yet (what a withdrawal may ask for once it books it):
 *  the program's book_member, rounded down. `v` = normVault, `m` = normMember. */
export async function memberShares(v, m) {
  if (!m) return 0n;
  let sh = m.shares;
  if (m.depDay) {
    const [vd] = await readVdays(v.address, [m.depDay]);
    if (vd?.priced && vd.depUsd > 0n) {
      const num = vd.value * 10n ** BigInt(v.usdcDecimals), den = v.valueScale * 10n ** BigInt(v.stockDecimals);
      sh += ((m.depUsdc + (m.depStock * num) / den) * vd.sharesOut) / vd.depUsd;
    }
  }
  return sh;
}

/** The priced VaultDays a member's pending deposit / withdrawal needs to be booked (what a client passes). */
export async function memberBookDays(v, owner) {
  const m = await readMember(v.address, owner);
  if (!m) return [];
  const ds = [...new Set([m.depDay, m.redDay].filter((d) => d > 0))];
  const vds = await readVdays(v.address, ds);
  return ds.filter((d, i) => vds[i]?.priced);
}
