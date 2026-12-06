// SharePot vaults on Solana: the reads and the member instructions of the sharepot-vault program
// (programs/sharepot-vault/SPEC.md) for the vault page (/vault) and the vault rows of the pool page, plus the keeper's
// plan (/api/vault-plan, server/solana-vault/INTERFACE.md). Everything a member is shown is computed here from the
// accounts themselves, the same arithmetic as the program's close_day, at the pool's latest settled close: the vault's
// books (min(ledger, balance): tokens sent straight to its accounts are not counted) and the virtual holder of its
// share price (SPEC.md, Deviations 9).
import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import vidl from "../../idl/sharepot_vault.json";
import { SYSVAR_CLOCK_PUBKEY, clockOf, connection, dayPda, decodeDay, decodePool, decodePos, fillingDay, getMany, isB58, posPda, type RDay, type RPool, type SPool } from "./sperp-chain";

export const VAULT_PROGRAM_ID = new PublicKey((import.meta.env.VITE_SVAULT_PROGRAM_ID as string | undefined) ?? (vidl as any).address);
const ro = new AnchorProvider(connection, { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t } as any, { commitment: "confirmed" });
export const vprogram = new Program({ ...(vidl as any), address: VAULT_PROGRAM_ID.toBase58() } as Idl, ro);
const coder = (vprogram as any).coder.accounts;

export const STABLE = 0, STOCK = 1;
export type Kind = typeof STABLE | typeof STOCK;
export const KINDS: Kind[] = [STABLE, STOCK];
/** Shares per USDC raw unit at a vault's first close (state.rs INITIAL_SHARES): a share is shown as 10^(6+usdc decimals)
 *  raw shares, worth $1.00 at the start, so its price is the vault's growth since then. */
const INITIAL_SHARES = 1_000_000n;
/** The program's virtual holder (state.rs VIRTUAL_SHARES / VIRTUAL_USD): in every price, VS more shares and VA more USDC. */
const VS = 1_000_000n, VA = 1n;

const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, VAULT_PROGRAM_ID)[0];
const le8 = (n: number) => new BN(n).toArrayLike(Buffer, "le", 8);
export const vaultAddr = (pool: string, kind: number) => pda([Buffer.from("vault"), new PublicKey(pool).toBuffer(), Buffer.from([kind])]);
export const authAddr = (vault: PublicKey) => pda([Buffer.from("auth"), vault.toBuffer()]);
export const vdayAddr = (vault: PublicKey, d: number) => pda([Buffer.from("vday"), vault.toBuffer(), le8(d)]);
export const memberAddr = (vault: PublicKey, owner: PublicKey) => pda([Buffer.from("member"), vault.toBuffer(), owner.toBuffer()]);

