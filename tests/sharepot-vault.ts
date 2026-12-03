// End-to-end test of the SharePot vaults on a local validator with both programs loaded: a classic-SPL mock USDC,
// a Token-2022 mock xStock, one perp pool with days a few seconds long on the chain's own clock, and both vaults
// on it. The money rules are tested natively (programs/sharepot-vault/src/engine/tests.rs); this covers the
// accounts, PDAs, token and perp CPIs, the member/keeper windows and the refusals. Run: scripts/test-vault-local.sh
import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import {
  Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL, Transaction, SYSVAR_CLOCK_PUBKEY, AccountMeta, sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID as TCL, TOKEN_2022_PROGRAM_ID as T22, ExtensionType, AccountState, getMintLen, getAccount,
  createInitializeMintInstruction, createInitializeMetadataPointerInstruction, createInitializePermanentDelegateInstruction,
  createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction, createInitializeTransferHookInstruction, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, createMint, createTransferInstruction,
} from "@solana/spl-token";
import { assert } from "chai";
import { SharepotPerp } from "../target/types/sharepot_perp";
import { SharepotVault } from "../target/types/sharepot_vault";

const wallSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const USD = 1_000_000; // 6-decimal USDC
const T = 100_000_000; // 8-decimal stock
const V = (usd: number) => new BN(Math.round(usd * 1e8)); // perp value, value_scale 1e8
const LONG3 = 0, LONG2 = 1, HEDGE = 2, SHORT1 = 3;
const STABLE = 0, STOCK = 1;
const LEAD = 30; // the pool's user lead: members and users stop this long before each cutoff (the keeper's gap)
const INITIAL_SHARES = 1_000_000;

