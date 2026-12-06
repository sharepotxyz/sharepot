// A Solana Action (a "blink") for the SharePot Perp pool: "Hedge your SPY" — or go 2x / 3x long or short — from a post,
// a link or a QR code, signed in the visitor's own wallet. Spec: https://solana.com/docs/advanced/actions (v2.2, the
// version every blink client supports: the features used here — linked actions with an amount parameter and an inline
// "completed" next action — are all in it). Served by site.mjs:
//   GET  /actions.json                          the mapping rules: a page link https://<site>/enter/<tier> unfurls
//                                               as the action https://<site>/api/actions/enter/<tier>
//   GET  /api/actions/enter?tier=<tier>         (or /api/actions/enter/<tier>) the action: title, plain words, icon,
//                                               preset amounts and an amount field, in SPYx
//   POST /api/actions/enter?tier=<tier>&amount=<SPYx>   body { account } → { type: "transaction", transaction } — an
//                                               unsigned v0 transaction whose only signer and fee payer is `account`:
//                                               request_deposit of `amount` from the account's own SPYx account into
//                                               <tier> at the next close (the program creates the position account on
//                                               the first entry; the user's SPYx account must exist: it holds the SPYx)
//   tier: hedge | long2x | long3x | short1x | short2x (the program's tiers 2, 1, 0, 3, 4); `s=<SYMBOL>` picks a pool.
// Refused, with words a person can act on: a request inside the user lead before the bell (the program would revert
// with UserWindowClosed), a paused pool or no day open, an amount below 0.01 SPYx or with more than 8 decimals, a
// wallet without that much SPYx or without the SOL for the fee and the position's rent (both: the faucet page), an
// address that cannot sign (off the curve), a blocked country (the site's rule: none today), and anything the
// transaction's simulation says would fail. No key is used here: the server only builds and simulates.
import { PublicKey, TransactionMessage, VersionedTransaction, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { BN, bookingDays, chainNow, conn, coder, currentDay, dayPda, posPda, program, readPool, tokenProgramOf, vaultPda } from "./chain.mjs";

/** The tiers by their action name: the program's tier index and plain words. */
export const ACTION_TIERS = {
  hedge: { tier: 2, label: "Hedge", title: "Hedge your SPY", what: "Keep your SPYx and lock its dollar value: if SPY falls you receive SPYx, if it rises you give some up, so what you hold stays worth about the same in dollars." },
  long2x: { tier: 1, label: "Long 2x", title: "Go 2x long SPY", what: "Your SPYx moves about twice as much as SPY each day: it gains SPYx when SPY rises and gives SPYx up when it falls." },
  long3x: { tier: 0, label: "Long 3x", title: "Go 3x long SPY", what: "Your SPYx moves about three times as much as SPY each day: it gains SPYx when SPY rises and gives SPYx up when it falls." },
  short1x: { tier: 3, label: "Short 1x", title: "Short SPY with your SPYx", what: "Your SPYx's dollar value moves opposite to SPY (−1x): it gains when SPY falls and loses when it rises." },
  short2x: { tier: 4, label: "Short 2x", title: "Short SPY 2x with your SPYx", what: "Your SPYx's dollar value moves twice opposite to SPY (−2x): it gains when SPY falls and loses when it rises." },
};
export const ACTION_VERSION = "2.2";
/** CAIP-2 ids (the genesis hashes) the X-Blockchain-Ids header names. */
export const BLOCKCHAIN_IDS = { mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", testnet: "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z" };
export const blockchainId = (cluster) => BLOCKCHAIN_IDS[cluster] ?? `solana:${cluster}`;
/** The headers of every actions answer (actions.json and /api/actions/*): CORS for any origin — only on these routes —
 *  and the two the blink clients read to decide whether they can show it. */
export const actionHeaders = (cluster) => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": ACTION_VERSION,
  "x-blockchain-ids": blockchainId(cluster),
});
/** actions.json: https://<site>/enter/<tier> (a page link, e.g. in a post) is the action /api/actions/enter/<tier>;
 *  the API paths are actions themselves. */