const big = (v: any) => BigInt(v.toString());
const num = (v: any) => Number(v.toString());
export type RVault = {
  kind: number; perpPool: string; tier: number; admin: string; keeper: string; desk: string; usdcMint: string; stockMint: string; usdcAccount: string; stockAccount: string;
  usdcDecimals: number; stockDecimals: number; valueScale: bigint; tradeBoundBps: number; exposureSlackBps: number; paused: boolean; capUsd: bigint;
  totalShares: bigint; queuedShares: bigint; pendingUsdc: bigint; pendingStock: bigint; owedUsdc: bigint; openDays: number[]; lastNav: bigint; lastPricedDay: number; lastValue: bigint;
  /** The books: stock / USDC in its accounts it can explain (gifts are not in them). */
  stockLedger: bigint; usdcLedger: bigint;
  /** The desk-trade turnover cap (SPEC.md trade): bps of its value a day, what the daily part gave since `turnoverDay`,
   *  and the allowance carried from priced deposits. */
  turnoverBps: number; turnoverDay: number; turnoverUsed: bigint; flowLeft: bigint;
};
export type RMember = { shares: bigint; depDay: number; depUsdc: bigint; depStock: bigint; redDay: number; redShares: bigint; owedUsdc: bigint };
export type RVaultDay = { day: number; depUsdc: bigint; depStock: bigint; redShares: bigint; priced: boolean; value: bigint; depUsd: bigint; sharesOut: bigint; usdcOut: bigint; nav: bigint; totalShares: bigint; pricedAtDay: number };
const decodeVault = (b: Buffer): RVault => {
  const a = coder.decode("vault", b);
  return { kind: a.kind, perpPool: a.perpPool.toBase58(), tier: a.tier, admin: a.admin.toBase58(), keeper: a.keeper.toBase58(), desk: a.desk.toBase58(), usdcMint: a.usdcMint.toBase58(), stockMint: a.stockMint.toBase58(),
    usdcAccount: a.usdcAccount.toBase58(), stockAccount: a.stockAccount.toBase58(), usdcDecimals: a.usdcDecimals, stockDecimals: a.stockDecimals, valueScale: big(a.valueScale), tradeBoundBps: a.tradeBoundBps,
    exposureSlackBps: a.exposureSlackBps, paused: a.paused, capUsd: big(a.capUsd), totalShares: big(a.totalShares), queuedShares: big(a.queuedShares), pendingUsdc: big(a.pendingUsdc), pendingStock: big(a.pendingStock),
    owedUsdc: big(a.owedUsdc), openDays: a.openDays.slice(0, a.nOpen).map(num), lastNav: big(a.lastNav), lastPricedDay: num(a.lastPricedDay), lastValue: big(a.lastValue),
    stockLedger: big(a.stockLedger), usdcLedger: big(a.usdcLedger ?? 0), turnoverBps: Number(a.turnoverBps ?? 0), turnoverDay: num(a.turnoverDay ?? 0), turnoverUsed: big(a.turnoverUsed ?? 0), flowLeft: big(a.flowLeft ?? 0) };
};
const decodeMember = (b: Buffer): RMember => {
  const a = coder.decode("member", b);
  return { shares: big(a.shares), depDay: num(a.depDay), depUsdc: big(a.depUsdc), depStock: big(a.depStock), redDay: num(a.redDay), redShares: big(a.redShares), owedUsdc: big(a.owedUsdc) };
};
const decodeVaultDay = (b: Buffer): RVaultDay => {
  const a = coder.decode("vaultDay", b);
  return { day: num(a.day), depUsdc: big(a.depUsdc), depStock: big(a.depStock), redShares: big(a.redShares), priced: a.priced, value: big(a.value), depUsd: big(a.depUsd), sharesOut: big(a.sharesOut),
    usdcOut: big(a.usdcOut), nav: big(a.nav), totalShares: big(a.totalShares), pricedAtDay: num(a.pricedAtDay) };
};
/** A token account's balance (classic and Token-2022 accounts both keep it at byte 64); 0 when it does not exist. */
const amountOf = (b: Buffer | null) => (b && b.length >= 72 ? b.readBigUInt64LE(64) : 0n);

// ---------------------------------------------------------------- money arithmetic (engine.rs, rounded down)
/** USDC raw units of `x` raw stock units at perp value `value` (engine.rs usd()). */
export const usdOf = (v: RVault, x: bigint, value: bigint) => (v.valueScale > 0n ? (x * value * 10n ** BigInt(v.usdcDecimals)) / (v.valueScale * 10n ** BigInt(v.stockDecimals)) : 0n);
/** Raw shares in one shown share ($1.00 at the vault's first close). */
export const unitOf = (v: RVault) => INITIAL_SHARES * 10n ** BigInt(v.usdcDecimals);
/** USD per shown share for a NAV over `total` raw shares (what a share is paid at a close: (NAV + VA) / (total + VS));
 *  $1.00 before the first close. */
