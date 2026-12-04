// One-off, by hand: set up the SharePot vaults on a perp pool. Prints what it would do (addresses only, never a key)
// unless --yes; every step checks its precondition, skips what is already done, and stops at the first one that fails.
// Run it again after a failure: it picks up where it stopped. deploy/solana-vault.md has the whole order.
//
//   node scripts/solana-vault-init.mjs keys --keeper-key <file> --desk-key <file>
//        creates the keeper and desk keys if missing (mode 600) and prints their addresses
//   SOLANA_PERP_NET=devnet CLUSTER_RPC=<url> node scripts/solana-vault-init.mjs setup --admin <pool admin key> \
//        --keeper <pubkey>|--keeper-key <file> --desk <pubkey>|--desk-key <file> --faucet-key <faucet key> \
//        [--symbol SPY] [--usdc-mint <address>] [--user-lead 1200] [--value-scale 100000000] [--desk-usdc 1000000] \
//        [--desk-stock 1000] [--keeper-sol 1] [--stable-turnover 10000] [--stock-turnover <bps>] [--yes]
//   SOLANA_PERP_NET=devnet CLUSTER_RPC=<url> node scripts/solana-vault-init.mjs retire-seed --treasury-key <old treasury key> [--symbol SPY] [--yes]
//   SOLANA_PERP_NET=devnet CLUSTER_RPC=<url> node scripts/solana-vault-init.mjs seed --seed-key <file> --faucet-key <faucet key> [--usdc 1000] [--symbol SPY] [--yes]
//        the platform's own deposit in each vault, never withdrawn, so a vault never empties (audit fix review R-9: when
//        every member leaves, its last NAV is 0, the desk-trade cap with it, and a fall before the exits fill is a real
//        shortfall nobody shares). Test networks only: the faucet key mints the test USDC (it is the mock USDC's mint
//        authority) and pays the seed key's SOL; --usdc each (default 1,000) for the current member window. A vault
//        where the seed key already has shares or a deposit waiting is done. Put the seed key's address into
//        solana-perps.json `demoWallets`: the pages label it as ours.
//   node scripts/solana-vault-init.mjs keys --seed-key <file>    creates the seed key if missing (mode 600), prints its address
//
// `setup`, in this order (the perp program upgrade and the vault program deploy are solana CLI steps done before):
//   1. migrate_pool       the perp pool grows to the new layout (admin). Until then the upgraded perp program cannot read it.
//   2. vault program      must be deployed at solana-perps.json `vaultProgramId` (checked, not deployed here).
//   3. mock USDC          classic SPL Token, 6 decimals, mint authority = the faucet key (the site's faucet and the desk
//                         mint from it), no freeze authority. Reused if --usdc-mint / solana-perps.json `usdcMint` exists.
//   4. init_vault x 2     stable (kind 0) on the pool's hedge tier; stock (kind 1) on its Long 2x tier (long, c = 1);
//                         keeper and desk as given; value scale 1e8 (SPY values: 8 decimals; total return since 2026-12-04).
//   5. perp Vaults        [stable Authority, stock Authority]: they may request until the cutoff.
//   6. perp UserLead      users (and vault members) stop --user-lead seconds before each cutoff (20 min).
//   7. perp Treasury      --treasury <pubkey>: the platform's fee account (every fee becomes its hedge shares; it pays
//                         none). The vaults are fee-free by being in the pool's Vaults (step 5), not by being the
//                         treasury (2026-12-04: the fees are the platform's). Without --treasury the step only says who
//                         it is. A treasury's hedge position stays its own after a change (an ordinary position then).
//   8. credit x 2         opens both vaults' perp positions (the admin pays the rent; the keeper would otherwise).
//   9. desk               its USDC and stock accounts, --desk-usdc minted and --desk-stock sent from the faucet key.
//  10. keeper SOL         tops the keeper up to --keeper-sol (it pays every fee and the rent of its positions' days).
//  11. turnover           the stable vault's desk-trade cap to --stable-turnover (10000 bps: a full hedge entry or exit
//                         fits one gap); the stock vault keeps the program's 2500 unless --stock-turnover is given.
// Then put the printed `vaultProgramId` / `usdcMint` into server/solana-perps.json (the keeper and the site switch on).
import fs from "node:fs";
import path from "node:path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, MINT_SIZE, createInitializeMint2Instruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction, createTransferCheckedInstruction,
} from "@solana/spl-token";