export const actionsJson = () => ({ rules: [{ pathPattern: "/enter/*", apiPath: "/api/actions/enter/*" }, { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] });

export const DEC = 8, ONE = 10n ** 8n, MIN_AMOUNT = ONE / 100n;   // the site's minimum: 0.01 SPYx (web/src/sperp-core.ts)
export const tokStr = (raw) => { const w = raw / ONE, f = (raw % ONE).toString().padStart(DEC, "0").replace(/0+$/, ""); return f ? `${w}.${f}` : `${w}`; };
/** An amount of SPYx as typed: { raw } or { error } (in words). */
export function parseAmount(s) {
  const t = String(s ?? "").trim();
  if (!t) return { error: "Enter an amount of SPYx, e.g. 1 or 0.5." };
  if (!/^\d*(\.\d*)?$/.test(t) || t === ".") return { error: /^[-−]/.test(t) ? "The amount cannot be negative." : `"${t.slice(0, 20)}" is not an amount of SPYx; enter a number such as 1 or 0.5.` };
  const [i, f = ""] = t.split(".");
  if (f.length > DEC) return { error: "SPYx has 8 decimals: enter at most 8 digits after the point." };
  if (i.length > 12) return { error: "That amount is too large." };
  const raw = BigInt(i || "0") * ONE + BigInt(f.padEnd(DEC, "0") || "0");
  if (raw < MIN_AMOUNT) return { error: `The minimum is ${tokStr(MIN_AMOUNT)} SPYx.` };
  return { raw };
}

/** A refusal: the HTTP status and the message the blink shows (ActionError). */
export class Refusal extends Error { constructor(status, message) { super(message); this.status = status; } }
const refuse = (status, message) => { throw new Refusal(status, message); };

const NY = (ts, o) => new Date(ts * 1000).toLocaleString("en-US", { timeZone: "America/New_York", ...o });
export const nyDay = (ts) => NY(ts, { weekday: "short", day: "numeric", month: "short" });
export const nyTime = (ts) => NY(ts, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** "5 minutes" / "30 seconds": how long after its first request a demo day closes. */
const dayLen = (replay) => (replay.daySecs % 60 ? `${replay.daySecs} seconds` : replay.daySecs === 60 ? "1 minute" : `${replay.daySecs / 60} minutes`);
/** A demo day nobody has asked anything of yet: its cutoff is still the idle one, far out (replay.mjs onDemandPlan). */
const idle = (replay, cutoff, now) => !!replay && cutoff - now > replay.daySecs + 60;
/** "Mon, Dec 7 (the bell at 16:00 New York)" for a day's cutoff; on a demo pool the time, or, while the day is idle,
 *  when it will be (the job moves the close to about `daySecs` after the first request). */
const closeWords = (cutoff, replay = null, now = Math.floor(Date.now() / 1000)) => (!replay ? `${nyDay(cutoff)} (the bell at ${nyTime(cutoff)} New York)`
  : idle(replay, cutoff, now) ? `the next demo close, about ${dayLen(replay)} after this day's first request (yours, if you are first)` : `${nyTime(cutoff)} New York`);
const fmtYmd = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** What a demo replay pool is, in one sentence (`replay`: the site's replayPools entry). */
const replayWords = (replay) => `Demo pool "${replay.name}": a day closes about ${dayLen(replay)} after its first entry or exit and moves by one of SPY's real daily moves${replay.from ? ` (${fmtYmd(replay.from)} – ${fmtYmd(replay.to)})` : ""}, replayed in order from a recorded file, so you see the close about ${dayLen(replay)} after entering and can exit and withdraw within about ten minutes. Same program and SPYx as the SPY pool, its own accounts; nothing here counts in the SPY pool.`;

/**
 * The GET answer for `tier` (ActionGetResponse). `origin`: the site's public origin (absolute links, the icon).
 * `state` (optional, null when the chain could not be read): { st (readPool), now (chain clock), cur (current day or
 * null) } — gives the close it fills at and its deadline, and turns the buttons off while requests are closed.
 * `blocked`: the visitor's country is one the site blocks. `faucet`: a test network with the site's faucet (named
 * `network`).
 */
export function getAction({ tier, origin, pool, state = null, blocked = false, faucet = true, network = "Solana devnet", replay = null }) {
  const t = ACTION_TIERS[tier], tok = pool.tokenSymbol;
  const base = `${origin}/api/actions/enter/${tier}${replay || pool.symbol !== "SPY" ? `?s=${pool.symbol}` : ""}`, q = base.includes("?") ? "&" : "?";
  const fee = state?.st ? `${(state.st.feeBps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })} %` : "0.1 %";
  const lead = state?.st?.userLeadSecs ?? 0;
  let when = "", closed = null;
  if (state?.st) {
    const { st, now, cur } = state;
    if (st.paused) closed = "The pool is paused: no new entries for now.";
    else if (!cur) closed = "No trading day is open for entries right now; try again later.";
    else if (now >= cur.cutoff - lead) closed = `Entries for the ${nyDay(cur.cutoff)} close stopped at ${nyTime(cur.cutoff - lead)} New York, ${Math.round(lead / 60)} minutes before the bell. They reopen at the bell, ${nyTime(cur.cutoff)} New York.`;
    else when = ` It fills at ${replay ? "" : "the close of "}${closeWords(cur.cutoff, replay, now)}${lead ? `; request it by ${nyTime(cur.cutoff - lead)} New York` : ""}.`;
  }
  if (blocked) closed = "SharePot Perp is not available in your country.";
  const description = `${replay ? replayWords(replay) + " " : ""}${t.what} Only the part someone takes the other side of moves (the site shows how much before you enter); the rest just holds ${tok}. ` +
    (replay ? `Settled at each day's close, paid in ${tok} itself: no margin, no liquidation, exit any day. ${fee} fee on entry.${when}` : `Settled once a day at SPY's official close, paid in ${tok} itself: no margin, no liquidation, exit any day. ${fee} fee on entry.${when}`) +
    (faucet ? ` ${network}: test tokens with no value — free ${tok} and SOL at ${origin}/faucet.` : "");
  const amountField = { type: "number", name: "amount", label: `${tok} amount (min ${tokStr(MIN_AMOUNT)})`, required: true, min: Number(tokStr(MIN_AMOUNT)) };
  return {
    type: "action", icon: `${origin}/blink-spy.png`, title: replay ? `${t.title}, see the close in ${dayLen(replay)} · SharePot Perp demo` : `${t.title} · SharePot Perp`, description, label: t.label,
    ...(closed ? { disabled: true, error: { message: closed } } : {}),
    links: { actions: [
      { type: "transaction", label: `${t.label} 1 ${tok}`, href: `${base}${q}amount=1` },
      { type: "transaction", label: `${t.label} 5 ${tok}`, href: `${base}${q}amount=5` },
      { type: "transaction", label: t.label, href: `${base}${q}amount={amount}`, parameters: [amountField] },
    ] },
  };
}

// ---------------------------------------------------------------- the transaction
const POSITION_LEN = coder.accounts.size("position");
const SIG_FEE = 5_000;
let positionRent = null;
/** The chain reads the POST needs; tests pass their own. */
export const chainReads = {
  readPool, chainNow, currentDay, tokenProgramOf, bookingDays,
  account: (k) => conn.getAccountInfo(k, "confirmed"),
  balance: (k) => conn.getBalance(k, "confirmed"),
  positionRent: async () => (positionRent ??= await conn.getMinimumBalanceForRentExemption(POSITION_LEN)),
  blockhash: async () => (await conn.getLatestBlockhash("confirmed")).blockhash,
  simulate: (tx) => conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }),
};

/** The program error a failed simulation names (its logs' "Error Code: X"), in words for the ones a visitor can hit. */
export function simulationProblem(sim, ctx = {}) {
  const logs = sim?.logs ?? [], code = logs.map((l) => l.match(/Error Code: (\w+)/)?.[1]).find(Boolean);
  const known = {
    UserWindowClosed: "Requests for this close have stopped (the last minutes before the bell); try again after the bell.",
    IsPaused: "The pool is paused: no new entries for now.",
    NoOpenDay: "No trading day is open for entries right now; try again later.",
    WrongDay: "The trading day just changed; open the action again.",
    TooManyPending: "This wallet already has 8 entries waiting in this tier; let them fill at the close first.",
    BucketMismatch: "This wallet's requests for today are in the other fee class; use the site.",
    PoolFull: "The pool is full.",
  };
  if (code && known[code]) return known[code];
  const err = JSON.stringify(sim?.err ?? "");
  if (/AccountNotFound|InsufficientFundsForFee|insufficient lamports|InsufficientFundsForRent/i.test(err + logs.join("\n"))) return `This wallet needs a little devnet SOL for the fee${ctx.faucetUrl ? `; the faucet sends some: ${ctx.faucetUrl}` : ""}.`;
  const msg = logs.map((l) => l.match(/Error Message: (.*)$/)?.[1]).find(Boolean);
  return `The transaction would fail: ${String(msg ?? code ?? err).slice(0, 160)}.`;
}

/**
 * The unsigned entry transaction for `account` (a base58 string): request_deposit of `raw` SPYx into `tier` (name) of
 * `pool` at the current day. Checks everything a visitor can get wrong first (Refusal with words). Returns
 * { tx (VersionedTransaction), base64, day, cutoff, deadline, message }. `network`: its name in words; `faucetUrl`:
 * where to send a wallet with no tokens or SOL. `reads`: chainReads (tests: their own).
 */
export async function buildEntry({ pool, account, tier, raw, network = "this network", faucetUrl = null, replay = null, reads = chainReads }) {
  const t = ACTION_TIERS[tier]; if (!t) refuse(400, `tier must be one of ${Object.keys(ACTION_TIERS).join(", ")}`);
  let user; try { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(account))) throw 0; user = new PublicKey(account); } catch { refuse(400, "account must be a Solana wallet address (base58)"); }
  if (!PublicKey.isOnCurve(user.toBytes())) refuse(400, "That address is a program account, not a wallet that can sign.");
  if (typeof raw !== "bigint" || raw < MIN_AMOUNT) refuse(400, `The minimum is ${tokStr(MIN_AMOUNT)} ${pool.tokenSymbol}.`);
  const tok = pool.tokenSymbol, faucet = faucetUrl ? ` Get free test ${tok} and SOL at ${faucetUrl}.` : "";
  const st = await reads.readPool(pool), now = await reads.chainNow();
  if (st.paused) refuse(409, "The pool is paused: no new entries for now.");
  const cur = await reads.currentDay(pool, st, now);
  if (!cur) refuse(409, "No trading day is open for entries right now; try again later.");
  const lead = st.userLeadSecs ?? 0, deadline = cur.cutoff - lead;
  if (now >= deadline) refuse(409, `Entries for the ${nyDay(cur.cutoff)} close stopped at ${nyTime(deadline)} New York, ${Math.round(lead / 60)} minutes before the bell, while the vaults set their side. They reopen at the bell (${nyTime(cur.cutoff)} New York); try again then.`);
  // the account's own SPYx account (the associated one, as the site uses): it must exist and hold the amount
  const mint = new PublicKey(pool.mint), tokenProgram = await reads.tokenProgramOf(pool.mint);
  const ata = getAssociatedTokenAddressSync(mint, user, false, tokenProgram);
  const [ai, lamports] = await Promise.all([reads.account(ata), reads.balance(user)]);
  const held = ai && ai.owner.equals(tokenProgram) && ai.data.length >= 72 && new PublicKey(ai.data.subarray(0, 32)).equals(mint) && new PublicKey(ai.data.subarray(32, 64)).equals(user) ? ai.data.readBigUInt64LE(64) : 0n;
  if (held === 0n) refuse(422, `This wallet holds no ${tok} on ${network}.${faucet}`);
  if (held < raw) refuse(422, `This wallet holds ${tokStr(held)} ${tok}: enter at most that.${faucet ? ` (More at ${faucetUrl}.)` : ""}`);
  const position = posPda(pool.address, user, t.tier);
  const hasPos = !!(await reads.account(position));
  const needSol = SIG_FEE + (hasPos ? 0 : await reads.positionRent());
  if (lamports < needSol) refuse(422, `This wallet needs about ${(Math.ceil(needSol / 1e5) / 1e4).toFixed(4)} SOL for the fee${hasPos ? "" : " and its position account's rent"} and holds ${(lamports / 1e9).toFixed(4)}.${faucet}`);
  const P = new PublicKey(pool.address);
  const remaining = hasPos ? await reads.bookingDays(pool, user, t.tier) : [];
  const ix = await program.methods.requestDeposit(t.tier, new BN(raw.toString()))
    .accountsStrict({ pool: P, day: dayPda(P, cur.day), position, vault: vaultPda(P), mint, userToken: ata, user, tokenProgram, systemProgram: SystemProgram.programId })
    .remainingAccounts(remaining).instruction();
  const message = new TransactionMessage({ payerKey: user, recentBlockhash: await reads.blockhash(), instructions: [ix] }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  const sim = await reads.simulate(tx);
  if (sim?.value?.err) refuse(422, simulationProblem(sim.value, { faucetUrl }));
  const text = `${t.label}: ${tokStr(raw)} ${tok} into SharePot Perp's ${replay ? `demo pool "${replay.name}"` : `${pool.symbol} pool`} at ${replay ? "" : "the close of "}${closeWords(cur.cutoff, replay, now)}. ` +
    (replay ? "You can take it back on the site until shortly before that close (the entry fee is kept)." : `You can take it back on the site until ${nyTime(deadline)} New York (the entry fee is kept).`);
  return { tx, base64: Buffer.from(tx.serialize()).toString("base64"), day: cur.day, cutoff: cur.cutoff, deadline, message: text, replay };
}

/** The POST answer (ActionPostResponse) for a built entry, with the "completed" card the blink shows once it lands. */
export function postResponse({ built, tier, raw, pool, origin, account }) {
  const t = ACTION_TIERS[tier];
  return {
    type: "transaction", transaction: built.base64, message: built.message,
    links: { next: { type: "inline", action: { type: "completed", icon: `${origin}/blink-spy.png`, label: "Requested",
      title: `${t.label}: ${tokStr(raw)} ${pool.tokenSymbol} requested`,
      description: `It fills at ${built.replay ? "" : "the close of "}${closeWords(built.cutoff, built.replay)}. Follow it, take it back before ${built.replay ? "that close" : `${nyTime(built.deadline)} New York`}, or exit any later day at ${origin}/me?address=${account}` } } },
  };
}