export const perUnit = (v: RVault, nav: bigint, total: bigint) => (total > 0n ? Number((unitOf(v) * (nav + VA) * 1_000_000n) / (total + VS)) / 1_000_000 / 10 ** v.usdcDecimals : 1);
/** USDC raw units `shares` would be paid at a close with this NAV (engine.rs close_day usdc_out, rounded down). */
export const payout = (nav: bigint | null, total: bigint, shares: bigint) => (nav != null && nav >= 0n && total > 0n ? (shares * (nav + VA)) / (total + VS) : 0n);
/** The shares that pay `usdc` at a close with this NAV (the inverse of payout, rounded down). */
export const sharesFor = (nav: bigint | null, total: bigint, usdc: bigint) => (nav != null && nav >= 0n && total > 0n ? (usdc * (total + VS)) / (nav + VA) : 0n);
export const usdNum = (v: RVault, raw: bigint) => Number(raw) / 10 ** v.usdcDecimals;
export const sharesNum = (v: RVault, raw: bigint) => Number(raw) / Number(unitOf(v));

// ---------------------------------------------------------------- the vaults of a pool
export type VaultView = {
  kind: Kind; address: string; authority: string; v: RVault;
  usdcBal: bigint; stockBal: bigint;
  /** What its books count of those balances (min(ledger, balance)); a claim is paid when usdcHeld ≥ pending + owed. */
  usdcHeld: bigint; stockHeld: bigint;
  /** Stock tokens in the pool: its tier position (booked + filled entries), entries still waiting for a close, exits
   *  (filled ones at what they pay, waiting ones at today's share value), and, for a treasury vault, the fee shares. */
  inPool: bigint; entering: bigint; exiting: bigint; feeTok: bigint;
  /** What the vault is worth now at the pool's latest settled close, members' unpriced deposits and owed USDC left
   *  out (close_day's NAV); null when that is below zero. */
  nav: bigint | null; navPerUnit: number | null;
  /** The stock exposure of that NAV (1 = moves like the stock), and the part of its pool position someone is across. */
  exposure: number; matched: number;
};
export type Vaults = { pool: RPool; now: number; days: Map<number, RDay | null>; stable: VaultView | null; stock: VaultView | null };

const sideFill = (p: RPool, isLong: boolean) => {
  let L = 0, S = 0;
  for (const t of p.tiers) { const x = t.c * Number(t.held); if (t.isLong) L += x; else S += x; }
  const side = isLong ? L : S;
  return side > 0 ? Math.min(L, S) / side : 0;
};