const mode = process.argv[2], args = process.argv.slice(3);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const YES = args.includes("--yes");
const load = (f) => { if (!f || !fs.existsSync(f)) throw new Error(`key file ${f ?? "(not given)"} is missing`); return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8")))); };
const say = (...a) => console.log(...a);
const step = (n, name) => say(`\n[${n}] ${name}`);

if (mode === "keys") {
  const given = ["keeper-key", "desk-key", "seed-key"].filter((k) => opt(k));
  if (!given.length) throw new Error("--keeper-key <file> --desk-key <file> (and/or --seed-key <file>) are required");
  for (const k of given) {
    const f = opt(k);
    if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 }); say(`${k}: created ${f}`); }
    say(`${k}: ${load(f).publicKey.toBase58()}`);
  }
  process.exit(0);
}

const C = await import("../server/solana-perp/chain.mjs");
const VC = await import("../server/solana-vault/vchain.mjs");
const pool = C.POOLS.find((p) => p.symbol === opt("symbol", "SPY"));
if (!pool) throw new Error(`no ${opt("symbol", "SPY")} pool in solana-perps.json ${C.NET}`);
const send = (ixs, signers) => C.send(ixs, signers);
const P = new PublicKey(pool.address);
const perp = C.program;

if (mode === "retire-seed") {
  const t = load(opt("treasury-key")), st = await C.readPool(pool), owner = t.publicKey, tier = st.hedgeTier;
  const pos = await perp.account.position.fetchNullable(C.posPda(P, owner, tier));
  say(`old treasury ${owner.toBase58()}, pool ${pool.address}, hedge tier ${tier}; the pool's treasury now: ${st.treasury}${st.treasury === owner.toBase58() ? " (still this key: its exit is fee-free)" : " (not this key: its exit pays the 0.1 % fee, to the treasury)"}`);
  if (!pos) { say("it has no hedge position: nothing to retire"); process.exit(0); }
  const p = C.normPos(pos), u = await C.userIxs(pool, owner, st), now = await C.chainNow();
  for (const x of p.exits) {
    const s = await C.fillingDay(pool, x.day);
    if (!s) { say(`exit of day ${x.day} waits for its close`); continue; }
    say(`withdraw its filled exit of day ${x.day} (settled at day ${s.day})`);
    if (YES) say("  claim:", await send([u.ensureAta(), await u.claim(tier, x.day, s.day)], [t]));
  }
  const shares = p.gen === st.tiers[tier].gen ? p.shares : 0n;
  if (shares > 0n) {
    const cur = await C.currentDay(pool, st, now);
    if (!cur || now >= cur.cutoff - st.userLeadSecs - 60) { say("no day open for users right now (user cutoff passed): run it again after the close"); process.exit(0); }
    say(`exit all ${shares} hedge shares (≈ ${Number((shares * st.tiers[tier].held) / st.tiers[tier].shares) / 1e8} tokens) at day ${cur.day}'s close`);
    if (YES) say("  exit:", await send([await u.redeem(cur.day, tier, shares)], [t]));
  }
  if (!YES) say("\ndry run: add --yes to send");
  process.exit(0);
}

