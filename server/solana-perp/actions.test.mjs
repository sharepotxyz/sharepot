// node --test server/solana-perp/actions.test.mjs — the Solana Action (blink) of the perp pool (actions.mjs): the
// entry transaction it builds, decoded (program, accounts and their order, the only signer and fee payer = the
// caller's wallet, tier and amount), every refusal a visitor can meet, the amounts it takes, and the GET / POST /
// actions.json shapes of the Actions spec. No network: the chain reads are this file's own (scripts/solana-action-local.sh
// signs and lands the same transaction on a local validator).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID as T22, getAssociatedTokenAddressSync } from "@solana/spl-token";

const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-actions-test-"));
const mint = Keypair.generate().publicKey, idLe = Buffer.alloc(8); idLe.writeBigUInt64LE(1n);
const poolAddr = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), idLe], new PublicKey(PROGRAM))[0];
fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { name: "Local validator", cluster: "localnet", rpc: "http://127.0.0.1:9", programId: PROGRAM, test: true,
  pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: poolAddr.toBase58() }] } }));
Object.assign(process.env, { SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", CLUSTER_RPC: "http://127.0.0.1:9" });
const A = await import("./actions.mjs");
const C = await import("./chain.mjs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ONE = 100_000_000n, POOL = C.POOLS[0];
const NOW = 1_800_000_000, CUTOFF = NOW + 3600, DAY = 7;
const user = Keypair.generate();
const ata = (owner) => getAssociatedTokenAddressSync(mint, owner, false, T22);
/** A token account's data: mint, owner, amount (the base layout; Token-2022 extensions follow it). */
const tokenAccount = (owner, amount, m = mint) => { const d = Buffer.alloc(170); m.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); return { owner: T22, data: d, lamports: 1, executable: false }; };
/** Chain reads for one scenario; `over` replaces any of them. */
function reads(over = {}) {
  const st = { paused: false, userLeadSecs: 1200, feeBps: 10, ...(over.st ?? {}) };
  const accounts = new Map([[ata(user.publicKey).toBase58(), tokenAccount(user.publicKey, 5n * ONE)], ...(over.accounts ?? [])]);
  const seen = { simulated: 0 };
  const r = {
    readPool: async () => st, chainNow: async () => over.now ?? NOW,
    currentDay: async () => ("cur" in over ? over.cur : { day: DAY, cutoff: CUTOFF, prevCutoff: NOW - 80_000 }),
    tokenProgramOf: async () => T22,
    account: async (k) => accounts.get(k.toBase58()) ?? null,
    balance: async () => over.lamports ?? 1_000_000_000,
    positionRent: async () => 3_000_000,
    bookingDays: async () => over.booking ?? [],
    blockhash: async () => "9sHcv6xwn9YkB8nxTUGKDwPwNnmqVp5oAXxU8Fdkm4J6",
    simulate: async (tx) => { seen.simulated++; seen.tx = tx; return over.sim ?? { value: { err: null, logs: [] } }; },
  };
  return Object.assign(r, { seen });
}
const build = (o = {}) => A.buildEntry({ pool: POOL, account: user.publicKey.toBase58(), tier: "hedge", raw: 2n * ONE + ONE / 2n, network: "Solana devnet", faucetUrl: "https://solana.sharepot.xyz/faucet", ...o });
const refusal = async (p, status, re) => { await assert.rejects(p, (e) => { assert.ok(e instanceof A.Refusal, `not a refusal: ${e?.stack ?? e}`); assert.equal(e.status, status, e.message); assert.match(e.message, re); return true; }); };

test("the entry transaction: one request_deposit by the perp program, the caller's wallet its only signer and fee payer, the tier and amount asked", async () => {
  const r = reads(), b = await build({ reads: r });
  const tx = VersionedTransaction.deserialize(Buffer.from(b.base64, "base64"));
  assert.equal(tx.version, 0, "a versioned (v0) transaction");
  assert.equal(tx.signatures.length, 1); assert.ok(tx.signatures[0].every((x) => x === 0), "unsigned: the server signs nothing");
  const m = tx.message, keys = m.staticAccountKeys;
  assert.equal(m.header.numRequiredSignatures, 1, "one signer");
  assert.equal(keys[0].toBase58(), user.publicKey.toBase58(), "the fee payer and only signer is the caller's account");
  assert.equal(m.addressTableLookups.length, 0);
  assert.equal(m.compiledInstructions.length, 1, "nothing but the entry (no compute-budget or transfer instructions)");
  const ix = m.compiledInstructions[0];
  assert.equal(keys[ix.programIdIndex].toBase58(), PROGRAM);
  const P = poolAddr, expected = [
    ["pool", P, true], ["day", C.dayPda(P, DAY), true], ["position", C.posPda(P, user.publicKey, 2), true], ["vault", C.vaultPda(P), true], ["mint", mint, false],
    ["user_token", ata(user.publicKey), true], ["user", user.publicKey, true], ["token_program", T22, false], ["system_program", SystemProgram.programId, false]];
  assert.equal(ix.accountKeyIndexes.length, expected.length);
  expected.forEach(([name, key, writable], i) => {
    const k = ix.accountKeyIndexes[i];
    assert.equal(keys[k].toBase58(), key.toBase58(), name);
    assert.equal(m.isAccountWritable(k), writable, `${name} writable`);
    assert.equal(m.isAccountSigner(k), name === "user", `${name} signer`);
  });
  const d = C.coder.instruction.decode(Buffer.from(ix.data));
  assert.equal(d.name, "requestDeposit"); assert.equal(d.data.tier, 2); assert.equal(d.data.amount.toString(), (2n * ONE + ONE / 2n).toString());
  assert.equal(m.recentBlockhash, "9sHcv6xwn9YkB8nxTUGKDwPwNnmqVp5oAXxU8Fdkm4J6");
  assert.equal(r.seen.simulated, 1, "simulated before it is handed out");
  assert.equal(b.day, DAY); assert.equal(b.cutoff, CUTOFF); assert.equal(b.deadline, CUTOFF - 1200);
  assert.match(b.message, /Hedge: 2\.5 SPYx into SharePot Perp's SPY pool at the close of/);
});

test("every tier name is the program's tier (long 3x = 0 … short 2x = 4), in the instruction and the position account", async () => {
  for (const [name, tier] of Object.entries({ long3x: 0, long2x: 1, hedge: 2, short1x: 3, short2x: 4 })) {
    const b = await build({ tier: name, reads: reads() }), m = b.tx.message, ix = m.compiledInstructions[0];
    assert.equal(C.coder.instruction.decode(Buffer.from(ix.data)).data.tier, tier, name);
    assert.equal(m.staticAccountKeys[ix.accountKeyIndexes[2]].toBase58(), C.posPda(poolAddr, user.publicKey, tier).toBase58(), name);
  }
});

test("a wallet with a position: the settled days that filled its earlier entries are passed (read-only) so they get booked", async () => {
  const pos = C.posPda(poolAddr, user.publicKey, 2), d5 = C.dayPda(poolAddr, 5);
  const b = await build({ reads: reads({ accounts: [[pos.toBase58(), { owner: new PublicKey(PROGRAM), data: Buffer.alloc(8), lamports: 1 }]], booking: [{ pubkey: d5, isSigner: false, isWritable: false }] }) });
  const m = b.tx.message, ix = m.compiledInstructions[0];
  assert.equal(ix.accountKeyIndexes.length, 10);
  assert.equal(m.staticAccountKeys[ix.accountKeyIndexes[9]].toBase58(), d5.toBase58());
  assert.equal(m.isAccountWritable(ix.accountKeyIndexes[9]), false);
  // and a wallet without one does not need the read (nothing to book)
  assert.equal((await build({ reads: reads({ booking: [{ pubkey: d5, isSigner: false, isWritable: false }] }) })).tx.message.compiledInstructions[0].accountKeyIndexes.length, 9);
});

test("refused: the user lead before the bell (UserWindowClosed), a paused pool, no day open", async () => {
  // 10 minutes before the bell with a 20-minute lead: the program would revert
  await refusal(build({ reads: reads({ now: CUTOFF - 600 }) }), 409, /stopped at \d\d:\d\d New York, 20 minutes before the bell.*reopen at the bell/);
  await refusal(build({ reads: reads({ now: CUTOFF - 1200 }) }), 409, /stopped/);   // the deadline itself is closed, as in the program (now < cutoff − lead)
  assert.ok(await build({ reads: reads({ now: CUTOFF - 1201 }) }), "a second before the deadline is fine");
  await refusal(build({ reads: reads({ st: { paused: true } }) }), 409, /paused/);
  await refusal(build({ reads: reads({ cur: null }) }), 409, /No trading day is open/);
});

test("refused: a wallet without SPYx or with too little (pointing to the faucet), without SOL for the fee and the position's rent", async () => {
  const empty = Keypair.generate();
  await refusal(build({ account: empty.publicKey.toBase58(), reads: reads() }), 422, /holds no SPYx on Solana devnet\. Get free test SPYx and SOL at https:\/\/solana\.sharepot\.xyz\/faucet/);
  // a token account of another mint at the address, or one that belongs to someone else, is not this wallet's SPYx
  await refusal(build({ reads: reads({ accounts: [[ata(user.publicKey).toBase58(), tokenAccount(user.publicKey, 9n * ONE, Keypair.generate().publicKey)]] }) }), 422, /holds no SPYx/);
  await refusal(build({ reads: reads({ accounts: [[ata(user.publicKey).toBase58(), tokenAccount(empty.publicKey, 9n * ONE)]] }) }), 422, /holds no SPYx/);
  await refusal(build({ raw: 6n * ONE, reads: reads() }), 422, /holds 5 SPYx: enter at most that/);
  assert.ok(await build({ raw: 5n * ONE, reads: reads() }), "all of it is fine");
  await refusal(build({ reads: reads({ lamports: 3_000_000 }) }), 422, /needs about 0\.0031 SOL for the fee and its position account's rent and holds 0\.0030/);   // rounded up
  await refusal(build({ reads: reads({ lamports: 0 }), faucetUrl: null }), 422, /needs about .* SOL/);
});

test("refused: an address that cannot sign, a malformed one, an unknown tier, an amount below the minimum", async () => {
  await refusal(build({ account: poolAddr.toBase58(), reads: reads() }), 400, /program account, not a wallet/);
  await refusal(build({ account: "0xabc", reads: reads() }), 400, /Solana wallet address/);
  await refusal(build({ tier: "long9x", reads: reads() }), 400, /tier must be one of hedge, long2x, long3x, short1x, short2x/);
  await refusal(build({ raw: ONE / 1000n, reads: reads() }), 400, /minimum is 0\.01 SPYx/);
});

test("refused when the simulation fails: the program's error in words", async () => {
  const sim = (code, err = { InstructionError: [0, { Custom: 6029 }] }) => ({ value: { err, logs: [`Program ${PROGRAM} invoke [1]`, `Program log: AnchorError occurred. Error Code: ${code}. Error Number: 6029. Error Message: x.`] } });
  await refusal(build({ reads: reads({ sim: sim("UserWindowClosed") }) }), 422, /Requests for this close have stopped/);
  await refusal(build({ reads: reads({ sim: sim("TooManyPending") }) }), 422, /8 entries waiting/);
  await refusal(build({ reads: reads({ sim: { value: { err: "AccountNotFound", logs: [] } } }) }), 422, /needs a little devnet SOL for the fee; the faucet sends some/);
  await refusal(build({ reads: reads({ sim: sim("SomethingElse") }) }), 422, /would fail: x\./);
});

test("amounts: SPYx with up to 8 decimals, at least 0.01; words for everything else", () => {
  assert.equal(A.parseAmount("1").raw, ONE); assert.equal(A.parseAmount(" 0.5 ").raw, ONE / 2n); assert.equal(A.parseAmount("0.01").raw, ONE / 100n);
  assert.equal(A.parseAmount("2.12345678").raw, 212_345_678n); assert.equal(A.parseAmount(".5").raw, ONE / 2n); assert.equal(A.parseAmount("5.").raw, 5n * ONE);
  assert.match(A.parseAmount("0.001").error, /minimum is 0\.01 SPYx/);
  assert.match(A.parseAmount("0").error, /minimum/);
  assert.match(A.parseAmount("1.123456789").error, /8 decimals/);
  assert.match(A.parseAmount("-1").error, /negative/);
  assert.match(A.parseAmount("1e3").error, /not an amount/); assert.match(A.parseAmount("1,5").error, /not an amount/);
  assert.match(A.parseAmount("").error, /Enter an amount/); assert.match(A.parseAmount(undefined).error, /Enter an amount/);
  assert.match(A.parseAmount("9999999999999").error, /too large/);
  assert.equal(A.tokStr(250_000_000n), "2.5"); assert.equal(A.tokStr(5n * ONE), "5");
});

test("GET: the Actions spec's shape — absolute icon, plain words, preset amounts and an amount field; the deadline; closed = disabled with the reason", () => {
  const origin = "https://solana.sharepot.xyz", st = { feeBps: 10, userLeadSecs: 1200, paused: false };
  const cutoff = Date.parse("2026-12-07T21:00:00Z") / 1000;   // Mon 7 Dec, the bell at 16:00 New York
  const g = A.getAction({ tier: "hedge", origin, pool: POOL, state: { st, now: cutoff - 7200, cur: { day: 9, cutoff } } });
  assert.equal(g.type, "action"); assert.equal(g.icon, `${origin}/blink-spy.png`); assert.equal(g.label, "Hedge");
  assert.match(g.title, /^Hedge your SPY · SharePot Perp$/);
  assert.match(g.description, /lock its dollar value/); assert.match(g.description, /no liquidation/); assert.match(g.description, /0\.1 % fee on entry/);
  assert.match(g.description, /fills at the close of Mon, Dec 7 \(the bell at 16:00 New York\); request it by 15:40 New York/);
  assert.match(g.description, /free SPYx and SOL at https:\/\/solana\.sharepot\.xyz\/faucet/);
  assert.ok(!g.disabled && !g.error);
  const [a1, a5, custom] = g.links.actions;
  assert.deepEqual([a1.href, a5.href, custom.href], [`${origin}/api/actions/enter/hedge?amount=1`, `${origin}/api/actions/enter/hedge?amount=5`, `${origin}/api/actions/enter/hedge?amount={amount}`]);
  assert.ok(g.links.actions.every((x) => x.type === "transaction" && x.label));
  assert.deepEqual(custom.parameters, [{ type: "number", name: "amount", label: "SPYx amount (min 0.01)", required: true, min: 0.01 }]);
  // in the user lead: shown, but off, with the reason and when it reopens
  const closed = A.getAction({ tier: "long3x", origin, pool: POOL, state: { st, now: cutoff - 300, cur: { day: 9, cutoff } } });
  assert.equal(closed.disabled, true); assert.match(closed.error.message, /stopped at 15:40 New York, 20 minutes before the bell\. They reopen at the bell, 16:00 New York/);
  assert.equal(closed.title, "Go 3x long SPY · SharePot Perp");
  // the chain could not be read: the action without the times, not an error
  const blind = A.getAction({ tier: "short1x", origin, pool: POOL, state: null });
  assert.ok(!blind.disabled); assert.doesNotMatch(blind.description, /request it by/);
  assert.equal(A.getAction({ tier: "hedge", origin, pool: POOL, blocked: true }).disabled, true);
  assert.doesNotMatch(A.getAction({ tier: "hedge", origin, pool: POOL, faucet: false }).description, /faucet/);
});

test("POST answer: the transaction, a message, and the 'completed' card once it lands; headers and actions.json", async () => {
  const b = await build({ reads: reads() });
  const r = A.postResponse({ built: b, tier: "hedge", raw: 2n * ONE + ONE / 2n, pool: POOL, origin: "https://solana.sharepot.xyz", account: user.publicKey.toBase58() });
  assert.equal(r.type, "transaction"); assert.equal(r.transaction, b.base64); assert.match(r.message, /take it back on the site until/);
  assert.equal(r.links.next.type, "inline"); assert.equal(r.links.next.action.type, "completed");
  assert.match(r.links.next.action.description, new RegExp(`/me\\?address=${user.publicKey.toBase58()}$`));
  const h = A.actionHeaders("devnet");
  assert.equal(h["access-control-allow-origin"], "*"); assert.equal(h["x-blockchain-ids"], "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"); assert.equal(h["x-action-version"], "2.2");
  assert.match(h["access-control-allow-methods"], /OPTIONS/); assert.match(h["access-control-expose-headers"], /X-Action-Version, X-Blockchain-Ids/);
  assert.equal(A.actionHeaders("mainnet")["x-blockchain-ids"], "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  assert.deepEqual(A.actionsJson().rules[0], { pathPattern: "/enter/*", apiPath: "/api/actions/enter/*" });
});

test("a demo replay pool's action: idle, it fills at the next close about 5 minutes after the day's first request; once asked, at its time", () => {
  const origin = "https://solana.sharepot.xyz", st = { feeBps: 10, userLeadSecs: 0, paused: false }, now = Date.parse("2026-12-07T15:00:00Z") / 1000;
  const replay = { name: "SPY replay (demo)", daySecs: 300, idleSecs: 86_400, from: "2026-09-11", to: "2026-12-04" };
  const pool = { ...POOL, symbol: "REPLAY", replay: { daySecs: 300, idleSecs: 86_400 } };
  const idle = A.getAction({ tier: "hedge", origin, pool, replay, state: { st, now, cur: { day: 3, cutoff: now + 80_000 } } });
  assert.equal(idle.title, "Hedge your SPY, see the close in 5 minutes · SharePot Perp demo");
  assert.match(idle.description, /^Demo pool "SPY replay \(demo\)": a day closes about 5 minutes after its first entry or exit and moves by one of SPY's real daily moves \(Sep 11, 2026 – Dec 4, 2026\)/);
  assert.match(idle.description, /It fills at the next demo close, about 5 minutes after this day's first request \(yours, if you are first\)\./);
  assert.ok(idle.links.actions.every((x) => x.href.includes("?s=REPLAY")) && !idle.disabled);
  const asked = A.getAction({ tier: "hedge", origin, pool, replay, state: { st, now, cur: { day: 3, cutoff: now + 200 } } });
  assert.match(asked.description, /It fills at 10:03 New York\./);
});