/** Both vaults of `pool` (null where none exists yet) with their money now. Three or four batched reads. */
export async function loadVaults(pool: SPool, cache = new Map<number, RDay | null>()): Promise<Vaults> {
  const keys = KINDS.map((k) => vaultAddr(pool.address, k));
  const [pb, cb, ...vbs] = await getMany([new PublicKey(pool.address), SYSVAR_CLOCK_PUBKEY, ...keys]);
  if (!pb) throw new Error("could not read the pool");
  const p = decodePool(pb), now = clockOf(cb);
  const vs = vbs.map((b) => (b ? decodeVault(b) : null));
  const auths = keys.map((k) => authAddr(k));
  const extra = await getMany(vs.flatMap((v, i) => (v ? [new PublicKey(v.usdcAccount), new PublicKey(v.stockAccount), posPda(pool.address, auths[i].toBase58(), v.tier)] : [])));
  let k = 0;
  const views: (VaultView | null)[] = [];
  for (let i = 0; i < vs.length; i++) {
    const v = vs[i];
    if (!v) { views.push(null); continue; }
    const [ub, sb, posb] = [extra[k++], extra[k++], extra[k++]];
    const auth = auths[i].toBase58(), t = p.tiers[v.tier];
    const toTok = (sh: bigint) => (t && t.shares > 0n ? (sh * t.held) / t.shares : 0n);
    let shares = 0n, entering = 0n, exiting = 0n;
    if (posb && t) {
      const pos = decodePos(posb);
      if (pos.gen === t.gen) shares += pos.shares;
      for (const e of pos.entries) {
        const s = await fillingDay(pool.address, e.day, cache);
        if (s) { const bt = s.batches[v.tier][e.exempt ? 1 : 0]; if (bt.depIn > 0n && bt.gen === t.gen) shares += (e.dep * bt.sharesOut) / bt.depIn; }
        else entering += e.dep;
      }
      for (const x of pos.exits) {
        const s = await fillingDay(pool.address, x.day, cache);
        if (s) { const bt = s.batches[v.tier][x.exempt ? 1 : 0]; if (x.redGen === bt.gen && bt.redIn > 0n) exiting += (x.red * bt.tokensOut) / bt.redIn; }
        else if (x.redGen === t.gen) exiting += toTok(x.red);
      }
    }
    const feeTok = t && v.tier === p.hedgeTier && p.treasury === auth && p.feeGen === t.gen ? toTok(p.feeShares) : 0n;
    const inPool = toTok(shares);
    const usdcBal = amountOf(ub), stockBal = amountOf(sb), V = p.lastValue;
    const usdcHeld = v.usdcLedger < usdcBal ? v.usdcLedger : usdcBal, stockHeld = v.stockLedger < stockBal ? v.stockLedger : stockBal;
    const assets = usdcHeld + usdOf(v, stockHeld + inPool + entering + exiting + feeTok, V) - v.owedUsdc;
    const navRaw = assets - (v.pendingUsdc + usdOf(v, v.pendingStock, V));
    const nav = navRaw >= 0n ? navRaw : null;
    const f = t ? sideFill(p, t.isLong) : 0;
    const lev = t ? (t.isLong ? 1 + t.c * f : 1 - t.c * f) : 1;
    // stock it holds outright (members' unpriced stock deposits are theirs, not the vault's), plus its pool position
    const own = stockHeld > v.pendingStock ? stockHeld - v.pendingStock : 0n;
    const expUsd = usdNum(v, usdOf(v, own + entering + exiting, V)) + usdNum(v, usdOf(v, inPool + feeTok, V)) * lev;
    const navUsd = nav != null ? usdNum(v, nav) : 0;
    views.push({ kind: i as Kind, address: keys[i].toBase58(), authority: auth, v, usdcBal, stockBal, usdcHeld, stockHeld, inPool, entering, exiting, feeTok, nav,
      navPerUnit: nav != null && (v.totalShares === 0n || nav > 0n) ? perUnit(v, nav, v.totalShares) : null, exposure: navUsd > 0 ? expUsd / navUsd : 0, matched: f });
  }
  return { pool: p, now, days: cache, stable: views[STABLE], stock: views[STOCK] };
}

// ---------------------------------------------------------------- days
/** The perp days not settled yet (last settled + 1 … last scheduled), into `cache`. */
export async function loadOpenDays(pool: SPool, p: RPool, cache: Map<number, RDay | null>) {
  const ds: number[] = [];
  for (let d = Math.max(1, p.lastSettled + 1); d <= Math.min(p.lastScheduled, p.lastSettled + 12); d++) if (!cache.has(d)) ds.push(d);
  const bufs = await getMany(ds.map((d) => dayPda(pool.address, d)));
  ds.forEach((d, i) => cache.set(d, bufs[i] ? decodeDay(bufs[i]!) : null));
}
/** The perp day a member request made at `now` belongs to (engine.rs request_day): the scheduled day whose member
 *  window [prev cutoff − lead, cutoff − lead) holds `now`; null when it is not scheduled yet (NoDayScheduled). */