if (mode === "seed") {
  if (!C.cfg.test) throw new Error("seed: test networks only (on a real network the platform deposits from its own funds, by hand)");
  if (!VC.VAULTS_ON) throw new Error(`solana-perps.json ${C.NET} has no vaultProgramId / usdcMint yet (step 4 first)`);
  const seedKey = load(opt("seed-key")), fk = load(opt("faucet-key")), me = seedKey.publicKey;
  const amount = BigInt(Math.round(Number(opt("usdc", 1000)) * 1e6));
  if (!(amount >= 1_000_000n)) throw new Error("--usdc must be at least 1");
  const st = await C.readPool(pool), now = await C.chainNow();
  // the member window open now (engine.rs request_day): the scheduled day with prev_cutoff − lead ≤ now < cutoff − lead
  const days = await C.readDays(pool, Array.from({ length: Math.max(0, Math.min(st.lastScheduled, st.lastSettled + 12) - st.lastSettled) }, (_, i) => st.lastSettled + 1 + i));
  const day = days.find((d) => d && d.state === C.State.Scheduled && d.prevCutoff - st.userLeadSecs <= now && now < d.cutoff - st.userLeadSecs);
  say(JSON.stringify({ net: C.NET, pool: pool.address, seed: me.toBase58(), faucet: fk.publicKey.toBase58(), usdcEach: Number(amount) / 1e6, day: day?.day ?? null }, null, 1));
  if (!day) { say("no member window open right now (between a user cutoff and the close, or the next day not scheduled): run it again after the close"); process.exit(1); }
  let pending = 0;
  for (const kind of [VC.STABLE, VC.STOCK]) {
    const name = kind === VC.STABLE ? "stable" : "stock", v = await VC.readVault(pool, kind);
    if (!v) { say(`${name} vault: does not exist yet`); continue; }
    const m = await VC.readMember(v.address, me);
    if (m && (m.shares > 0n || m.depDay)) { say(`${name} vault: done (the seed key holds ${m.shares} shares${m.depDay ? `, a deposit waits for day ${m.depDay}'s close` : ""})`); continue; }
    const vix = await VC.vaultIxs(pool, v), ata = VC.usdcAta(me), bal = await VC.balanceOf(ata);
    const ixs = [];
    if ((await C.conn.getBalance(me)) < 20_000_000) ixs.push(SystemProgram.transfer({ fromPubkey: fk.publicKey, toPubkey: me, lamports: 50_000_000 }));
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(fk.publicKey, ata, me, VC.USDC_MINT, TOKEN_PROGRAM_ID));
    if (bal < amount) ixs.push(createMintToInstruction(VC.USDC_MINT, ata, fk.publicKey, amount - bal, [], TOKEN_PROGRAM_ID));
    ixs.push(await vix.deposit(me, day.day, amount, 0n, await VC.memberBookDays(v, me)));
    pending++;
    say(`${name} vault: ${YES ? "deposit" : "would deposit"} $${Number(amount) / 1e6} test USDC from ${me.toBase58()} for day ${day.day}'s close`);
    if (YES) say(`  sent: ${await send(ixs, [fk, seedKey])}`);
  }
  if (!YES && pending) say("\ndry run: add --yes to send");
  process.exit(0);
}

if (mode !== "setup") { say("usage: solana-vault-init.mjs keys|setup|retire-seed|seed … (see the header)"); process.exit(2); }

const admin = load(opt("admin"));
const pubOf = (k) => (opt(`${k}-key`) ? load(opt(`${k}-key`)).publicKey : opt(k) ? new PublicKey(opt(k)) : null);
const keeper = pubOf("keeper"), desk = pubOf("desk");
if (!keeper || !desk) throw new Error("--keeper/--keeper-key and --desk/--desk-key are required");
const faucet = opt("faucet-key") ? load(opt("faucet-key")) : null;
const userLead = Number(opt("user-lead", 1200)), valueScale = BigInt(opt("value-scale", "100000000"));
const deskUsdc = BigInt(Math.round(Number(opt("desk-usdc", 1_000_000)) * 1e6)), deskStock = BigInt(Math.round(Number(opt("desk-stock", 1000)) * 1e8));
const keeperSol = Number(opt("keeper-sol", 1));
if (!VC.VAULT_PROGRAM_ID) throw new Error(`solana-perps.json ${C.NET} has no vaultProgramId`);
const vp = VC.vprogram;
const conn = C.conn;
const done = (what) => say(`  done: ${what}`);
const would = async (what, fn) => { if (!YES) return say(`  would: ${what}`); say(`  ${what}: ${await fn()}`); };
const stop = (why) => { say(`  STOP: ${why}`); process.exit(1); };

say(JSON.stringify({ net: C.NET, pool: pool.address, perpProgram: C.programId.toBase58(), vaultProgram: VC.VAULT_PROGRAM_ID.toBase58(), admin: admin.publicKey.toBase58(),
  keeper: keeper.toBase58(), desk: desk.toBase58(), faucet: faucet?.publicKey.toBase58() ?? null, userLeadSecs: userLead }, null, 1));

// 1. migrate_pool
step(1, "migrate_pool (perp pool → the layout with user_lead_secs and vaults)");
{
  const info = await conn.getAccountInfo(P);
  if (!info) stop(`pool ${pool.address} not found`);
  const newLen = C.POOL_LEN;
  if (info.data.length >= newLen) done(`pool is ${info.data.length} bytes: already migrated`);
  else {
    say(`  pool is ${info.data.length} bytes, the new layout ${newLen}`);
    const ix = await perp.methods.migratePool().accountsPartial({ pool: P, admin: admin.publicKey, systemProgram: SystemProgram.programId }).instruction();
    const sim = await conn.simulateTransaction(Object.assign(new Transaction().add(ix), { feePayer: admin.publicKey, recentBlockhash: (await conn.getLatestBlockhash()).blockhash }));
    if (sim.value.err) stop(`migrate_pool does not simulate (${JSON.stringify(sim.value.err)}): is the perp program upgraded (solana program deploy, deploy/solana-vault.md) and --admin the pool's admin?\n  ${(sim.value.logs ?? []).slice(-3).join("\n  ")}`);
    await would("migrate_pool", () => send([ix], [admin]));
  }
}
const st0 = await C.readPool(pool);
if (st0.admin !== admin.publicKey.toBase58()) stop(`--admin is ${admin.publicKey.toBase58()}, the pool's admin is ${st0.admin}`);

// 2. vault program
step(2, `vault program ${VC.VAULT_PROGRAM_ID.toBase58()} deployed`);
{
  const info = await conn.getAccountInfo(VC.VAULT_PROGRAM_ID);
  if (!info?.executable) stop("not deployed: solana program deploy --program-id <the vault program keypair> target/deploy/sharepot_vault.so");
  done("executable");
}

// 3. mock USDC
step(3, "mock USDC mint (classic SPL Token, 6 decimals, mint authority = the faucet key)");
let usdcMint = opt("usdc-mint") ? new PublicKey(opt("usdc-mint")) : VC.USDC_MINT;
if (usdcMint && (await conn.getAccountInfo(usdcMint))) {
  const m = (await conn.getParsedAccountInfo(usdcMint)).value.data.parsed.info;
  done(`reusing ${usdcMint.toBase58()} (decimals ${m.decimals}, mint authority ${m.mintAuthority})`);
  if (m.decimals !== 6) stop("the USDC mint must have 6 decimals");
  if (faucet && m.mintAuthority !== faucet.publicKey.toBase58()) say(`  WARNING: the faucet key ${faucet.publicKey.toBase58()} is not its mint authority: the site's USDC faucet and the desk's top-ups will fail`);
} else {
  if (!faucet) stop("--faucet-key is required to create the mock USDC (its mint authority)");
  const mk = Keypair.generate();
  usdcMint = mk.publicKey;
  say(`  new mint ${usdcMint.toBase58()}`);
  await would("create mint", async () => send([
    SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: mk.publicKey, space: MINT_SIZE, lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE), programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(mk.publicKey, 6, faucet.publicKey, null, TOKEN_PROGRAM_ID)], [admin, mk]));
  if (!YES) say("  (a dry run cannot go on without the mint: the steps below assume it)");
}

