// The Solana Action (blink) of SharePot Perp end to end on a local validator (started by scripts/solana-action-local.sh):
// a pool like devnet's (a Token-2022 mint with the xStocks extensions, the five tiers, a 20 s user lead), the real
// site.mjs, and a wallet that does what a blink client does — GET the action, POST its account, sign the returned
// transaction with its own key and send it — then the chain is read back: the entry landed in the tier asked, for the
// amount asked, from that wallet's SPYx. Also: a second entry into an existing position, an amount sent in the body's
// `data`, a wallet without SPYx and one asking for more than it has (refused, pointing to the faucet), and the user
// lead: the action turns itself off and refuses, and the program itself refuses the same entry (UserWindowClosed).
// Every key is a throwaway one made here.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, VersionedTransaction, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID as T22, ExtensionType, AccountState, getMintLen, createInitializeMintInstruction, createInitializeMetadataPointerInstruction,
  createInitializePermanentDelegateInstruction, createInitializeDefaultAccountStateInstruction, createInitializeScaledUiAmountConfigInstruction,
  createInitializePausableConfigInstruction, createInitializeTransferHookInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction,
} from "@solana/spl-token";

const { BN, AnchorProvider, Program, Wallet } = anchor;
const DIR = process.env.ACT_DIR, RPC = process.env.ACT_RPC, PORT = Number(process.env.ACT_SITE_PORT ?? 21045), REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SITE = `http://127.0.0.1:${PORT}`, ONE = 100_000_000n, LEAD = 20;
const conn = new Connection(RPC, "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(), log = (...a) => console.log(`[action +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
let failures = 0; const check = (name, ok, detail = "") => { if (!ok) failures++; log(ok ? "PASS" : "FAIL", name, detail); };
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const save = (f, kp) => { fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 }); return f; };
const chainNow = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed")).data.readBigInt64LE(32));
let site = null;
const cleanup = () => { if (site) { try { process.kill(-site.pid, "SIGTERM"); } catch {} site = null; } };
process.on("exit", cleanup); process.on("SIGINT", () => { cleanup(); process.exit(130); }); process.on("SIGTERM", () => { cleanup(); process.exit(143); });