export function requestDay(p: RPool, cache: Map<number, RDay | null>, now: number): RDay | null {
  const L = p.userLeadSecs;
  if (now >= p.lastCutoff - L) return null;
  for (let d = p.lastSettled + 1; d <= p.lastScheduled; d++) {
    const day = cache.get(d);
    if (day && day.state === 1 && day.prevCutoff - L <= now && now < day.cutoff - L) return day;
  }
  return null;
}
/** The close a request of day `d` is priced at: its own, or the one it rolled into after skipped days. */
export async function closeOf(pool: SPool, d: number, cache: Map<number, RDay | null>): Promise<RDay | null> {
  let cur = d;
  for (let i = 0; i < 64; i++) {
    if (!cache.has(cur)) { const [b] = await getMany([dayPda(pool.address, cur)]); cache.set(cur, b ? decodeDay(b) : null); }
    const day = cache.get(cur);
    if (!day) return null;
    if (day.state === 4 && day.rolledTo) { cur = day.rolledTo; continue; }
    return day;
  }
  return null;
}

/** Every priced VaultDay of a vault among the last `n` perp days, oldest first (one read per 100 days). */
export async function loadHistory(view: VaultView, lastDay: number, n = 200): Promise<RVaultDay[]> {
  const ds: number[] = []; for (let d = Math.max(1, lastDay - n + 1); d <= lastDay; d++) ds.push(d);
  const vk = new PublicKey(view.address);
  const bufs = await getMany(ds.map((d) => vdayAddr(vk, d)));
  return bufs.map((b) => (b ? decodeVaultDay(b) : null)).filter((x): x is RVaultDay => !!x && x.priced).sort((a, b) => a.pricedAtDay - b.pricedAtDay || a.day - b.day);
}

// ---------------------------------------------------------------- a member
export type MemberView = {
  exists: boolean; m: RMember;
  /** Shares now, counting a deposit already priced but not booked yet (booked by the member's next transaction or Sync). */
  shares: bigint;
  /** USDC to claim, counting a withdrawal already priced but not booked. */
  owed: bigint;
  /** A deposit / withdrawal waiting for its close (null when none, or already priced). */
  dep: { day: number; usdc: bigint; stock: bigint } | null;
  red: { day: number; shares: bigint } | null;
  /** A priced request the member's account still has to book (Sync does it; any deposit, withdrawal or claim too). */
  unbooked: boolean;
  /** The priced VaultDays to pass along with any member instruction (they get booked). */
  book: PublicKey[];
  usdcBal: bigint; stockBal: bigint; usdcAta: string; stockAta: string;
};
const mints = new Map<string, PublicKey>();
export async function tokenProgramOf(mint: string) {
  if (!mints.has(mint)) { const a = await connection.getAccountInfo(new PublicKey(mint)); if (!a) throw new Error("token mint not found"); mints.set(mint, a.owner); }
  return mints.get(mint)!;
}
export async function loadMember(view: VaultView, owner: string): Promise<MemberView> {
  const v = view.v, o = new PublicKey(owner), vk = new PublicKey(view.address);
  const [up, sp] = await Promise.all([tokenProgramOf(v.usdcMint), tokenProgramOf(v.stockMint)]);
  const usdcAta = getAssociatedTokenAddressSync(new PublicKey(v.usdcMint), o, false, up), stockAta = getAssociatedTokenAddressSync(new PublicKey(v.stockMint), o, false, sp);
  const [mb, ub, sb] = await getMany([memberAddr(vk, o), usdcAta, stockAta]);
  const m = mb ? decodeMember(mb) : { shares: 0n, depDay: 0, depUsdc: 0n, depStock: 0n, redDay: 0, redShares: 0n, owedUsdc: 0n };
  const want = [...new Set([m.depDay, m.redDay].filter((d) => d > 0))];
  const vds = new Map<number, RVaultDay>();
  (await getMany(want.map((d) => vdayAddr(vk, d)))).forEach((b, i) => { if (b) vds.set(want[i], decodeVaultDay(b)); });
  let shares = m.shares, owed = m.owedUsdc, dep: MemberView["dep"] = null, red: MemberView["red"] = null, unbooked = false;
  const book: PublicKey[] = [];
  const dvd = vds.get(m.depDay), rvd = vds.get(m.redDay);
  if (m.depDay) {
    if (dvd?.priced) { const mu = m.depUsdc + usdOf(v, m.depStock, dvd.value); if (dvd.depUsd > 0n) shares += (mu * dvd.sharesOut) / dvd.depUsd; unbooked = true; book.push(vdayAddr(vk, m.depDay)); }
    else dep = { day: m.depDay, usdc: m.depUsdc, stock: m.depStock };
  }
  if (m.redDay) {
    if (rvd?.priced) { if (rvd.redShares > 0n) owed += (m.redShares * rvd.usdcOut) / rvd.redShares; unbooked = true; if (m.redDay !== m.depDay || !dvd?.priced) book.push(vdayAddr(vk, m.redDay)); }
    else red = { day: m.redDay, shares: m.redShares };
  }
  return { exists: !!mb, m, shares, owed, dep, red, unbooked, book, usdcBal: amountOf(ub), stockBal: amountOf(sb), usdcAta: usdcAta.toBase58(), stockAta: stockAta.toBase58() };
}