// 4. both vaults
const stockTier = st0.tiers.findIndex((t) => t.isLong && t.c === 1);
if (stockTier < 0) stop("the pool has no Long 2x tier (long, c = 1)");
const kinds = [{ kind: VC.STABLE, tier: st0.hedgeTier, name: "stable" }, { kind: VC.STOCK, tier: stockTier, name: "stock" }];
const stockTp = await C.tokenProgramOf(pool.mint);
for (const k of kinds) {
  const v = VC.vaultAddr(P, k.kind), auth = VC.authAddr(v);
  step(4, `init_vault ${k.name} (kind ${k.kind}, tier ${k.tier}): vault ${v.toBase58()}, authority ${auth.toBase58()}`);
  const have = await vp.account.vault.fetchNullable(v);
  if (have) {
    done(`exists (keeper ${have.keeper.toBase58()}, desk ${have.desk.toBase58()}, usdc ${have.usdcMint.toBase58()})`);
    if (!have.usdcMint.equals(usdcMint)) stop(`the ${k.name} vault uses USDC ${have.usdcMint.toBase58()}, not ${usdcMint.toBase58()}`);
    if (!have.keeper.equals(keeper) || !have.desk.equals(desk)) say("  NOTE: its keeper/desk differ from the ones given (change them with the vault's configure)");
    continue;
  }
  await would("init_vault", async () => send([await vp.methods.initVault({ kind: k.kind, tier: k.tier, valueScale: new C.BN(valueScale.toString()), keeper, desk }).accountsPartial({
    vault: v, authority: auth, perpPool: P, usdcMint, stockMint: new PublicKey(pool.mint), usdcAccount: VC.usdcAccAddr(v), stockAccount: VC.stockAccAddr(v), admin: admin.publicKey,
    usdcTokenProgram: TOKEN_PROGRAM_ID, stockTokenProgram: stockTp, systemProgram: SystemProgram.programId }).instruction()], [admin]));
}
const auths = kinds.map((k) => VC.authAddr(VC.vaultAddr(P, k.kind)));
const configure = async (change) => send([await perp.methods.configure(change).accountsPartial({ pool: P, signer: admin.publicKey }).instruction()], [admin]);
const st1 = await C.readPool(pool);

