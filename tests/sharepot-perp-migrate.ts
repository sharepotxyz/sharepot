// The 2026-12-03 Pool layout change, tested as it will happen on devnet: the perp program as it was before
// (target/deploy-v1/sharepot_perp.so, built from 79e8200 by scripts/build-perp-v1.sh) is loaded upgradeable, a
// pool is created and used with it, the program is upgraded in place to the current build, and the admin's
// migrate_pool grows the old account. Run by scripts/test-perp-local.sh on its own validator.
import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL, Transaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, ExtensionType, getMintLen, createInitializeMintInstruction,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";
import { execFileSync } from "child_process";
import { assert } from "chai";
import { SharepotPerp } from "../target/types/sharepot_perp";

const wallSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = 100_000_000;
const ADDED = 8 + 32 * 2; // user_lead_secs + vaults

describe("sharepot-perp: an old-layout pool survives the upgrade through migrate_pool", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.SharepotPerp as Program<SharepotPerp>;
  const conn = provider.connection;
  const now = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "processed"))!.data.readBigInt64LE(32));
  const admin = (provider.wallet as anchor.Wallet).payer;
  const operator = Keypair.generate(), mallory = Keypair.generate(), alice = Keypair.generate(), issuer = Keypair.generate();
  const NEW_LEN = program.account.pool.size;
  const OLD_LEN = NEW_LEN - ADDED;
  let mint: PublicKey, pool: PublicKey, vault: PublicKey, aliceAta: PublicKey;
  const poolPda = (m: PublicKey, id: BN) => PublicKey.findProgramAddressSync([Buffer.from("pool"), m.toBuffer(), id.toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const vaultPda = (p: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("vault"), p.toBuffer()], program.programId)[0];
  const dayPda = (p: PublicKey, d: number) => PublicKey.findProgramAddressSync([Buffer.from("day"), p.toBuffer(), new BN(d).toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const posPda = (p: PublicKey, u: PublicKey, tier: number) => PublicKey.findProgramAddressSync([Buffer.from("pos"), p.toBuffer(), u.toBuffer(), Buffer.from([tier])], program.programId)[0];
  const expectErr = async (p: Promise<any>, code: string) => {
    try { await p; assert.fail("expected " + code); } catch (e: any) {
      const msg = `${e.error?.errorCode?.code ?? ""} ${e.name ?? ""} ${e.message ?? ""} ${(e.logs ?? []).join(" ")}`;
      assert.include(msg, code, `got ${msg}`);
    }
  };
  const initArgs = (id: BN) => ({
    id, operator: operator.publicKey, guardian: PublicKey.default, treasury: admin.publicKey, feeBps: 10, fundingBps: 5,
    disputeWindowSecs: new BN(30), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2,
  });
  const init = (p: PublicKey, id: BN) => program.methods.initPool(initArgs(id)).accountsPartial({
    pool: p, vault: vaultPda(p), mint, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId,
  }).rpc();
  const schedule = (p: PublicKey, d: number, cutoff: number) => program.methods.schedule(new BN(cutoff)).accountsPartial({
    pool: p, day: dayPda(p, d), signer: operator.publicKey, systemProgram: SystemProgram.programId,
  }).signers([operator]).rpc();
  const deposit = (p: PublicKey, d: number, tier: number, amount: number) => program.methods.requestDeposit(tier, new BN(amount)).accountsPartial({
    pool: p, day: dayPda(p, d), position: posPda(p, alice.publicKey, tier), vault: vaultPda(p), mint, userToken: aliceAta,
    user: alice.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId,
  }).signers([alice]).rpc();
  const migrate = (p: PublicKey, signer: Keypair) => program.methods.migratePool().accountsPartial({
    pool: p, admin: signer.publicKey, systemProgram: SystemProgram.programId,
  }).signers(signer === admin ? [] : [signer]).rpc();

  before(async () => {
    for (const k of [operator, mallory, alice, issuer]) {
      await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
    }
    const m = Keypair.generate();
    const len = getMintLen([]);
    await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
      createInitializeMintInstruction(m.publicKey, 8, issuer.publicKey, null, T22)), [m]);
    mint = m.publicKey;
    aliceAta = getAssociatedTokenAddressSync(mint, alice.publicKey, false, T22);
    await provider.sendAndConfirm(new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, aliceAta, alice.publicKey, mint, T22),
      createMintToInstruction(mint, aliceAta, issuer.publicKey, BigInt(1_000) * BigInt(T), [], T22)), [issuer]);
    pool = poolPda(mint, new BN(1));
    vault = vaultPda(pool);
  });

  let old: Buffer;
  let cutoff1: number;

  it("the old program creates and uses a pool of the old size", async () => {
    await init(pool, new BN(1));
    cutoff1 = (await now()) + 3_600;
    await schedule(pool, 1, cutoff1);
    await deposit(pool, 1, 1, 10 * T);
    await deposit(pool, 1, 2, 7 * T);
    await program.methods.configure({ rates: { feeBps: 20, fundingBps: 7 } } as any).accountsPartial({ pool, signer: admin.publicKey }).rpc();
    const info = (await conn.getAccountInfo(pool, "processed"))!;
    old = Buffer.from(info.data);
    assert.equal(old.length, OLD_LEN, "the old program wrote the old layout");
  });

  it("after the upgrade the old pool cannot be read until it is migrated", async () => {
    execFileSync("solana", ["program", "deploy", "--use-rpc", "-u", conn.rpcEndpoint, "--keypair", process.env.ANCHOR_WALLET!,
      "--upgrade-authority", process.env.ANCHOR_WALLET!, "--program-id", program.programId.toBase58(), "target/deploy/sharepot_perp.so"],
      { stdio: ["ignore", "ignore", "inherit"] });
    // the upgrade takes effect from the next slot
    const s0 = await conn.getSlot("processed");
    while ((await conn.getSlot("processed")) < s0 + 2) await wallSleep(200);
    await expectErr(schedule(pool, 2, cutoff1 + 60), "AccountDidNotDeserialize");
  });

  it("migrate_pool: only the stored admin; grows the account in place; every old byte kept; new fields zero; once", async () => {
    await expectErr(migrate(pool, mallory), "NotAdmin");
    const lamports0 = (await conn.getAccountInfo(pool, "processed"))!.lamports;
    await migrate(pool, admin);
    const info = (await conn.getAccountInfo(pool, "processed"))!;
    assert.equal(info.data.length, NEW_LEN);
    assert.ok(info.owner.equals(program.programId));
    assert.ok(Buffer.from(info.data.subarray(0, OLD_LEN)).equals(old), "every old field byte-identical");
    assert.ok(info.data.subarray(OLD_LEN).every((b) => b === 0), "new fields zero");
    assert.isAtLeast(info.lamports, await conn.getMinimumBalanceForRentExemption(NEW_LEN));
    assert.isAbove(info.lamports, lamports0); // the admin paid the extra rent
    const p = await program.account.pool.fetch(pool, "processed");
    assert.ok(p.mint.equals(mint) && p.vault.equals(vault) && p.admin.equals(admin.publicKey) && p.operator.equals(operator.publicKey));
    assert.deepEqual([p.feeBps, p.fundingBps, p.maxMoveBps, p.hedgeTier, p.nTiers], [20, 7, 5000, 2, 5]);
    assert.deepEqual([p.lastScheduled.toNumber(), p.lastCutoff.toNumber(), p.disputeWindowSecs.toNumber()], [1, cutoff1, 30]);
    assert.equal(p.pooled.toString(), new BN(17 * T).toString());
    assert.equal(p.userLeadSecs.toNumber(), 0);
    assert.ok(p.vaults.every((k: PublicKey) => k.equals(PublicKey.default)));
    await expectErr(migrate(pool, admin), "AlreadyMigrated");
  });

  it("the migrated pool works with the new program; a pool created after the upgrade needs no migration", async () => {
    await schedule(pool, 2, cutoff1 + 60);
    await deposit(pool, 1, 1, T);
    const d1 = await program.account.day.fetch(dayPda(pool, 1), "processed");
    assert.equal(Number(d1.batches[1][0].depIn), 11 * T);
    await program.methods.configure({ userLead: { 0: new BN(600) } } as any).accountsPartial({ pool, signer: admin.publicKey }).rpc();
    assert.equal((await program.account.pool.fetch(pool, "processed")).userLeadSecs.toNumber(), 600);
    const fresh = poolPda(mint, new BN(2));
    await init(fresh, new BN(2));
    assert.equal((await conn.getAccountInfo(fresh, "processed"))!.data.length, NEW_LEN);
    await expectErr(migrate(fresh, admin), "AlreadyMigrated");
  });
});