// ---------------------------------------------------------------- member instructions
const ro_ = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
async function programs(v: RVault) { const [u, s] = await Promise.all([tokenProgramOf(v.usdcMint), tokenProgramOf(v.stockMint)]); return { usdcTokenProgram: u, stockTokenProgram: s }; }

export async function depositIx(view: VaultView, mv: MemberView, user: PublicKey, day: number, usdc: bigint, stock: bigint): Promise<TransactionInstruction[]> {
  const v = view.v, vk = new PublicKey(view.address), tp = await programs(v);
  return [await vprogram.methods.deposit(new BN(usdc.toString()), new BN(stock.toString())).accountsPartial({
    vault: vk, perpPool: new PublicKey(v.perpPool), day: dayPda(v.perpPool, day), vday: vdayAddr(vk, day), member: memberAddr(vk, user),
    usdcMint: new PublicKey(v.usdcMint), stockMint: new PublicKey(v.stockMint), usdcAccount: new PublicKey(v.usdcAccount), stockAccount: new PublicKey(v.stockAccount),
    userUsdc: usdc > 0n ? new PublicKey(mv.usdcAta) : null, userStock: stock > 0n ? new PublicKey(mv.stockAta) : null, user, ...tp, systemProgram: SystemProgram.programId,
  } as any).remainingAccounts(mv.book.map(ro_)).instruction()];
}
export async function withdrawIx(view: VaultView, mv: MemberView, user: PublicKey, day: number, shares: bigint): Promise<TransactionInstruction[]> {
  const v = view.v, vk = new PublicKey(view.address);
  return [await vprogram.methods.withdraw(new BN(shares.toString())).accountsPartial({
    vault: vk, perpPool: new PublicKey(v.perpPool), day: dayPda(v.perpPool, day), vday: vdayAddr(vk, day), member: memberAddr(vk, user), user, systemProgram: SystemProgram.programId,
  }).remainingAccounts(mv.book.map(ro_)).instruction()];
}
export async function claimIx(view: VaultView, mv: MemberView, user: PublicKey): Promise<TransactionInstruction[]> {
  const v = view.v, vk = new PublicKey(view.address), up = await tokenProgramOf(v.usdcMint), usdcMint = new PublicKey(v.usdcMint), ata = new PublicKey(mv.usdcAta);
  return [createAssociatedTokenAccountIdempotentInstruction(user, ata, user, usdcMint, up),
    await vprogram.methods.claim().accountsPartial({ vault: vk, member: memberAddr(vk, user), authority: new PublicKey(view.authority), usdcMint, usdcAccount: new PublicKey(v.usdcAccount), ownerUsdc: ata, usdcTokenProgram: up })
      .remainingAccounts(mv.book.map(ro_)).instruction()];
}
export async function syncIx(view: VaultView, mv: MemberView, user: PublicKey): Promise<TransactionInstruction[]> {
  const vk = new PublicKey(view.address);
  return [await vprogram.methods.syncMember().accountsPartial({ vault: vk, member: memberAddr(vk, user) }).remainingAccounts(mv.book.map(ro_)).instruction()];
}