// 5. the vaults may request until the cutoff
step(5, `perp configure Vaults([${auths.map((a) => a.toBase58()).join(", ")}])`);
if (st1.vaults[0] === auths[0].toBase58() && st1.vaults[1] === auths[1].toBase58()) done("set");
else await would("configure Vaults", () => configure({ vaults: { 0: auths } }));

// 6. the user lead
step(6, `perp configure UserLead(${userLead})`);
if (st1.userLeadSecs === userLead) done("set");
else await would("configure UserLead", () => configure({ userLead: { 0: new C.BN(userLead) } }));

// 7. the platform's fee account (the vaults are fee-free as listed vaults, step 5)
const treasuryTo = opt("treasury") ? new PublicKey(opt("treasury")) : null;
step(7, `perp configure Treasury(${treasuryTo ? treasuryTo.toBase58() : "unchanged: no --treasury"}) — the platform's fee account`);
if (!treasuryTo) done(`unchanged (${st1.treasury})`);
else if (st1.treasury === treasuryTo.toBase58()) done("set");
else {
  const cur = await C.readPool(pool), stableAuth = auths[0].toBase58();
  // the stable vault must be fee-free as a listed vault before it stops being the treasury (else its hedge pays 0.1 %)
  if (!cur.vaults.includes(stableAuth)) throw new Error(`the stable vault's Authority ${stableAuth} is not in the pool's Vaults (step 5): switching the treasury now would make its hedge pay the fee`);
  const old = new PublicKey(cur.treasury), oldPos = await perp.account.position.fetchNullable(C.posPda(P, old, cur.hedgeTier));
  if (oldPos && BigInt(oldPos.shares.toString()) > 0n) say(`  NOTE: the old treasury ${old.toBase58()} keeps its hedge position (${oldPos.shares.toString()} shares) as an ordinary one`);
  // fee shares waiting in the pool are the treasury's and the stable vault's NAV counts them while it is the treasury:
  // swept into its hedge position in the same transaction as the switch (else the new treasury would take them and the
  // vault's NAV would drop at its next close: fees review F1)
  const sweep = cur.treasury === stableAuth && cur.feeShares > 0n && cur.feeGen === cur.tiers[cur.hedgeTier].gen;
  if (sweep) say(`  the stable vault takes in the ${cur.feeShares} fee shares waiting for it first (same transaction)`);
  const ixs = async () => [...(sweep ? [await C.ix.credit(pool, auths[0], cur.hedgeTier, admin.publicKey)] : []),
    await perp.methods.configure({ treasury: { 0: treasuryTo } }).accountsPartial({ pool: P, signer: admin.publicKey }).instruction()];
  await would(`${sweep ? "credit (the stable vault's fee shares) + " : ""}configure Treasury`, async () => send(await ixs(), [admin]));
}

// 8. both vaults' perp positions
for (const [i, k] of kinds.entries()) {
  const pos = C.posPda(P, auths[i], k.tier);
  step(8, `credit: the ${k.name} vault's perp position ${pos.toBase58()}`);
  if (await conn.getAccountInfo(pos)) done("exists");
  else await would("credit", async () => send([await C.ix.credit(pool, auths[i], k.tier, admin.publicKey)], [admin]));
}