describe("sharepot-vault: stable and stock vaults on the perp pool", () => {
  // Every transaction is confirmed at "confirmed" before the next is sent, while simulations (preflight) and reads use
  // "processed" (a later state): what one step created or changed is always there for the next one, also on a loaded
  // machine where a "processed" confirmation could race the next simulation (account just created → 3012). Reads of
  // the clock stay at "processed" so that waiting for a cutoff never lets a simulation run on an older clock.
  const envProvider = anchor.AnchorProvider.env();
  const provider = new anchor.AnchorProvider(envProvider.connection, envProvider.wallet, { commitment: "confirmed", preflightCommitment: "processed" });
  anchor.setProvider(provider);
  const perp = anchor.workspace.SharepotPerp as Program<SharepotPerp>;
  const vp = anchor.workspace.SharepotVault as Program<SharepotVault>;
  const conn = provider.connection;
  const now = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "processed"))!.data.readBigInt64LE(32));
  const sleepUntil = async (ts: number) => { while ((await now()) <= ts) await wallSleep(250); };
  /** Waits until every account exists at "processed" (what the next transaction's simulation sees). */
  const visible = async (...accounts: PublicKey[]) => {
    for (const a of accounts) {
      for (let i = 0; !(await conn.getAccountInfo(a, "processed")); i++) {
        if (i > 240) throw new Error(`account ${a.toBase58()} never became visible`);
        await wallSleep(250);
      }
    }
  };

  const admin = (provider.wallet as anchor.Wallet).payer;
  const issuer = Keypair.generate(), operator = Keypair.generate(), treasury = Keypair.generate();
  const keeper = Keypair.generate(), desk = Keypair.generate();
  const alice = Keypair.generate(), bob = Keypair.generate(), carol = Keypair.generate(), dave = Keypair.generate();
  const mallory = Keypair.generate(), p1 = Keypair.generate(), p2 = Keypair.generate();
  const people: Record<string, Keypair> = { admin, keeper, desk, alice, bob, carol, dave, mallory, p1, p2 };
  let usdc: PublicKey, stock: PublicKey;
  const uAta: Record<string, PublicKey> = {}, sAta: Record<string, PublicKey> = {};
  const POOL_ID = new BN(1);
  let pool: PublicKey, perpVault: PublicKey;

  const pda = (seeds: (Buffer | Uint8Array)[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];
  const u64 = (n: number) => new BN(n).toArrayLike(Buffer, "le", 8);
  const dayPda = (d: number) => pda([Buffer.from("day"), pool.toBuffer(), u64(d)], perp.programId);
  const posPda = (owner: PublicKey, tier: number) => pda([Buffer.from("pos"), pool.toBuffer(), owner.toBuffer(), Buffer.from([tier])], perp.programId);
  const vaultPda = (kind: number) => pda([Buffer.from("vault"), pool.toBuffer(), Buffer.from([kind])], vp.programId);
  const authPda = (kind: number) => pda([Buffer.from("auth"), vaultPda(kind).toBuffer()], vp.programId);
  const usdcAcc = (kind: number) => pda([Buffer.from("usdc"), vaultPda(kind).toBuffer()], vp.programId);
  const stockAcc = (kind: number) => pda([Buffer.from("stock"), vaultPda(kind).toBuffer()], vp.programId);
  const vdayPda = (kind: number, d: number) => pda([Buffer.from("vday"), vaultPda(kind).toBuffer(), u64(d)], vp.programId);
  const memberPda = (kind: number, owner: PublicKey) => pda([Buffer.from("member"), vaultPda(kind).toBuffer(), owner.toBuffer()], vp.programId);
  const tierOf = (kind: number) => (kind === STABLE ? HEDGE : LONG2);
  const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
  const rw = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });

  const expectErr = async (p: Promise<any>, code: string) => {
    try { await p; assert.fail("expected " + code); } catch (e: any) {
      const msg = `${e.error?.errorCode?.code ?? ""} ${e.name ?? ""} ${e.message ?? ""} ${(e.logs ?? []).join(" ")}`;
      assert.include(msg, code, `got ${msg}`);
    }
  };
  /** Sends a permissionless instruction with mallory (a stranger) as the only signer: the fee payer. */
  const asMallory = async (b: any) => sendAndConfirmTransaction(conn, await b.transaction(), [mallory], { commitment: "confirmed" });
  const balOf = async (a: PublicKey, prog = T22) => Number((await getAccount(conn, a, "processed", prog)).amount);
  const usdcBal = (a: PublicKey) => balOf(a, TCL);
  const fetchPool = () => perp.account.pool.fetch(pool, "processed");
  const fetchDay = (d: number) => perp.account.day.fetch(dayPda(d), "processed");
  const fetchVault = (kind: number) => vp.account.vault.fetch(vaultPda(kind), "processed");
  const fetchVday = (kind: number, d: number) => vp.account.vaultDay.fetch(vdayPda(kind, d), "processed");
  const fetchMember = (kind: number, o: PublicKey) => vp.account.member.fetch(memberPda(kind, o), "processed");
  const fetchVpos = async (kind: number) => {
    const info = await conn.getAccountInfo(posPda(authPda(kind), tierOf(kind)), "processed");
    return info ? perp.account.position.fetch(posPda(authPda(kind), tierOf(kind)), "processed") : null;
  };
  const nameOf = (k: Keypair) => Object.entries(people).find(([, v]) => v.publicKey.equals(k.publicKey))![0];

  async function createXStock(): Promise<PublicKey> {
    const m = Keypair.generate();
    const exts = [ExtensionType.MetadataPointer, ExtensionType.PermanentDelegate, ExtensionType.DefaultAccountState,
      ExtensionType.ScaledUiAmountConfig, ExtensionType.PausableConfig, ExtensionType.TransferHook];
    const len = getMintLen(exts);
    const tx = new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
      createInitializeMetadataPointerInstruction(m.publicKey, issuer.publicKey, m.publicKey, T22),
      createInitializePermanentDelegateInstruction(m.publicKey, issuer.publicKey, T22),
      createInitializeDefaultAccountStateInstruction(m.publicKey, AccountState.Initialized, T22),
      createInitializeScaledUiAmountConfigInstruction(m.publicKey, issuer.publicKey, 1, T22),
      createInitializePausableConfigInstruction(m.publicKey, issuer.publicKey, T22),
      createInitializeTransferHookInstruction(m.publicKey, issuer.publicKey, PublicKey.default, T22),
      createInitializeMintInstruction(m.publicKey, 8, issuer.publicKey, issuer.publicKey, T22));
    await provider.sendAndConfirm(tx, [m]);
    await visible(m.publicKey);
    return m.publicKey;
  }

  before(async () => {
    for (const k of [issuer, operator, treasury, keeper, desk, alice, bob, carol, dave, mallory, p1, p2]) {
      const sig = await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    usdc = await createMint(conn, admin, issuer.publicKey, null, 6, Keypair.generate(), { commitment: "confirmed" }, TCL);
    stock = await createXStock();
    for (const [n, k] of Object.entries(people)) {
      uAta[n] = getAssociatedTokenAddressSync(usdc, k.publicKey, false, TCL);
      sAta[n] = getAssociatedTokenAddressSync(stock, k.publicKey, false, T22);
      const big = n === "desk" ? 100 : 1;
      await provider.sendAndConfirm(new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, uAta[n], k.publicKey, usdc, TCL),
        createMintToInstruction(usdc, uAta[n], issuer.publicKey, BigInt(big * 1_000_000) * BigInt(USD), [], TCL),
        createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, sAta[n], k.publicKey, stock, T22),
        createMintToInstruction(stock, sAta[n], issuer.publicKey, BigInt(big * 10_000) * BigInt(T), [], T22)), [issuer]);
      await visible(uAta[n], sAta[n]);
    }
    pool = pda([Buffer.from("pool"), stock.toBuffer(), POOL_ID.toArrayLike(Buffer, "le", 8)], perp.programId);
    perpVault = pda([Buffer.from("vault"), pool.toBuffer()], perp.programId);
  });

  // ---------------------------------------------------------------------------------------------- perp helpers
  const schedule = async (cutoff: number) => {
    const d = (await fetchPool()).lastScheduled.toNumber() + 1;
    await perp.methods.schedule(new BN(cutoff)).accountsPartial({ pool, day: dayPda(d), signer: operator.publicKey, systemProgram: SystemProgram.programId }).signers([operator]).rpc();
    return d;
  };
  /** Schedules the next day so that its member window has at least `secs` left from now. */
  const nextDay = async (secs: number) => schedule((await now()) + secs + LEAD);
  /** Settled days that filled `owner`'s pending entries in `tier` (what a client passes for booking). */
  const bookDays = async (owner: PublicKey, tier: number) => {
    const info = await conn.getAccountInfo(posPda(owner, tier), "processed");
    if (!info) return [];
    const pos = await perp.account.position.fetch(posPda(owner, tier), "processed");
    const out: PublicKey[] = [];
    const last = (await fetchPool()).lastSettled.toNumber();
    for (const e of pos.entries.slice(0, pos.nEntries)) {
      for (let s = e.day.toNumber(); s <= last; s++) {
        const d = await fetchDay(s);
        if (d.state === 3 && d.coversFrom.toNumber() <= e.day.toNumber()) { if (!out.some((x) => x.equals(dayPda(s)))) out.push(dayPda(s)); break; }
      }
    }
    return out.map(ro);
  };
  const perpDeposit = async (who: Keypair, tier: number, amount: number, day: number) =>
    perp.methods.requestDeposit(tier, new BN(amount)).accountsPartial({
      pool, day: dayPda(day), position: posPda(who.publicKey, tier), vault: perpVault, mint: stock, userToken: sAta[nameOf(who)],
      user: who.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId,
    }).remainingAccounts(await bookDays(who.publicKey, tier)).signers([who]).rpc();
  const credit = async (owner: PublicKey, tier: number, payer: Keypair) =>
    perp.methods.credit(tier).accountsPartial({ pool, position: posPda(owner, tier), owner, payer: payer.publicKey, systemProgram: SystemProgram.programId })
      .remainingAccounts(await bookDays(owner, tier)).signers([payer]).rpc();
  const vcredit = (kind: number) => credit(authPda(kind), tierOf(kind), keeper);
  /** Waits for the cutoff, the operator proposes `value`, the admin settles at once. */
  const settle = async (d: number, value: BN) => {
    await sleepUntil((await fetchDay(d)).cutoff.toNumber());
    await perp.methods.propose(value, Array.from(Buffer.alloc(32, d))).accountsPartial({ pool, day: dayPda(d), signer: operator.publicKey }).signers([operator]).rpc();
    await perp.methods.settle().accountsPartial({ pool, day: dayPda(d), signer: admin.publicKey }).rpc();
  };
  /** Waits until `d`'s keeper gap (users and members are closed for day d, the vaults are not). */
  const gap = async (d: number) => sleepUntil((await fetchDay(d)).cutoff.toNumber() - LEAD - 1);
  const perpConfigure = (change: any) => perp.methods.configure(change).accountsPartial({ pool, signer: admin.publicKey }).rpc();

  // --------------------------------------------------------------------------------------------- vault helpers
  /** The priced VaultDays of the member's pending requests (booked on the way in). */
  const bookVdays = async (kind: number, owner: PublicKey) => {
    const info = await conn.getAccountInfo(memberPda(kind, owner), "processed");
    if (!info) return [];
    const m = await fetchMember(kind, owner);
    const out: PublicKey[] = [];
    for (const d of [m.depDay.toNumber(), m.redDay.toNumber()]) {
      if (d === 0 || out.some((x) => x.equals(vdayPda(kind, d)))) continue;
      const vi = await conn.getAccountInfo(vdayPda(kind, d), "processed");
      if (vi && (await fetchVday(kind, d)).priced) out.push(vdayPda(kind, d));
    }
    return out.map(ro);
  };
  const deposit = async (kind: number, who: Keypair, usd: number, tok: number, day: number) =>
    vp.methods.deposit(new BN(usd), new BN(tok)).accountsPartial({
      vault: vaultPda(kind), perpPool: pool, day: dayPda(day), vday: vdayPda(kind, day), member: memberPda(kind, who.publicKey),
      usdcMint: usdc, stockMint: stock, usdcAccount: usdcAcc(kind), stockAccount: stockAcc(kind),
      userUsdc: usd ? uAta[nameOf(who)] : null, userStock: tok ? sAta[nameOf(who)] : null, user: who.publicKey,
      usdcTokenProgram: TCL, stockTokenProgram: T22, systemProgram: SystemProgram.programId,
    }).remainingAccounts(await bookVdays(kind, who.publicKey)).signers([who]).rpc();
  const withdraw = async (kind: number, who: Keypair, shares: BN, day: number) =>
    vp.methods.withdraw(shares).accountsPartial({
      vault: vaultPda(kind), perpPool: pool, day: dayPda(day), vday: vdayPda(kind, day), member: memberPda(kind, who.publicKey),
      user: who.publicKey, systemProgram: SystemProgram.programId,
    }).remainingAccounts(await bookVdays(kind, who.publicKey)).signers([who]).rpc();
  const claim = async (kind: number, owner: PublicKey, to: PublicKey, byStranger = false) => {
    const b = vp.methods.claim().accountsPartial({
      vault: vaultPda(kind), member: memberPda(kind, owner), authority: authPda(kind), usdcMint: usdc, usdcAccount: usdcAcc(kind),
      ownerUsdc: to, usdcTokenProgram: TCL,
    }).remainingAccounts(await bookVdays(kind, owner));
    return byStranger ? asMallory(b) : b.rpc();
  };
  const syncMember = async (kind: number, owner: PublicKey) =>
    vp.methods.syncMember().accountsPartial({ vault: vaultPda(kind), member: memberPda(kind, owner) })
      .remainingAccounts(await bookVdays(kind, owner)).rpc();
  /** close_day with the latest settled day and every open VaultDay up to it, unless overridden. */
  const closeDay = async (kind: number, over: { s?: number; days?: number[] } = {}) => {
    const p = await fetchPool();
    const s = over.s ?? p.lastSettled.toNumber();
    const v = await fetchVault(kind);
    const due = over.days ?? v.openDays.slice(0, v.nOpen).map((x: BN) => x.toNumber()).filter((d: number) => d <= s);
    return vp.methods.closeDay().accountsPartial({
      vault: vaultPda(kind), perpPool: pool, settledDay: dayPda(s), authority: authPda(kind),
      position: posPda(authPda(kind), tierOf(kind)), usdcAccount: usdcAcc(kind), stockAccount: stockAcc(kind),
    }).remainingAccounts(due.map((d: number) => rw(vdayPda(kind, d)))).rpc();
  };
  const perpEnter = async (kind: number, amount: number, day: number, signer = keeper) =>
    vp.methods.perpEnter(new BN(amount)).accountsPartial({
      vault: vaultPda(kind), keeper: signer.publicKey, authority: authPda(kind), perpPool: pool, day: dayPda(day),
      position: posPda(authPda(kind), tierOf(kind)), perpVault, stockMint: stock, stockAccount: stockAcc(kind), usdcAccount: usdcAcc(kind),
      stockTokenProgram: T22, systemProgram: SystemProgram.programId, perpProgram: perp.programId,
    }).remainingAccounts(await bookDays(authPda(kind), tierOf(kind))).signers([signer]).rpc();
  /** perp_exit; the stable vault's needs the desk's signature too (`withDesk`, default for the stable vault). */
  const perpExit = async (kind: number, shares: BN, day: number, signer = keeper, withDesk = kind === STABLE) =>
    vp.methods.perpExit(shares).accountsPartial({
      vault: vaultPda(kind), keeper: signer.publicKey, desk: withDesk ? desk.publicKey : null, authority: authPda(kind), perpPool: pool,
      day: dayPda(day), position: posPda(authPda(kind), tierOf(kind)), perpProgram: perp.programId,
    }).remainingAccounts(await bookDays(authPda(kind), tierOf(kind))).signers(withDesk ? [signer, desk] : [signer]).rpc();
  /** perp_cancel: the vault admin's (emergencies), never the keeper's. */
  const perpCancel = (kind: number, amount: number, day: number, signer: Keypair = admin) =>
    vp.methods.perpCancel(new BN(amount)).accountsPartial({
      vault: vaultPda(kind), admin: signer.publicKey, authority: authPda(kind), perpPool: pool, day: dayPda(day),
      position: posPda(authPda(kind), tierOf(kind)), perpVault, stockMint: stock, stockAccount: stockAcc(kind),
      stockTokenProgram: T22, perpProgram: perp.programId,
    }).signers(signer === admin ? [] : [signer]).rpc();
  const perpClaim = async (kind: number, dayNo: number, settledDay: number) =>
    asMallory(vp.methods.perpClaim(new BN(dayNo)).accountsPartial({
      vault: vaultPda(kind), authority: authPda(kind), perpPool: pool, position: posPda(authPda(kind), tierOf(kind)),
      settledDay: dayPda(settledDay), perpVault, stockMint: stock, stockAccount: stockAcc(kind), stockTokenProgram: T22, perpProgram: perp.programId,
    }));
  const trade = (kind: number, buy: boolean, amountIn: number, amountOut: number, k = keeper, d = desk) =>
    vp.methods.trade(buy, new BN(amountIn), new BN(amountOut)).accountsPartial({
      vault: vaultPda(kind), keeper: k.publicKey, desk: d.publicKey, perpPool: pool, authority: authPda(kind),
      position: posPda(authPda(kind), tierOf(kind)), usdcMint: usdc, stockMint: stock, usdcAccount: usdcAcc(kind), stockAccount: stockAcc(kind),
      deskUsdc: uAta[nameOf(d)], deskStock: sAta[nameOf(d)], usdcTokenProgram: TCL, stockTokenProgram: T22,
    }).signers(k.publicKey.equals(d.publicKey) ? [k] : [k, d]).rpc();
  /** Stable vault: buys from the desk and enters exactly what arrived into the hedge for `day`, in one instruction. */
  const hedgeBuy = async (kind: number, usdcIn: number, stockOut: number, day: number, k = keeper, d = desk) =>
    vp.methods.hedgeBuy(new BN(usdcIn), new BN(stockOut)).accountsPartial({
      vault: vaultPda(kind), keeper: k.publicKey, desk: d.publicKey, authority: authPda(kind), perpPool: pool, day: dayPda(day),
      position: posPda(authPda(kind), tierOf(kind)), perpVault, usdcMint: usdc, stockMint: stock, usdcAccount: usdcAcc(kind),
      stockAccount: stockAcc(kind), deskUsdc: uAta[nameOf(d)], deskStock: sAta[nameOf(d)], usdcTokenProgram: TCL,
      stockTokenProgram: T22, systemProgram: SystemProgram.programId, perpProgram: perp.programId,
    }).remainingAccounts(await bookDays(authPda(kind), tierOf(kind))).signers(k.publicKey.equals(d.publicKey) ? [k] : [k, d]).rpc();
  /** desk_sell: the desk alone buys the stable vault's loose stock. */
  const deskSell = (kind: number, amountIn: number, amountOut: number, d = desk) =>
    vp.methods.deskSell(new BN(amountIn), new BN(amountOut)).accountsPartial({
      vault: vaultPda(kind), desk: d.publicKey, perpPool: pool, authority: authPda(kind), position: posPda(authPda(kind), tierOf(kind)),
      usdcMint: usdc, stockMint: stock, usdcAccount: usdcAcc(kind), stockAccount: stockAcc(kind),
      deskUsdc: uAta[nameOf(d)], deskStock: sAta[nameOf(d)], usdcTokenProgram: TCL, stockTokenProgram: T22,
    }).signers([d]).rpc();
  const topUp = (kind: number, amount: number, signer: Keypair = admin) =>
    vp.methods.topUp(new BN(amount)).accountsPartial({
      vault: vaultPda(kind), admin: signer.publicKey, usdcMint: usdc, usdcAccount: usdcAcc(kind), adminUsdc: uAta[nameOf(signer)], usdcTokenProgram: TCL,
    }).signers(signer === admin ? [] : [signer]).rpc();
  /** The vault's own USDC (its books, net of owed and of pending deposits). */
  const ownUsdc = async (kind: number) => {
    const v = await fetchVault(kind);
    return Math.min(v.usdcLedger.toNumber(), await usdcBal(usdcAcc(kind))) - v.owedUsdc.toNumber() - v.pendingUsdc.toNumber();
  };
  /** The confirmed transaction's vault events (names) and compute units. */
  const txOf = async (sig: string) => {
    for (let i = 0; i < 60; i++) {
      const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (tx) {
        const names = [...new anchor.EventParser(vp.programId, vp.coder).parseLogs(tx.meta!.logMessages ?? [])].map((e) => e.name);
        return { names, cu: tx.meta!.computeUnitsConsumed ?? 0 };
      }
      await wallSleep(250);
    }
    throw new Error(`transaction ${sig} not confirmed`);
  };
  const vconfigure = (kind: number, change: any, signer = admin) =>
    vp.methods.configure(change).accountsPartial({ vault: vaultPda(kind), signer: signer.publicKey }).signers(signer === admin ? [] : [signer]).rpc();
  const shares = async (kind: number, o: PublicKey) => (await fetchMember(kind, o)).shares as BN;
  /** Raw tokens the vault owns in its perp tier (booked shares at the tier's share price). */
  const vaultPerpTokens = async (kind: number) => {
    const p = await fetchPool(), pos = await fetchVpos(kind), t = p.tiers[tierOf(kind)];
    if (!pos || t.shares.isZero() || pos.gen !== t.gen) return 0;
    return Number(pos.shares.mul(t.held).div(t.shares));
  };

  let d1: number, d2: number, d3: number;

  // ---------------------------------------------------------------------------------------------------- setup

  it("creates the pool and both vaults; only the pool admin may create one, each on its own tier", async () => {
    await perp.methods.initPool({
      id: POOL_ID, operator: operator.publicKey, guardian: PublicKey.default, treasury: treasury.publicKey,
      feeBps: 0, fundingBps: 20, disputeWindowSecs: new BN(20), nTiers: 5,
      cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: HEDGE,
    }).accountsPartial({ pool, vault: perpVault, mint: stock, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
    const init = (kind: number, tier: number, signer = admin) =>
      vp.methods.initVault({ kind, tier, valueScale: new BN(100_000_000), keeper: keeper.publicKey, desk: desk.publicKey }).accountsPartial({
        vault: vaultPda(kind), authority: authPda(kind), perpPool: pool, usdcMint: usdc, stockMint: stock,
        usdcAccount: usdcAcc(kind), stockAccount: stockAcc(kind), admin: signer.publicKey,
        usdcTokenProgram: TCL, stockTokenProgram: T22, systemProgram: SystemProgram.programId,
      }).signers(signer === admin ? [] : [signer]).rpc();
    await expectErr(init(STABLE, HEDGE, mallory), "NotAdmin"); // nobody can squat the vault PDA
    await expectErr(init(STABLE, SHORT1), "BadConfig"); // the hedge tier only
    await expectErr(init(STOCK, LONG3), "BadConfig"); // long, c == 1 only
    await init(STABLE, HEDGE);
    await init(STOCK, LONG2);
    const v = await fetchVault(STABLE);
    assert.ok(v.perpPool.equals(pool) && v.stockMint.equals(stock) && v.usdcMint.equals(usdc));
    assert.ok(v.usdcAccount.equals(usdcAcc(STABLE)) && v.stockAccount.equals(stockAcc(STABLE)));
    assert.deepEqual([v.kind, v.tier, v.usdcDecimals, v.stockDecimals, v.tradeBoundBps, v.exposureSlackBps, v.turnoverBps], [0, HEDGE, 6, 8, 300, 500, 2_500]);
    // both token accounts belong to the Authority PDA
    assert.ok((await getAccount(conn, usdcAcc(STABLE), "processed", TCL)).owner.equals(authPda(STABLE)));
    assert.ok((await getAccount(conn, stockAcc(STOCK), "processed", T22)).owner.equals(authPda(STOCK)));
    await expectErr(vconfigure(STABLE, { tradeBound: { 0: 1001 } }), "BadConfig");
    await expectErr(vconfigure(STABLE, { exposureSlack: { 0: 2001 } }), "BadConfig");
    await expectErr(vconfigure(STABLE, { turnover: { 0: 20_001 } }), "BadConfig");
    await expectErr(vconfigure(STABLE, { turnover: { 0: 5_000 } }, keeper), "NotAdmin");
    // the stable vault's recommended cap: 100 % of its value a day (it switches its whole hedge, or sells a whole
    // exit beyond what members are owed, in one gap); the stock vault keeps the default 25 %
    await vconfigure(STABLE, { turnover: { 0: 10_000 } });
    await expectErr(vconfigure(STABLE, { paused: { 0: true } }, mallory), "NotAdmin");
    // the perp admin gives the users a lead and lets the two vault Authorities request until the cutoff
    await expectErr(perp.methods.configure({ userLead: { 0: new BN(LEAD) } } as any).accountsPartial({ pool, signer: operator.publicKey }).signers([operator]).rpc(), "NotAdmin");
    await perpConfigure({ userLead: { 0: new BN(LEAD) } } as any);
    await perpConfigure({ vaults: { 0: [authPda(STABLE), authPda(STOCK)] } } as any);
    const p = await fetchPool();
    assert.equal(p.userLeadSecs.toNumber(), LEAD);
    assert.ok(p.vaults[0].equals(authPda(STABLE)) && p.vaults[1].equals(authPda(STOCK)));
  });

  // ------------------------------------------------------------------------------------------- stable vault

  it("day 1: a USDC deposit; stock into the stable vault and a request before any day are refused; first close", async () => {
    await expectErr(vp.methods.deposit(new BN(10 * USD), new BN(0)).accountsPartial({
      vault: vaultPda(STABLE), perpPool: pool, day: dayPda(1), vday: vdayPda(STABLE, 1), member: memberPda(STABLE, alice.publicKey),
      usdcMint: usdc, stockMint: stock, usdcAccount: usdcAcc(STABLE), stockAccount: stockAcc(STABLE), userUsdc: uAta.alice, userStock: null,
      user: alice.publicKey, usdcTokenProgram: TCL, stockTokenProgram: T22, systemProgram: SystemProgram.programId,
    }).signers([alice]).rpc(), "AccountNotInitialized"); // no perp day 1 yet
    d1 = await nextDay(20);
    await expectErr(deposit(STABLE, alice, 10 * USD, T, d1), "StockIntoStable");
    await expectErr(deposit(STOCK, bob, 10 * USD, T, d1), "NoPrice"); // no close yet: stock has no price
    await expectErr(deposit(STABLE, alice, USD - 1, 0, d1), "TooSmall");
    const a0 = await usdcBal(uAta.alice);
    await deposit(STABLE, alice, 10_000 * USD, 0, d1);
    assert.equal(a0 - (await usdcBal(uAta.alice)), 10_000 * USD);
    assert.equal(await usdcBal(usdcAcc(STABLE)), 10_000 * USD);
    const vd = await fetchVday(STABLE, d1);
    assert.equal(vd.depUsdc.toNumber(), 10_000 * USD);
    await expectErr(closeDay(STABLE, { s: 0 }), "AccountNotInitialized"); // nothing settled yet
    await settle(d1, V(100));
    await closeDay(STABLE);
    await syncMember(STABLE, alice.publicKey);
    assert.equal((await shares(STABLE, alice.publicKey)).toString(), new BN(10_000 * USD).mul(new BN(INITIAL_SHARES)).toString());
    const v = await fetchVault(STABLE);
    assert.equal(v.lastNav.toNumber(), 10_000 * USD);
    assert.equal(v.nOpen, 0);
  });

  it("day 2: users are refused in the lead window, members go to the next day; the keeper buys into the hedge in the gap", async () => {
    d2 = await nextDay(25);
    d3 = await schedule((await fetchDay(d2)).cutoff.toNumber() + 45);
    await perpDeposit(p1, LONG2, 200 * T, d2); // a long 2x user: will match the vault's hedge
    // the stable vault never holds loose stock it bought: no trade(buy), only hedge_buy
    await expectErr(trade(STABLE, true, 10_000 * USD, 100 * T), "WrongKind");
    // the perp's permissionless credit opens the vault's position (the keeper pays the rent, not the Authority)
    await expectErr(hedgeBuy(STABLE, 10_000 * USD, 100 * T, d2), "AccountNotInitialized");
    await vcredit(STABLE);
    await gap(d2);
    // the perp: ordinary users are out until the close
    await expectErr(perpDeposit(p2, LONG2, T, d2), "UserWindowClosed");
    // the vault: a member request now belongs to day 3 (day 2's window is closed)
    await expectErr(deposit(STABLE, carol, 5 * USD, 0, d2), "WrongDay");
    await deposit(STABLE, carol, 5 * USD, 0, d3);
    assert.equal((await fetchVday(STABLE, d3)).depUsdc.toNumber(), 5 * USD);
    // keeper and the vault's desk both sign, at most 3 % from the last close, only the vault's own USDC (carol's $5
    // is pending: not the vault's), into the hedge for day 2's close — a registered vault is taken in the gap
    await expectErr(hedgeBuy(STABLE, 10_000 * USD, 100 * T, d2, mallory, desk), "NotKeeper");
    await expectErr(hedgeBuy(STABLE, 10_000 * USD, 100 * T, d2, keeper, mallory), "NotDesk");
    await expectErr(hedgeBuy(STABLE, 10_000 * USD, 97 * T, d2), "PriceOutOfBound"); // $103.09 a token
    await expectErr(hedgeBuy(STABLE, 10_000 * USD + 1, 101 * T, d2), "SpendsOwed");
    const sig = await hedgeBuy(STABLE, 10_000 * USD, 100 * T, d2);
    const { names, cu } = await txOf(sig);
    assert.deepEqual(names.filter((n) => n === "traded" || n === "perpEntered"), ["traded", "perpEntered"]);
    console.log(`      hedge_buy used ${cu} compute units`);
    assert.equal(await balOf(stockAcc(STABLE)), 0); // straight into the hedge: no loose stock
    const v = await fetchVault(STABLE);
    // the cap: 100 % of the vault's $10,000 today (its setting); alice's $10,000 deposit allowance is left unused
    assert.deepEqual([v.stockLedger.toNumber(), v.usdcLedger.toNumber(), v.turnoverUsed.toNumber(), v.flowLeft.toNumber()],
      [0, 5 * USD, 10_000 * USD, 10_000 * USD]);
    const pos = (await fetchVpos(STABLE))!;
    assert.deepEqual([pos.nEntries, pos.entries[0].day.toNumber(), pos.entries[0].dep.toNumber()], [1, d2, 100 * T]);
    await expectErr(perpEnter(STABLE, T, d2, mallory), "NotKeeper");
    await settle(d2, V(100));
    // the vault's filled entry must be credited before any close
    await expectErr(closeDay(STABLE, { days: [] }), "EntryUnbooked");
    await vcredit(STABLE);
    await expectErr(closeDay(STABLE), "NothingToClose"); // only day 3 is open
    assert.equal(await vaultPerpTokens(STABLE), 100 * T);
  });

  it("days 3–4: up 10 %, down 13.6 %: the hedged stable vault's NAV moves only by funding", async () => {
    const nav0 = (await fetchVault(STABLE)).lastNav.toNumber();
    await settle(d3, V(110));
    await vcredit(STABLE);
    await closeDay(STABLE);
    const vd3 = await fetchVday(STABLE, d3);
    const gain3 = vd3.nav.toNumber() - nav0;
    // a plain $10,000 of stock would have moved by $1,000; the hedge moved by the funding only (longs crowded:
    // 0.2 % × 100/300 × 100 matched tokens ≈ 0.067 token ≈ $6)
    assert.isAbove(gain3, 0);
    assert.isBelow(gain3, 20 * USD, `NAV moved by ${gain3}`);
    const d4 = await nextDay(15);
    await deposit(STABLE, carol, USD, 0, d4); // a request so that close_day has a day to price
    const nav1 = (await fetchVault(STABLE)).lastNav.toNumber();
    await settle(d4, V(95));
    await vcredit(STABLE);
    await closeDay(STABLE);
    const gain4 = (await fetchVday(STABLE, d4)).nav.toNumber() - nav1;
    assert.isAbove(gain4, 0);
    assert.isBelow(gain4, 20 * USD, `NAV moved by ${gain4}`);
  });

  it("day 5: alice withdraws; the keeper exits; the exit is claimed through the vault before the close; a sell pays her", async () => {
    const d5 = await nextDay(20);
    const sh = await shares(STABLE, alice.publicKey);
    await expectErr(withdraw(STABLE, alice, sh.addn(1), d5), "InsufficientShares");
    await withdraw(STABLE, alice, sh, d5);
    await gap(d5);
    const pos = (await fetchVpos(STABLE))!;
    await expectErr(perpExit(STABLE, pos.shares, d5, mallory), "NotKeeper");
    await expectErr(perpExit(STABLE, pos.shares, d5, keeper, false), "NotDesk"); // the keeper alone cannot unhedge it
    await perpExit(STABLE, pos.shares, d5);
    const v = await fetchVault(STABLE);
    assert.equal(v.nPexits, 1); // the vault mirrors its perp exit
    await settle(d5, V(95));
    await expectErr(closeDay(STABLE), "ExitUnclaimed");
    await perpClaim(STABLE, d5, d5); // anyone (here a stranger pays the fee); the tokens go to the vault
    const got = await balOf(stockAcc(STABLE));
    assert.isAbove(got, 0);
    assert.equal((await fetchVault(STABLE)).nPexits, 0);
    await closeDay(STABLE);
    await syncMember(STABLE, alice.publicKey);
    const owed = (await fetchMember(STABLE, alice.publicKey)).owedUsdc.toNumber();
    assert.isAbove(owed, 10_000 * USD); // her $10,000 plus funding, price-neutral
    assert.isBelow(owed, 10_050 * USD);
    // not liquid yet: the vault holds stock (and carol's few priced dollars)
    await expectErr(claim(STABLE, alice.publicKey, uAta.alice), "NotYetLiquid");
    // no buys into the stable vault but through its hedge; a hedge buy may not spend what alice is owed
    await expectErr(trade(STABLE, true, 2 * USD, Math.floor(2 * T / 95)), "WrongKind");
    // the desk alone may buy the stable vault's loose stock, at most 3 % below the last close ($95)
    const worth = Math.floor(got * 95 / 100);
    await expectErr(deskSell(STABLE, got, worth, keeper), "NotDesk");
    await expectErr(deskSell(STABLE, got, Math.floor(worth * 0.96)), "PriceOutOfBound");
    await expectErr(deskSell(STABLE, got + 1, worth + 1), "NotOwnStock");
    await deskSell(STABLE, got, worth); // pays what alice is owed: exempt from the turnover cap
    // only to alice's own USDC account, anyone may trigger it
    await expectErr(claim(STABLE, alice.publicKey, uAta.bob, true), "ConstraintTokenOwner");
    const a0 = await usdcBal(uAta.alice);
    await claim(STABLE, alice.publicKey, uAta.alice, true);
    assert.equal((await usdcBal(uAta.alice)) - a0, owed);
    await expectErr(claim(STABLE, alice.publicKey, uAta.alice), "NothingToClaim");
  });

  // -------------------------------------------------------------------------------------------- stock vault

  it("stock vault: USDC and stock deposits are priced together at the close", async () => {
    const d = await nextDay(20);
    await deposit(STOCK, bob, 1_000 * USD, 10 * T, d);
    await deposit(STOCK, carol, 0, 5 * T, d);
    assert.equal(await balOf(stockAcc(STOCK)), 15 * T);
    assert.equal((await fetchVault(STOCK)).pendingStock.toNumber(), 15 * T);
    await settle(d, V(102));
    await closeDay(STOCK);
    await syncMember(STOCK, bob.publicKey);
    await syncMember(STOCK, carol.publicKey);
    // bob: $1,000 + 10 × $102; carol: 5 × $102 (valued at the close that priced them)
    assert.equal((await shares(STOCK, bob.publicKey)).toString(), new BN(2_020 * USD).muln(INITIAL_SHARES).toString());
    assert.equal((await shares(STOCK, carol.publicKey)).toString(), new BN(510 * USD).muln(INITIAL_SHARES).toString());
    assert.equal((await fetchVault(STOCK)).lastNav.toNumber(), 2_530 * USD);
  });

  it("stock vault: perp_enter beyond 1x is refused; within it is taken", async () => {
    const d = await nextDay(8);
    await vcredit(STOCK);
    await gap(d);
    // holding X in Long 2x and X in USDC is 1x: $1,000 USDC + 5 % slack = 10.29 tokens at $102
    await expectErr(perpEnter(STOCK, 10_30 * T / 100, d), "ExposureTooHigh");
    await perpEnter(STOCK, 10 * T, d);
    await expectErr(perpEnter(STOCK, T / 2, d), "ExposureTooHigh"); // the unbooked entry counts
    await expectErr(perpEnter(STOCK, 6 * T, d), "NotOwnStock"); // it has 5 tokens of its own left
    // only the admin may take part of it back before the cutoff (each cancel keeps the perp's fee: a keeper
    // looping enter + cancel could bleed the vault); the refund lands in the vault
    const s0 = await balOf(stockAcc(STOCK));
    await expectErr(perpCancel(STOCK, T, d, mallory), "NotAdmin");
    await expectErr(perpCancel(STOCK, T, d, keeper), "NotAdmin");
    await perpCancel(STOCK, T, d);
    assert.equal((await balOf(stockAcc(STOCK))) - s0, T);
    await settle(d, V(102));
    await vcredit(STOCK);
    assert.approximately(await vaultPerpTokens(STOCK), 9 * T, 2);
  });

  it("stock vault: withdraw and claim", async () => {
    const d = await nextDay(15);
    const sh = await shares(STOCK, bob.publicKey);
    await withdraw(STOCK, bob, sh.divn(4), d);
    await settle(d, V(102));
    await closeDay(STOCK);
    const b0 = await usdcBal(uAta.bob);
    await claim(STOCK, bob.publicKey, uAta.bob);
    assert.approximately((await usdcBal(uAta.bob)) - b0, 505 * USD, USD / 20); // a quarter of $2,020 (± funding)
  });

  it("stock vault: pending deposits are not the vault's to trade or enter; a gift is not NAV; the turnover cap; top_up", async () => {
    const d = await nextDay(20);
    await deposit(STOCK, bob, 0, 2 * T, d);
    await deposit(STOCK, carol, 500 * USD, 0, d);
    const v0 = await fetchVault(STOCK);
    const ownStock = Math.min(v0.stockLedger.toNumber(), await balOf(stockAcc(STOCK))) - v0.pendingStock.toNumber();
    await expectErr(perpEnter(STOCK, ownStock + 1, d), "NotOwnStock"); // bob's pending tokens are his
    await expectErr(trade(STOCK, false, ownStock + 1, Math.ceil((ownStock + 1) * 102 / 100)), "NotOwnStock"); // nor to sell
    const own = await ownUsdc(STOCK);
    await expectErr(trade(STOCK, true, own + 1, Math.floor((own + 1) * 100 / 102)), "SpendsOwed"); // carol's are hers
    // mallory sends $1,000 straight to the vault's USDC account: not on its books, not spendable, not NAV
    await provider.sendAndConfirm(new Transaction().add(
      createTransferInstruction(uAta.mallory, usdcAcc(STOCK), mallory.publicKey, 1_000 * USD, [], TCL)), [mallory]);
    assert.equal((await fetchVault(STOCK)).usdcLedger.toNumber(), v0.usdcLedger.toNumber());
    assert.equal(await ownUsdc(STOCK), own);
    await settle(d, V(102));
    await vcredit(STOCK);
    const v = await fetchVault(STOCK);
    const held = v.usdcLedger.toNumber() + Math.min(v.stockLedger.toNumber(), await balOf(stockAcc(STOCK))) * 102 / 100;
    const expectNav = held + (await vaultPerpTokens(STOCK)) * 102 / 100 - v.owedUsdc.toNumber() - v.pendingUsdc.toNumber() - v.pendingStock.toNumber() * 102 / 100;
    await closeDay(STOCK);
    const vd = await fetchVday(STOCK, d);
    assert.approximately(vd.nav.toNumber(), expectNav, 3); // the gift is not in it
    // the deposits priced at this close ($500 + 2 × $102) joined the flow allowance (capped at the vault's NAV)
    const before = v.flowLeft.toNumber();
    const after = await fetchVault(STOCK);
    assert.equal(after.flowLeft.toNumber(), Math.min(before + 704 * USD, after.lastNav.toNumber()));
    // a sale may not take bob's pending stock (there is none now: priced); the desk_sell path is the stable vault's
    await expectErr(deskSell(STOCK, T, 102 * USD), "WrongKind");
    // top_up: the admin's only (it is how an insolvent vault is refilled); booked as the vault's own
    await expectErr(topUp(STOCK, 10 * USD, mallory), "NotAdmin");
    const F = after.flowLeft.toNumber();
    await topUp(STOCK, F + 10 * USD); // enough own USDC to test the cap on the buy side
    assert.equal((await fetchVault(STOCK)).usdcLedger.toNumber(), after.usdcLedger.toNumber() + F + 10 * USD);
    // turnover_bps 0: only the flow allowance F may be traded today
    await vconfigure(STOCK, { turnover: { 0: 0 } });
    await expectErr(trade(STOCK, true, F + 1, Math.floor((F + 1) * 100 / 102)), "TurnoverCap");
    await trade(STOCK, true, F, Math.floor(F * 100 / 102));
    assert.equal((await fetchVault(STOCK)).flowLeft.toNumber(), 0);
    await expectErr(trade(STOCK, true, USD, Math.floor(USD * 100 / 102)), "TurnoverCap");
    await vconfigure(STOCK, { turnover: { 0: 2_500 } });
  });

  it("a skipped perp day: its requests are priced with the next settled close; the keeper still acts in that day's gap", async () => {
    const s = await nextDay(10);
    const n = await schedule((await fetchDay(s)).cutoff.toNumber() + 30);
    await deposit(STOCK, carol, 50 * USD, 0, s);
    await sleepUntil((await fetchDay(s)).cutoff.toNumber());
    await perp.methods.skip().accountsPartial({ pool, day: dayPda(s), next: dayPda(n), signer: operator.publicKey }).signers([operator]).rpc();
    assert.equal((await fetchDay(s)).state, 4);
    await gap(n);
    // before the fix this was EarlierDayOpen for the whole day (vault day s waits for n's close)
    const sh = (await fetchVpos(STOCK))!.shares.divn(10);
    await perpExit(STOCK, sh, n);
    await settle(n, V(102));
    await vcredit(STOCK);
    await perpClaim(STOCK, n, n);
    await closeDay(STOCK);
    assert.equal((await fetchVday(STOCK, s)).pricedAtDay.toNumber(), n);
    assert.ok((await fetchVday(STOCK, s)).priced);
  });

  it("a settled day nobody closed, then a skipped day: the keeper still acts in the next gap; all are priced together", async () => {
    const s = await nextDay(10);
    const t = await schedule((await fetchDay(s)).cutoff.toNumber() + 20);
    const u = await schedule((await fetchDay(t)).cutoff.toNumber() + 30);
    await deposit(STOCK, carol, 40 * USD, 0, s);
    await settle(s, V(102)); // settled; the vault's close_day does not run (keeper down)
    await sleepUntil((await fetchDay(t)).cutoff.toNumber());
    await perp.methods.skip().accountsPartial({ pool, day: dayPda(t), next: dayPda(u), signer: operator.publicKey }).signers([operator]).rpc();
    await expectErr(closeDay(STOCK, { s: t, days: [s] }), "NotLatestClose"); // day s cannot be priced now
    await gap(u);
    // before round 2 this was EarlierDayOpen (s ≤ last_settled − skip_run) for the whole day
    const sh = (await fetchVpos(STOCK))!.shares.divn(10);
    await perpExit(STOCK, sh, u);
    await settle(u, V(102));
    await vcredit(STOCK);
    await perpClaim(STOCK, u, u);
    await closeDay(STOCK);
    assert.equal((await fetchVday(STOCK, s)).pricedAtDay.toNumber(), u);
  });

  // ----------------------------------------------------------------------------------------------- refusals

  it("refusals: deposit while paused (withdraw still works), a non-latest close, a missing VaultDay", async () => {
    const d = await nextDay(25);
    await vconfigure(STABLE, { paused: { 0: true } });
    await expectErr(deposit(STABLE, dave, 100 * USD, 0, d), "Paused");
    await withdraw(STABLE, carol, (await shares(STABLE, carol.publicKey)).divn(2), d); // allowed while paused
    await vconfigure(STABLE, { paused: { 0: false } });
    await deposit(STABLE, dave, 100 * USD, 0, d);
    assert.equal((await fetchVault(STABLE)).turnoverBps, 10_000); // set at the start
    // the keeper hedges the vault's own USDC (not dave's pending deposit) at the last close ($102)
    const free = await ownUsdc(STABLE);
    assert.isAbove(free, USD);
    const tok = Math.floor(free * 100 / 102);
    await gap(d);
    await expectErr(hedgeBuy(STABLE, free + 100 * USD, Math.floor((free + 100 * USD) * 100 / 102), d), "SpendsOwed");
    await hedgeBuy(STABLE, free, tok, d);
    await settle(d, V(100));
    await vcredit(STABLE);
    await expectErr(closeDay(STABLE, { s: d - 1 }), "NotLatestClose");
    await expectErr(closeDay(STABLE, { days: [] }), "MissingVaultDay");
    await closeDay(STABLE);
    await expectErr(closeDay(STABLE), "NothingToClose");
  });

  // --------------------------------------------------------------------------------- an exit claimed outside

  it("an exit of the vault claimed outside it blocks the close until it is swept in and resolved", async () => {
    // the stable vault still has a small hedge (carol's dollars); dave asks to leave, the keeper exits it
    const d = await nextDay(30); // four member requests before the window closes: room for a lagging local clock
    await syncMember(STABLE, dave.publicKey); // books his priced deposit (a client reads shares after booking)
    await withdraw(STABLE, dave, await shares(STABLE, dave.publicKey), d);
    await deposit(STABLE, mallory, 100 * USD, 0, d); // would be priced against a NAV missing the exit
    await gap(d);
    const pos = (await fetchVpos(STABLE))!;
    await perpExit(STABLE, pos.shares, d);
    await settle(d, V(100));
    // mallory claims the vault's exit with the perp's own (permissionless) claim, into another token account of
    // the Authority (the perp pays any account of the position owner)
    const side = getAssociatedTokenAddressSync(stock, authPda(STABLE), true, T22);
    await provider.sendAndConfirm(new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(mallory.publicKey, side, authPda(STABLE), stock, T22)), [mallory]);
    await visible(side);
    await asMallory(perp.methods.claim(new BN(d)).accountsPartial({
      pool, position: posPda(authPda(STABLE), HEDGE), settledDay: dayPda(d), vault: perpVault, mint: stock, ownerToken: side, tokenProgram: T22,
    }));
    const stray = await balOf(side);
    assert.isAbove(stray, 0);
    await expectErr(closeDay(STABLE), "ExitClaimedElsewhere");
    await expectErr(perpClaim(STABLE, d, d), "ExitClaimedElsewhere"); // the vault's claim never drops it either
    const resolve = () => asMallory(vp.methods.resolveExit(new BN(d)).accountsPartial({
      vault: vaultPda(STABLE), authority: authPda(STABLE), position: posPda(authPda(STABLE), HEDGE), settledDay: dayPda(d), stockAccount: stockAcc(STABLE),
    }));
    await expectErr(resolve(), "NotArrived");
    const sweep = (from: PublicKey) => asMallory(vp.methods.sweep().accountsPartial({
      vault: vaultPda(STABLE), authority: authPda(STABLE), mint: stock, from, to: stockAcc(STABLE), tokenProgram: T22,
    }));
    await expectErr(sweep(stockAcc(STABLE)), "ConstraintDuplicateMutableAccount"); // never from the vault's own account
    await expectErr(sweep(sAta.mallory), "ConstraintTokenOwner"); // only from an account of the Authority
    await sweep(side); // anyone; only ever into the vault's own account
    assert.equal(await balOf(side), 0);
    assert.equal(await balOf(stockAcc(STABLE)), stray);
    await resolve();
    await expectErr(resolve(), "UnknownExit");
    // the full NAV, the swept exit included (at $100 a raw stock unit is worth a raw USDC unit)
    const v = await fetchVault(STABLE);
    const fullNav = (await usdcBal(usdcAcc(STABLE))) + (await balOf(stockAcc(STABLE))) - v.owedUsdc.toNumber() - v.pendingUsdc.toNumber();
    await closeDay(STABLE);
    const vd = await fetchVday(STABLE, d);
    assert.approximately(vd.nav.toNumber(), fullNav, 2);
    // mallory's $100 bought shares at that NAV, not at one short by the exit
    const fair = new BN(100 * USD).mul(vd.totalShares).div(vd.nav);
    assert.ok(vd.sharesOut.lte(fair) && vd.sharesOut.gte(fair.muln(999_999).divn(1_000_000)));
    // the keeper sells the stock; dave and carol are paid
    await deskSell(STABLE, stray, stray);
    for (const k of [dave, carol]) await claim(STABLE, k.publicKey, uAta[nameOf(k)]);
  });

  // ----------------------------------------------------------------------------------------------- treasury

  it("treasury: the stable vault as the perp's treasury enters fee-free and its fee shares count in NAV", async () => {
    await perpConfigure({ rates: { feeBps: 10, fundingBps: 0 } } as any);
    await perpConfigure({ treasury: { 0: authPda(STABLE) } } as any);
    const d = await nextDay(16);
    await deposit(STABLE, alice, 1_000 * USD, 0, d);
    await settle(d, V(100));
    await closeDay(STABLE);
    const e = await nextDay(16);
    await perpDeposit(p2, LONG2, 100 * T, e); // pays 0.1 % = 0.1 token at this close
    const usd = await ownUsdc(STABLE);
    await vcredit(STABLE);
    await gap(e);
    await hedgeBuy(STABLE, usd, usd, e); // at $100 a raw stock unit costs a raw USDC unit
    await settle(e, V(100));
    const day = await fetchDay(e);
    // the vault's entry went into the treasury's fee-free bucket, whole
    assert.equal(day.batches[HEDGE][0].depIn.toNumber(), 0);
    assert.equal(day.batches[HEDGE][1].depIn.toNumber(), usd);
    const p0 = await fetchPool(), t0 = p0.tiers[HEDGE];
    assert.approximately(Number(day.batches[HEDGE][1].sharesOut.mul(t0.held).div(t0.shares)), usd, 1); // no fee taken
    assert.approximately(Number(p0.feeShares.mul(t0.held).div(t0.shares)), T / 10, 2); // p2's fee, waiting
    await vcredit(STABLE); // books the entry and sweeps the waiting fee shares into the vault's position
    assert.ok((await fetchPool()).feeShares.isZero());
    // another fee waits in the pool: it counts in the next close without a credit
    const f = await nextDay(20);
    await perpDeposit(p2, LONG2, 200 * T, f); // 0.2 token fee
    await deposit(STABLE, bob, 10 * USD, 0, f);
    await settle(f, V(100));
    const p = await fetchPool();
    const t = p.tiers[HEDGE];
    const waiting = Number(p.feeShares.mul(t.held).div(t.shares));
    assert.approximately(waiting, T / 5, 2);
    const v = await fetchVault(STABLE);
    const mine = await vaultPerpTokens(STABLE);
    const expectNav = (await usdcBal(usdcAcc(STABLE))) - v.owedUsdc.toNumber() - v.pendingUsdc.toNumber()
      + mine + waiting + (await balOf(stockAcc(STABLE)));
    await closeDay(STABLE);
    assert.approximately((await fetchVday(STABLE, f)).nav.toNumber(), expectNav, 3);
    await perpConfigure({ treasury: { 0: treasury.publicKey } } as any);
  });

  it("sync_member books once; with nothing to book it changes nothing and emits nothing", async () => {
    const s1 = await syncMember(STABLE, bob.publicKey); // bob's $10 of the last close: priced, not booked yet
    assert.include((await txOf(s1)).names, "memberSynced");
    const m1 = JSON.stringify(await fetchMember(STABLE, bob.publicKey));
    for (let i = 0; i < 2; i++) {
      const s2 = await syncMember(STABLE, bob.publicKey);
      assert.notInclude((await txOf(s2)).names, "memberSynced");
    }
    assert.equal(JSON.stringify(await fetchMember(STABLE, bob.publicKey)), m1);
  });

  it("the vault's books add up: pending, owed and shares match the members", async () => {
    for (const kind of [STABLE, STOCK]) {
      const v = await fetchVault(kind);
      let sum = new BN(0), owed = new BN(0);
      for (const k of [alice, bob, carol, dave, mallory]) {
        if (!(await conn.getAccountInfo(memberPda(kind, k.publicKey), "processed"))) continue;
        await syncMember(kind, k.publicKey);
        const m = await fetchMember(kind, k.publicKey);
        sum = sum.add(m.shares).add(m.redShares);
        owed = owed.add(m.owedUsdc);
        if (m.depDay.toNumber() === 0) assert.equal(m.depUsdc.toNumber(), 0);
      }
      assert.ok(sum.lte(v.totalShares), `shares ${sum} > total ${v.totalShares}`);
      assert.ok(owed.lte(v.owedUsdc), `owed ${owed} > vault owed ${v.owedUsdc}`);
      assert.isAtMost(v.stockLedger.toNumber(), await balOf(stockAcc(kind)));
      assert.isAtMost(v.usdcLedger.toNumber(), await usdcBal(usdcAcc(kind)));
    }
  });
});