// ---------------------------------------------------------------- the keeper's plan (GET /api/vault-plan)
export type PlanAction = "stay-out" | "wait" | "enter" | "top-up" | "hold" | "reduce" | "exit";
export type PlanVault = { vault: string; kind: number; inPool: bigint; action: PlanAction; amount: bigint; reason: string; navUsd: bigint; exposure: number };
export type Plan = {
  at: number; pool: string; day: number; userCutoff: number; cutoff: number; final: boolean; value: bigint;
  others: { long: bigint; short: bigint }; streak: { long: number; short: number };
  vaults: { stable: PlanVault | null; stock: PlanVault | null };
  forecast: { long: bigint; short: bigint; matchedLong: number; matchedShort: number; fundingBpsPerDay: number; payer: "long" | "short" | "none" };
};
const ACTIONS = new Set(["stay-out", "wait", "enter", "top-up", "hold", "reduce", "exit"]);
const raw = (x: unknown) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? BigInt(x) : typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : null);
const fin = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const planVault = (x: any): PlanVault | null => {
  if (!x || typeof x !== "object" || !ACTIONS.has(x.action)) return null;
  const inPool = raw(x.inPool), amount = raw(x.amount), navUsd = raw(x.navUsd), exposure = fin(x.exposure);
  if (inPool == null || amount == null || navUsd == null || exposure == null) return null;
  return { vault: isB58(x.vault) ? x.vault : "", kind: Number(x.kind), inPool, action: x.action, amount, reason: typeof x.reason === "string" ? x.reason.slice(0, 300) : "", navUsd, exposure };
};
/** The keeper's plan for the open close, checked field by field; null when there is none (the server answers null
 *  when it is missing or older than 15 minutes) or it is malformed. */
export async function fetchPlan(pool: string): Promise<Plan | null> {
  let j: any;
  try { const r = await fetch(`/api/vault-plan?pool=${encodeURIComponent(pool)}`, { headers: { accept: "application/json" }, cache: "no-store" }); if (!r.ok) return null; j = await r.json(); } catch { return null; }
  if (!j || typeof j !== "object" || !isB58(j.pool) || j.pool !== pool) return null;
  const f = j.forecast ?? {}, long = raw(f.long), short = raw(f.short), oL = raw(j.others?.long), oS = raw(j.others?.short), value = raw(j.value);
  const ml = fin(f.matchedLong), ms = fin(f.matchedShort), fb = fin(f.fundingBpsPerDay);
  if ([long, short, oL, oS, value].some((x) => x == null) || ml == null || ms == null || fb == null || ![j.at, j.day, j.userCutoff, j.cutoff].every((x) => Number.isSafeInteger(x))) return null;
  return { at: j.at, pool: j.pool, day: j.day, userCutoff: j.userCutoff, cutoff: j.cutoff, final: j.final === true, value: value!,
    others: { long: oL!, short: oS! }, streak: { long: Number(j.streak?.long) || 0, short: Number(j.streak?.short) || 0 },
    vaults: { stable: planVault(j.vaults?.stable), stock: planVault(j.vaults?.stock) },
    forecast: { long: long!, short: short!, matchedLong: ml, matchedShort: ms, fundingBpsPerDay: fb, payer: f.payer === "long" || f.payer === "short" ? f.payer : "none" } };
}

/** The formulas of the forecast (INTERFACE.md): each side's matched part and the funding per day, in bps. */
export const forecastOf = (L: number, S: number, fundingBps: number) => ({
  matchedLong: L > 0 ? Math.min(1, S / L) : 0, matchedShort: S > 0 ? Math.min(1, L / S) : 0,
  fundingBpsPerDay: L + S > 0 ? (fundingBps * Math.abs(L - S)) / (L + S) : 0, payer: (L > S ? "long" : S > L ? "short" : "none") as "long" | "short" | "none",
});