async function main() {
  // ---------------------------------------------------------------- keys, mint, pool
  const admin = load(process.env.ACT_ADMIN);
  const K = {}; for (const n of ["operator", "guardian", "treasury", "faucet", "alice", "bob"]) K[n] = Keypair.generate();
  save(path.join(DIR, "faucet.json"), K.faucet);
  const provider = new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(REPO, "idl/sharepot_perp.json"), "utf8"));
  const program = new Program(idl, provider);
  const fund = new Transaction();
  for (const k of [K.operator, K.alice, K.bob, K.faucet]) fund.add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: k.publicKey, lamports: LAMPORTS_PER_SOL }));
  await provider.sendAndConfirm(fund);
  const m = Keypair.generate(), exts = [ExtensionType.MetadataPointer, ExtensionType.PermanentDelegate, ExtensionType.DefaultAccountState, ExtensionType.ScaledUiAmountConfig, ExtensionType.PausableConfig, ExtensionType.TransferHook];
  const len = getMintLen(exts);
  await provider.sendAndConfirm(new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: m.publicKey, space: len, lamports: await conn.getMinimumBalanceForRentExemption(len), programId: T22 }),
    createInitializeMetadataPointerInstruction(m.publicKey, admin.publicKey, m.publicKey, T22), createInitializePermanentDelegateInstruction(m.publicKey, admin.publicKey, T22),
    createInitializeDefaultAccountStateInstruction(m.publicKey, AccountState.Initialized, T22), createInitializeScaledUiAmountConfigInstruction(m.publicKey, admin.publicKey, 1, T22),
    createInitializePausableConfigInstruction(m.publicKey, admin.publicKey, T22), createInitializeTransferHookInstruction(m.publicKey, admin.publicKey, PublicKey.default, T22),
    createInitializeMintInstruction(m.publicKey, 8, admin.publicKey, admin.publicKey, T22)), [m]);
  const mint = m.publicKey, ata = (owner) => getAssociatedTokenAddressSync(mint, owner, false, T22);
  await provider.sendAndConfirm(new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(K.alice.publicKey), K.alice.publicKey, mint, T22),
    createMintToInstruction(mint, ata(K.alice.publicKey), admin.publicKey, 50n * ONE, [], T22)));
  const id = new BN(1);
  const pool = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id.toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const vault = PublicKey.findProgramAddressSync([Buffer.from("vault"), pool.toBuffer()], program.programId)[0];
  await program.methods.initPool({ id, operator: K.operator.publicKey, guardian: K.guardian.publicKey, treasury: K.treasury.publicKey, feeBps: 10, fundingBps: 10, disputeWindowSecs: new BN(20), nTiers: 5, cs: [2, 1, 1, 2, 3], longs: [true, true, false, false, false], hedgeTier: 2 })
    .accountsPartial({ pool, vault, mint, admin: admin.publicKey, tokenProgram: T22, systemProgram: SystemProgram.programId }).rpc();
  const configure = (change) => program.methods.configure(change).accountsPartial({ pool, signer: admin.publicKey }).rpc();
  await configure({ userLead: { 0: new BN(LEAD) } });
  const perpsFile = path.join(DIR, "perps.json");
  fs.writeFileSync(perpsFile, JSON.stringify({ localnet: { name: "Local validator", cluster: "localnet", rpc: RPC, programId: program.programId.toBase58(), test: true,
    pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: pool.toBase58() }], demoWallets: [] } }, null, 1));
  process.env.SOLANA_PERPS_FILE = perpsFile; process.env.SOLANA_PERP_NET = "localnet"; process.env.CLUSTER_RPC = RPC;
  const C = await import("../server/solana-perp/chain.mjs");
  const P = C.POOLS[0];
  // one trading day, its bell 4 minutes from now (the operator schedules it, as the daily job does)
  const cutoff = (await chainNow()) + 240;
  await C.send([await C.ix.schedule(P, 1, K.operator.publicKey, cutoff)], [K.operator]);
  log(`pool ${pool.toBase58()} mint ${mint.toBase58()}, day 1 closes at ${new Date(cutoff * 1000).toISOString()}, user lead ${LEAD} s`);

  // ---------------------------------------------------------------- the site
  fs.mkdirSync(path.join(DIR, "static"), { recursive: true });
  const out = fs.openSync(path.join(DIR, "site.log"), "a");
  site = spawn("bash", ["-c", "exec node server/solana-perp/site.mjs"], { cwd: REPO, detached: true, stdio: ["ignore", out, out], env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(DIR, "data"),
    STATIC_DIR: path.join(DIR, "static"), SITE_ORIGIN: SITE, FAUCET_KEYPAIR: path.join(DIR, "faucet.json"), SYNC_SECS: "2", TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(DIR, "notify.json") } });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${SITE}/api/health`)).ok) break; } catch {} await sleep(1000); }

  // ---------------------------------------------------------------- a blink client
  const get = async (u) => { const r = await fetch(SITE + u); return { status: r.status, headers: r.headers, body: await r.json() }; };
  const post = async (href, body) => { const r = await fetch(href.startsWith("http") ? href : SITE + href, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  /** What a blink client does with a POST answer: decode, sign with the wallet (only it), send, confirm. */
  const signAndSend = async (b64, wallet) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
    tx.sign([wallet]);
    const raw = tx.serialize(), sig = await conn.sendRawTransaction(raw);
    // as a wallet does: poll, and send the same bytes again every few seconds until it lands (a loaded validator drops some)
    for (let i = 1; ; i++) {
      const s = (await conn.getSignatureStatuses([sig])).value[0];
      if (s?.err) throw new Error(`${sig} failed: ${JSON.stringify(s.err)}`);
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") break;
      if (i > 240) throw new Error(`${sig} not confirmed after 120 s`);
      if (i % 8 === 0) await conn.sendRawTransaction(raw, { skipPreflight: true }).catch(() => {});
      await sleep(500);
    }
    const t = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    return { sig, tx, meta: t.meta };
  };
  const tokenBal = async (k) => BigInt((await conn.getTokenAccountBalance(k, "confirmed")).value.amount);
  const position = async (owner, tier) => { const a = await program.account.position.fetchNullable(C.posPda(pool, owner, tier)); return a && C.normPos(a); };

  const aj = await get("/actions.json");
  check("actions.json: the rules, CORS for any origin", aj.status === 200 && aj.headers.get("access-control-allow-origin") === "*" && aj.body.rules?.[0]?.apiPath === "/api/actions/enter/*", JSON.stringify(aj.body));
  const g = await get("/api/actions/enter/hedge");
  check("GET: the Hedge action, open, with the close it fills at and the version/chain headers",
    g.status === 200 && g.body.label === "Hedge" && !g.body.disabled && /request it by/.test(g.body.description) && g.headers.get("x-action-version") === "2.2" && g.headers.get("x-blockchain-ids") === "solana:localnet",
    g.body.description?.slice(-160));
  const href = g.body.links.actions[2].href.replace("{amount}", "2.5");

  const vault0 = await tokenBal(vault), alice0 = await tokenBal(ata(K.alice.publicKey));
  const r1 = await post(href, { account: K.alice.publicKey.toBase58() });
  check("POST: an unsigned transaction for alice", r1.status === 200 && r1.body.type === "transaction" && typeof r1.body.transaction === "string", JSON.stringify(r1.body).slice(0, 200));
  const s1 = await signAndSend(r1.body.transaction, K.alice);
  check("the transaction's only signer and fee payer is alice", s1.tx.message.header.numRequiredSignatures === 1 && s1.tx.message.staticAccountKeys[0].equals(K.alice.publicKey));
  const ev1 = C.eventsOfLogs(s1.meta.logMessages).find((e) => e.ev === "DepositRequested");
  check("signed by alice, it lands: DepositRequested for alice, Hedge (tier 2), 2.5 SPYx, day 1", !!ev1 && ev1.a.user === K.alice.publicKey.toBase58() && ev1.a.tier === 2 && ev1.a.amount === String(25n * ONE / 10n) && ev1.a.day === "1", `${s1.sig} ${JSON.stringify(ev1?.a)}`);
  const pos1 = await position(K.alice.publicKey, 2);
  check("alice's Hedge position holds the entry for day 1", pos1?.entries.length === 1 && pos1.entries[0].day === 1 && pos1.entries[0].dep === 25n * ONE / 10n, JSON.stringify(pos1?.entries, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  check("2.5 SPYx moved from alice's account to the pool's vault", (await tokenBal(vault)) - vault0 === 25n * ONE / 10n && alice0 - (await tokenBal(ata(K.alice.publicKey))) === 25n * ONE / 10n);

  // a second entry into the same tier: the position exists, the same day's entry grows
  const r2 = await post(g.body.links.actions[0].href, { account: K.alice.publicKey.toBase58() });
  const s2 = r2.status === 200 ? await signAndSend(r2.body.transaction, K.alice) : null;
  const pos2 = await position(K.alice.publicKey, 2);
  check("a second Hedge entry (the 1 SPYx button) joins the same day's entry: 3.5 SPYx", !!s2 && pos2?.entries.length === 1 && pos2.entries[0].dep === 35n * ONE / 10n, JSON.stringify(r2.body).slice(0, 160));
  // the amount in the body's data (spec 2.x clients), another tier
  const l3 = await get("/api/actions/enter?tier=long3x");
  const r3 = await post(l3.body.links.actions[2].href.replace(/amount=\{amount\}/, ""), { account: K.alice.publicKey.toBase58(), data: { amount: "0.5" } });
  const s3 = r3.status === 200 ? await signAndSend(r3.body.transaction, K.alice) : null;
  const pos3 = await position(K.alice.publicKey, 0);
  check("Long 3x with the amount in the body's data: 0.5 SPYx into tier 0", !!s3 && pos3?.entries[0]?.dep === ONE / 2n, JSON.stringify(r3.body).slice(0, 160));

  // refusals a visitor meets
  const r4 = await post(href, { account: K.bob.publicKey.toBase58() });
  check("a wallet without SPYx: refused, pointing to the faucet", r4.status === 422 && /holds no SPYx on Local validator\. Get free test SPYx and SOL at http:\/\/127\.0\.0\.1:\d+\/faucet/.test(r4.body.message), JSON.stringify(r4.body));
  const r5 = await post(g.body.links.actions[2].href.replace("{amount}", "100"), { account: K.alice.publicKey.toBase58() });
  check("more than the wallet holds: refused with what it holds", r5.status === 422 && /holds 46 SPYx: enter at most that/.test(r5.body.message), JSON.stringify(r5.body));
  const r6 = await post(g.body.links.actions[2].href.replace("{amount}", "0.001"), { account: K.alice.publicKey.toBase58() });
  check("below the minimum: refused", r6.status === 400 && /minimum is 0\.01 SPYx/.test(r6.body.message), JSON.stringify(r6.body));

  // the site's own index shows the blink's entries like any other (the "me" page reads it)
  let act = null;
  for (let i = 0; i < 30; i++) { act = await get(`/api/activity/${K.alice.publicKey.toBase58()}`); if (act.body.rows?.filter((r) => r.ev === "DepositRequested").length >= 3) break; await sleep(1000); }
  check("the site's activity for alice lists the three entries", act.body.rows?.filter((r) => r.ev === "DepositRequested").length === 3, JSON.stringify(act.body.pools));

  // the user lead: the last minutes before the bell are the vaults' only
  await configure({ userLead: { 0: new BN(3600) } });
  await sleep(21_000);   // the GET reads the chain at most every 20 s
  const g2 = await get("/api/actions/enter/hedge");
  check("GET inside the user lead: the action is off, with the reason and when it reopens", g2.body.disabled === true && /stopped at .* minutes before the bell\. They reopen at the bell/.test(g2.body.error?.message ?? ""), JSON.stringify(g2.body.error));
  const r7 = await post(href, { account: K.alice.publicKey.toBase58() });
  check("POST inside the user lead: refused (409) before any transaction", r7.status === 409 && /stopped at/.test(r7.body.message), JSON.stringify(r7.body));
  // and the program agrees: the same entry built directly fails with UserWindowClosed
  const st = await C.readPool(P), u = await C.userIxs(P, K.alice.publicKey, st);
  const tx = new Transaction().add(await u.deposit(1, 2, ONE)); tx.feePayer = K.alice.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  const sim = await conn.simulateTransaction(tx);
  check("the program refuses the same entry now (UserWindowClosed): the action's refusal saves a failed transaction", (sim.value.logs ?? []).some((l) => /UserWindowClosed/.test(l)), JSON.stringify(sim.value.err));

  cleanup();
  log(failures ? `${failures} FAILED` : "all passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); cleanup(); process.exit(1); });
