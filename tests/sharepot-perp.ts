// End-to-end test of the SharePot Perp program on a local validator, with a Token-2022 mint that has the same
// extension set as a real xStock. Days are a few seconds long on the chain's own clock (the Clock sysvar), so
// this covers the accounts, PDAs, token CPIs and the day lifecycle; the money rules are tested natively, with any
// clock, in programs/sharepot-perp/src/engine/tests.rs. Run: scripts/test-perp-local.sh
import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL, Transaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, ExtensionType, AccountState, getMintLen, getAccount,
  createInitializeMintInstruction, createInitializeMetadataPointerInstruction, createInitializePermanentDelegateInstruction,
  createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction, createInitializePausableConfigInstruction,
  createInitializeTransferHookInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
} from "@solana/spl-token";
import { assert } from "chai";
import { SharepotPerp } from "../target/types/sharepot_perp";

const wallSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = 100_000_000; // 1 token (xStocks use 8 decimals)
const V = (usd: number) => new BN(Math.round(usd * 1e8)); // token value, 8-decimal fixed point
const LONG3 = 0, LONG2 = 1, HEDGE = 2, SHORT1 = 3, SHORT2 = 4;
const DISPUTE = 20;

describe("sharepot-perp: daily-settled long/short pool paid in the stock token", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.SharepotPerp as Program<SharepotPerp>;
  const conn = provider.connection;
  const now = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "processed"))!.data.readBigInt64LE(32));
  const sleepUntil = async (ts: number) => { while ((await now()) <= ts) await wallSleep(250); };

  const admin = (provider.wallet as anchor.Wallet).payer;
  const issuer = Keypair.generate(), operator = Keypair.generate(), guardian = Keypair.generate(), treasury = Keypair.generate();
  const alice = Keypair.generate(), bob = Keypair.generate(), carol = Keypair.generate(), dave = Keypair.generate();
  const people: Record<string, Keypair> = { admin, treasury, alice, bob, carol, dave };
  let mint: PublicKey;
  const ata: Record<string, PublicKey> = {};
  const POOL_ID = new BN(1);
  let pool: PublicKey, vault: PublicKey;

  const poolPda = (m: PublicKey, id: BN) => PublicKey.findProgramAddressSync([Buffer.from("pool"), m.toBuffer(), id.toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const vaultPda = (p: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("vault"), p.toBuffer()], program.programId)[0];
  const dayPda = (d: number) => PublicKey.findProgramAddressSync([Buffer.from("day"), pool.toBuffer(), new BN(d).toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const posPda = (u: PublicKey, tier: number) => PublicKey.findProgramAddressSync([Buffer.from("pos"), pool.toBuffer(), u.toBuffer(), Buffer.from([tier])], program.programId)[0];
  const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const expectErr = async (p: Promise<any>, code: string) => {
    try { await p; assert.fail("expected " + code); } catch (e: any) {
      const msg = `${e.error?.errorCode?.code ?? ""} ${e.name ?? ""} ${e.message ?? ""} ${(e.logs ?? []).join(" ")}`;
      assert.include(msg, code, `got ${msg}`);
    }
  };
  const bal = async (a: PublicKey) => Number((await getAccount(conn, a, "processed", T22)).amount);
  const fetchPool = () => program.account.pool.fetch(pool, "processed");
  const fetchDay = (d: number) => program.account.day.fetch(dayPda(d), "processed");
  const fetchPos = (u: PublicKey, tier: number) => program.account.position.fetch(posPda(u, tier), "processed");
  /** Raw tokens `u` owns in `tier` (booked shares at the tier's share price). */
  const tokensOf = async (u: PublicKey, tier: number) => {
    const p = await fetchPool(), pos = await fetchPos(u, tier), t = p.tiers[tier];
    if (t.shares.isZero() || pos.gen !== t.gen) return 0;
    return Number(pos.shares.mul(t.held).div(t.shares));
  };

  async function createXStock(hook: PublicKey = PublicKey.default): Promise<PublicKey> {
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
      createInitializeTransferHookInstruction(m.publicKey, issuer.publicKey, hook, T22),
      createInitializeMintInstruction(m.publicKey, 8, issuer.publicKey, issuer.publicKey, T22));
    await provider.sendAndConfirm(tx, [m]);
    return m.publicKey;
  }

  // launch tiers: long 3x, long 2x, hedge, short 1x, short 2x
  const initArgs = (over: any = {}) => ({
    id: POOL_ID, operator: operator.publicKey, guardian: guardian.publicKey, treasury: treasury.publicKey,
    feeBps: 0, fundingBps: 0, disputeWindowSecs: new BN(DISPUTE), nTiers: 5,
    cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: HEDGE, ...over,
  });

  before(async () => {
    for (const k of [issuer, operator, guardian, treasury, alice, bob, carol, dave]) {
      const sig = await conn.requestAirdrop(k.publicKey, 2 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    mint = await createXStock();
    const tx = new Transaction();
    for (const [n, k] of Object.entries(people)) {
      ata[n] = getAssociatedTokenAddressSync(mint, k.publicKey, false, T22);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata[n], k.publicKey, mint, T22),
        createMintToInstruction(mint, ata[n], issuer.publicKey, BigInt(10_000) * BigInt(T), [], T22));
    }
    await provider.sendAndConfirm(tx, [issuer]);
    pool = poolPda(mint, POOL_ID);
    vault = vaultPda(pool);
  });

  const init = (args: any, m: PublicKey) => {
    const p = poolPda(m, args.id);
    return program.methods.initPool(args).accountsPartial({ pool: p, vault: vaultPda(p), mint: m, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
  };
  const schedule = async (cutoff: number, signer = operator) => {
    const d = (await fetchPool()).lastScheduled.toNumber() + 1;
    await program.methods.schedule(new BN(cutoff)).accountsPartial({ pool, day: dayPda(d), signer: signer.publicKey, systemProgram: SystemProgram.programId }).signers([signer]).rpc();
    return d;
  };
  /** Settled days that filled `u`'s pending entries in `tier` (what a client passes for booking). */
  const bookDays = async (u: PublicKey, tier: number) => {
    const info = await conn.getAccountInfo(posPda(u, tier), "processed");
    if (!info) return [];
    const pos = await fetchPos(u, tier);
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
  const deposit = async (who: Keypair, tier: number, amount: number, day: number) =>
    program.methods.requestDeposit(tier, new BN(amount)).accountsPartial({
      pool, day: dayPda(day), position: posPda(who.publicKey, tier), vault, mint, userToken: ata[nameOf(who)], user: who.publicKey,
      tokenProgram: T22, systemProgram: SystemProgram.programId,
    }).remainingAccounts(await bookDays(who.publicKey, tier)).signers([who]).rpc();
  const cancel = (who: Keypair, tier: number, amount: number, day: number) =>
    program.methods.cancelDeposit(tier, new BN(amount)).accountsPartial({
      pool, day: dayPda(day), position: posPda(who.publicKey, tier), vault, mint, userToken: ata[nameOf(who)], user: who.publicKey, tokenProgram: T22,
    }).signers([who]).rpc();
  const redeem = async (who: Keypair, tier: number, shares: BN, day: number) =>
    program.methods.requestRedeem(tier, shares).accountsPartial({ pool, day: dayPda(day), position: posPda(who.publicKey, tier), user: who.publicKey })
      .remainingAccounts(await bookDays(who.publicKey, tier)).signers([who]).rpc();
  const propose = (signer: Keypair, day: number, value: BN) =>
    program.methods.propose(value, Array.from(Buffer.alloc(32, day))).accountsPartial({ pool, day: dayPda(day), signer: signer.publicKey }).signers([signer]).rpc();
  const settle = (signer: Keypair, day: number) =>
    program.methods.settle().accountsPartial({ pool, day: dayPda(day), signer: signer.publicKey }).signers([signer]).rpc();
  const credit = async (owner: PublicKey, tier: number, payer: Keypair) =>
    program.methods.credit(tier).accountsPartial({ pool, position: posPda(owner, tier), owner, payer: payer.publicKey, systemProgram: SystemProgram.programId })
      .remainingAccounts(await bookDays(owner, tier)).signers([payer]).rpc();
  const nameOf = (k: Keypair) => Object.entries(people).find(([, v]) => v.publicKey.equals(k.publicKey))![0];
  /** Proposes `value` (operator), then the admin settles at once. */
  const closeNow = async (day: number, value: BN) => {
    await sleepUntil((await fetchDay(day)).cutoff.toNumber());
    await propose(operator, day, value);
    await settle(admin, day);
  };

  it("creates the pool; refuses a bad tier layout and a mint with an active transfer hook", async () => {
    const other = await createXStock();
    await expectErr(init(initArgs({ hedgeTier: LONG2 }), other), "BadConfig"); // the hedge must be short, c = 1
    await expectErr(init(initArgs({ feeBps: 101 }), other), "BadConfig");
    const hooked = await createXStock(Keypair.generate().publicKey);
    await expectErr(init(initArgs(), hooked), "UnsupportedMint");
    await init(initArgs(), mint);
    const p = await fetchPool();
    assert.equal(p.nTiers, 5);
    assert.deepEqual(p.tiers.map((t: any) => [t.c, t.isLong]), [[2, true], [1, true], [1, false], [2, false], [3, false]]);
    assert.ok(p.vault.equals(vault) && p.mint.equals(mint));
    assert.equal(p.maxMoveBps, 5000);
  });

  it("schedules days: operator only, increasing, at most 30 days ahead", async () => {
    const t = await now();
    await expectErr(schedule(t + 30, alice), "NotOperator");
    await expectErr(schedule(t + 31 * 86_400), "BadCutoff");
    const d1 = await schedule(t + 12);
    assert.equal(d1, 1);
    await expectErr(schedule(t + 12), "BadCutoff");
    const day = await fetchDay(1);
    assert.equal(day.cutoff.toNumber(), t + 12);
    assert.equal(day.prevCutoff.toNumber(), 0);
  });

  it("day 1: entries move the tokens into the vault; a paused pool refuses them; an entry can be taken back", async () => {
    await program.methods.configure({ paused: { 0: true } } as any).accountsPartial({ pool, signer: admin.publicKey }).rpc();
    await expectErr(deposit(alice, LONG3, 10 * T, 1), "IsPaused");
    await program.methods.configure({ paused: { 0: false } } as any).accountsPartial({ pool, signer: admin.publicKey }).rpc();
    const a0 = await bal(ata.alice);
    await deposit(alice, LONG3, 10 * T, 1); // exposure 2 × 10
    assert.equal(a0 - (await bal(ata.alice)), 10 * T);
    await deposit(bob, HEDGE, 30 * T, 1); // short exposure 30
    await deposit(carol, LONG2, 5 * T, 1); // + 5 long → 25 long vs 30 short: longs fully filled
    await cancel(carol, LONG2, 2 * T, 1); // no fee configured: all 2 back
    assert.equal((await fetchPos(carol.publicKey, LONG2)).entries[0].dep.toNumber(), 3 * T);
    await expectErr(cancel(bob, LONG3, 0, 1), "AccountNotInitialized"); // no position in that tier
    assert.equal(await bal(vault), 43 * T);
    const p = await fetchPool();
    assert.equal(p.pooled.toNumber(), 43 * T);
  });

  it("day 1 close: operator proposes, a stranger cannot settle inside the window, the admin can", async () => {
    await sleepUntil((await fetchDay(1)).cutoff.toNumber());
    await expectErr(deposit(dave, HEDGE, T, 1), "NoOpenDay"); // nothing scheduled after day 1
    await expectErr(cancel(carol, LONG2, 0, 1), "NoOpenDay"); // after the bell: nothing to take back
    await expectErr(propose(alice, 1, V(100)), "NotOperator");
    await propose(operator, 1, V(100));
    await expectErr(settle(dave, 1), "InDisputeWindow");
    await settle(admin, 1);
    const day = await fetchDay(1);
    assert.equal(day.state, 3);
    assert.equal(day.coversFrom.toNumber(), 1);
    assert.equal((await fetchPool()).lastValue.toString(), V(100).toString());
    // filled entries are booked by `credit` (anyone, here dave pays nothing new: the position exists)
    await credit(alice.publicKey, LONG3, dave);
    const pos = await fetchPos(alice.publicKey, LONG3);
    assert.equal(pos.nEntries, 0);
    assert.equal(await tokensOf(alice.publicKey, LONG3), 10 * T);
  });

  it("day 2: +5 % → long 3x +15 % (fully filled); anyone settles after the dispute window", async () => {
    const t = await now();
    const d2 = await schedule(t + 6);
    await sleepUntil((await fetchDay(d2)).cutoff.toNumber());
    await propose(operator, d2, V(105));
    await expectErr(settle(dave, d2), "InDisputeWindow");
    await sleepUntil((await fetchDay(d2)).proposedAt.toNumber() + DISPUTE);
    await settle(dave, d2);
    // alice: $1,000 → $1,150 = 10.952381 tokens at $105
    const a = await tokensOf(alice.publicKey, LONG3);
    assert.approximately(a, Math.floor(1150e8 / 105), 10);
    await credit(carol.publicKey, LONG2, dave);
    assert.approximately(await tokensOf(carol.publicKey, LONG2), Math.floor(330e8 / 105), 10); // $300 → $330
    // the hedge was 23/30 filled
    const vaultBal = await bal(vault), p = await fetchPool();
    const held = p.tiers.reduce((s: number, x: any) => s + Number(x.held), 0);
    assert.isAtLeast(vaultBal, held + Number(p.dust));
  });

  it("day 3: an exit is filled at the close and withdrawn to the owner by anyone, once", async () => {
    const t = await now();
    const d3 = await schedule(t + 8);
    const sh = (await fetchPos(alice.publicKey, LONG3)).shares;
    await redeem(alice, LONG3, sh, d3);
    await expectErr(redeem(alice, LONG3, new BN(1), d3), "InsufficientShares");
    await closeNow(d3, V(105)); // unchanged price, no funding configured yet: alice gets exactly her $1,150
    const claim = (ownerToken: PublicKey) => program.methods.claim(new BN(d3)).accountsPartial({
      pool, position: posPda(alice.publicKey, LONG3), settledDay: dayPda(d3), vault, mint, ownerToken, tokenProgram: T22,
    }).rpc(); // no signer needed: the fee payer (here the test wallet, not alice) triggers it
    await expectErr(claim(ata.bob), "ConstraintTokenOwner"); // the tokens can only go to the owner
    const a0 = await bal(ata.alice);
    await claim(ata.alice);
    const got = (await bal(ata.alice)) - a0;
    assert.approximately(got, Math.floor(1150e8 / 105), 10);
    await expectErr(claim(ata.alice), "NothingToClaim");
  });

  it("day 4: operator move cap; the guardian (and only it or the admin) rejects a proposal", async () => {
    const t = await now();
    const d4 = await schedule(t + 6);
    await sleepUntil((await fetchDay(d4)).cutoff.toNumber());
    await expectErr(propose(operator, d4, V(50)), "MoveTooLarge"); // −52 % from $105
    await propose(operator, d4, V(104));
    await expectErr(program.methods.reject().accountsPartial({ pool, day: dayPda(d4), signer: alice.publicKey }).signers([alice]).rpc(), "NotGuardian");
    await expectErr(program.methods.reject().accountsPartial({ pool, day: dayPda(d4), signer: operator.publicKey }).signers([operator]).rpc(), "NotGuardian");
    await program.methods.reject().accountsPartial({ pool, day: dayPda(d4), signer: guardian.publicKey }).signers([guardian]).rpc();
    assert.equal((await fetchDay(d4)).state, 1);
    await expectErr(propose(guardian, d4, V(105)), "NotOperator");
    await propose(operator, d4, V(105));
    await settle(admin, d4);
  });

  it("days 5–6: a skipped day rolls its entries into the next close; the settled day covers both", async () => {
    const t = await now();
    const d5 = await schedule(t + 6);
    const d6 = await schedule(t + 40);
    await deposit(dave, HEDGE, 5 * T, d5);
    await expectErr(deposit(dave, HEDGE, T, d6), "WrongDay"); // day 5 is the open one
    await sleepUntil((await fetchDay(d5)).cutoff.toNumber());
    const skip = (signer: Keypair) => program.methods.skip().accountsPartial({ pool, day: dayPda(d5), next: dayPda(d6), signer: signer.publicKey }).signers([signer]).rpc();
    await expectErr(skip(alice), "NotOperator");
    await skip(operator);
    assert.equal((await fetchDay(d5)).state, 4);
    await expectErr(propose(operator, d6, V(105)), "TooEarly");
    await closeNow(d6, V(105));
    const s6 = await fetchDay(d6);
    assert.equal(s6.coversFrom.toNumber(), d5);
    await credit(dave.publicKey, HEDGE, dave);
    assert.equal((await fetchPos(dave.publicKey, HEDGE)).nEntries, 0);
    assert.approximately(await tokensOf(dave.publicKey, HEDGE), 5 * T, 10);
  });

  it("day 7: fees — only the admin sets them; a cancel keeps the fee; the treasury sweeps its fee shares", async () => {
    await expectErr(program.methods.configure({ rates: { feeBps: 10, fundingBps: 10 } } as any).accountsPartial({ pool, signer: operator.publicKey }).signers([operator]).rpc(), "NotAdmin");
    await program.methods.configure({ rates: { feeBps: 10, fundingBps: 10 } } as any).accountsPartial({ pool, signer: admin.publicKey }).rpc();
    const t = await now();
    const d7 = await schedule(t + 8);
    const a0 = await bal(ata.alice);
    await deposit(alice, LONG2, 10 * T, d7);
    await cancel(alice, LONG2, 0, d7);
    assert.equal(a0 - (await bal(ata.alice)), T / 100); // 0.1 % of 10 tokens kept
    assert.equal(Number((await fetchDay(d7)).cancelFee), T / 100);
    await closeNow(d7, V(105));
    const p = await fetchPool();
    assert.ok(!p.feeShares.isZero());
    const feeShares = p.feeShares;
    // the treasury opens its hedge position (it pays the rent) and takes the fee shares in
    await credit(treasury.publicKey, HEDGE, treasury);
    const pos = await fetchPos(treasury.publicKey, HEDGE);
    assert.equal(pos.shares.toString(), feeShares.toString());
    assert.ok((await fetchPool()).feeShares.isZero());
    assert.approximately(await tokensOf(treasury.publicKey, HEDGE), T / 100, 2);
  });

  it("user lead (12-03): admin-only, bounded; inside it users' entries, cancels and exits are refused, a registered vault's are not", async () => {
    const LEAD = 15;
    const conf = (signer: Keypair, change: any) =>
      program.methods.configure(change).accountsPartial({ pool, signer: signer.publicKey }).signers(signer === admin ? [] : [signer]).rpc();
    await expectErr(conf(operator, { userLead: { 0: new BN(LEAD) } }), "NotAdmin");
    await expectErr(conf(alice, { vaults: { 0: [alice.publicKey, PublicKey.default] } }), "NotAdmin");
    await expectErr(conf(admin, { userLead: { 0: new BN(-1) } }), "BadConfig");
    await expectErr(conf(admin, { userLead: { 0: new BN(3601) } }), "BadConfig");
    await expectErr(conf(admin, { vaults: { 0: [dave.publicKey, dave.publicKey] } }), "BadConfig");
    await conf(admin, { userLead: { 0: new BN(LEAD) } });
    await conf(admin, { vaults: { 0: [dave.publicKey, PublicKey.default] } }); // dave stands in for a vault's Authority
    let p = await fetchPool();
    assert.equal(p.userLeadSecs.toNumber(), LEAD);
    assert.ok(p.vaults[0].equals(dave.publicKey) && p.vaults[1].equals(PublicKey.default));
    const d = await schedule((await now()) + LEAD + 12);
    await deposit(alice, LONG2, 2 * T, d); // before the window: taken
    await sleepUntil((await fetchDay(d)).cutoff.toNumber() - LEAD - 1);
    // inside the window: refused, not moved to the next day
    await expectErr(deposit(alice, LONG2, T, d), "UserWindowClosed");
    await expectErr(cancel(alice, LONG2, 0, d), "UserWindowClosed");
    await expectErr(redeem(bob, HEDGE, new BN(1), d), "UserWindowClosed");
    // the registered vault: all three still taken for this day
    await deposit(dave, HEDGE, T, d);
    await cancel(dave, HEDGE, T / 2, d);
    await redeem(dave, HEDGE, new BN(1), d);
    const day = await fetchDay(d);
    assert.equal(Number(day.batches[LONG2][0].depIn), 2 * T);
    // a registered vault is fee-free (2026-12-04: the fees are the platform's): its request is in the fee-free bucket
    assert.equal(Number(day.batches[HEDGE][0].depIn), 0);
    assert.equal(Number(day.batches[HEDGE][1].depIn), T / 2);
    await closeNow(d, V(105));
    await conf(admin, { userLead: { 0: new BN(0) } });
    await conf(admin, { vaults: { 0: [PublicKey.default, PublicKey.default] } });
    p = await fetchPool();
    assert.equal(p.userLeadSecs.toNumber(), 0);
  });

  it("the vault always covers what the tiers hold plus the dust", async () => {
    const p = await fetchPool();
    const held = p.tiers.reduce((s: number, x: any) => s + Number(x.held), 0);
    assert.isAtLeast(await bal(vault), held + Number(p.dust));
  });
});