// 9. the desk
step(9, `desk ${desk.toBase58()}: ${Number(deskUsdc) / 1e6} USDC (minted) and ${Number(deskStock) / 1e8} ${pool.tokenSymbol} (from the faucet key)`);
{
  const dU = getAssociatedTokenAddressSync(usdcMint, desk, false, TOKEN_PROGRAM_ID), dS = getAssociatedTokenAddressSync(new PublicKey(pool.mint), desk, false, stockTp);
  const bal = async (a) => { try { return BigInt((await conn.getTokenAccountBalance(a)).value.amount); } catch { return 0n; } };
  const hasU = await bal(dU), hasS = await bal(dS);
  say(`  accounts ${dU.toBase58()} (USDC ${Number(hasU) / 1e6}), ${dS.toBase58()} (${pool.tokenSymbol} ${Number(hasS) / 1e8})`);
  if (hasU >= deskUsdc && hasS >= deskStock) done("funded");
  else {
    if (!faucet) stop("--faucet-key is required to fund the desk");
    const ixs = [createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, dU, desk, usdcMint, TOKEN_PROGRAM_ID), createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, dS, desk, new PublicKey(pool.mint), stockTp)];
    if (hasU < deskUsdc) ixs.push(createMintToInstruction(usdcMint, dU, faucet.publicKey, deskUsdc - hasU, [], TOKEN_PROGRAM_ID));
    if (hasS < deskStock) {
      const from = getAssociatedTokenAddressSync(new PublicKey(pool.mint), faucet.publicKey, false, stockTp), have = await bal(from);
      if (have < deskStock - hasS) stop(`the faucet key holds ${Number(have) / 1e8} ${pool.tokenSymbol}, the desk needs ${Number(deskStock - hasS) / 1e8}`);
      ixs.push(createTransferCheckedInstruction(from, new PublicKey(pool.mint), dS, faucet.publicKey, deskStock - hasS, 8, [], stockTp));
    }
    await would("fund the desk", () => send(ixs, [admin, faucet]));
  }
}

// 10. the keeper's SOL
step(10, `keeper ${keeper.toBase58()} SOL ≥ ${keeperSol}`);
{
  const have = await conn.getBalance(keeper), want = Math.round(keeperSol * LAMPORTS_PER_SOL);
  if (have >= want) done(`${have / LAMPORTS_PER_SOL} SOL`);
  else await would(`send ${(want - have) / LAMPORTS_PER_SOL} SOL from the admin`, () => send([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: keeper, lamports: want - have })], [admin]));
}

// 11. the desk-trade cap per vault (turnover_bps): the stable vault 10,000 (its whole value a day, so a full hedge entry
//     or exit fits one gap, as the product promises); the stock vault keeps the program's 2,500 (its band trades move
//     half a difference at a time; deposits carry their own allowance)
const turnover = { [VC.STABLE]: Number(opt("stable-turnover", 10_000)), [VC.STOCK]: opt("stock-turnover") != null ? Number(opt("stock-turnover")) : null };
for (const k of kinds) {
  const want = turnover[k.kind];
  if (want == null) continue;
  if (!(Number.isInteger(want) && want >= 0 && want <= 20_000)) stop(`--${k.name}-turnover must be 0..20000`);
  step(11, `${k.name} vault configure Turnover(${want})`);
  const v = VC.vaultAddr(P, k.kind), have = await vp.account.vault.fetchNullable(v);
  if (have && have.turnoverBps === want) { done(`turnover_bps ${want}`); continue; }
  await would(`configure Turnover(${want})`, async () => send([await vp.methods.configure({ turnover: { 0: want } }).accountsPartial({ vault: v, signer: admin.publicKey }).instruction()], [admin]));
}

say(`\nserver/solana-perps.json ${C.NET}: "vaultProgramId": "${VC.VAULT_PROGRAM_ID.toBase58()}", "usdcMint": "${usdcMint.toBase58()}"`);
say(JSON.stringify({ result: YES ? "sent" : "dry-run", vaultProgramId: VC.VAULT_PROGRAM_ID.toBase58(), usdcMint: usdcMint.toBase58(),
  vaults: kinds.map((k, i) => ({ kind: k.kind, tier: k.tier, vault: VC.vaultAddr(P, k.kind).toBase58(), authority: auths[i].toBase58() })) }));
if (!YES) say("dry run: add --yes to send");
process.exit(0);
