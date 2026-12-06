// SharePot vaults on Base: the vault contracts' addresses, reads and writes, shared by the keeper (keeper.mjs, run.mjs),
// the desk (desk.mjs, desk-restock.mjs), the site (../evm/perp-site.mjs) and the scripts. Addresses come from
// server/evm/chains.json: `usdc`, `stableVault`, `vaultsDeployBlock` and each version 2 pool's `stockVault` (all empty =
// no vaults on that chain: keeper, site and bots leave them alone). One StableVault for every version 2 pool, one
// StockVault per pool. The contracts and their views: evm/VAULT-SPEC.md §5; ABIs in evm/abi/.
import fs from "node:fs";
import { createWalletClient, http, parseAbiItem, decodeErrorResult, encodeFunctionData, keccak256, BaseError, ContractFunctionRevertedError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { publicClient, chain, chainCfg, RPC } from "../evm/chain.mjs";
import { POOLS, perpAbi } from "../evm/perp.mjs";
import { withRetry } from "../retry.mjs";

const abiOf = (name) => { const a = JSON.parse(fs.readFileSync(new URL(`../../evm/abi/${name}.json`, import.meta.url), "utf8")); return Array.isArray(a) ? a : a.abi; };
const perpErrors = perpAbi.filter((x) => x.type === "error");
const withPerpErrors = (abi) => [...abi, ...perpErrors.filter((e) => !abi.some((x) => x.type === "error" && x.name === e.name))];
/** The vaults' ABIs, with the pool's errors appended (a pool error such as UserWindowClosed bubbles up unchanged). */
export const stockVaultAbi = withPerpErrors(abiOf("StockVault"));
export const stableVaultAbi = withPerpErrors(abiOf("StableVault"));
export const tokenAbi = [
  parseAbiItem("function balanceOf(address) view returns (uint256)"), parseAbiItem("function allowance(address, address) view returns (uint256)"),
  parseAbiItem("function approve(address, uint256) returns (bool)"), parseAbiItem("function decimals() view returns (uint8)"),
  parseAbiItem("function mint(address, uint256)"), parseAbiItem("function mintCap() view returns (uint256)"), parseAbiItem("function symbol() view returns (string)"),
];

const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
export const STABLE = "stable", STOCK = "stock";
/** The chain's (mock) USDC and stable vault, or null before the vaults are deployed. */
export const USDC = isAddr(chainCfg.usdc) ? chainCfg.usdc : null;
export const STABLE_VAULT = isAddr(chainCfg.stableVault) ? chainCfg.stableVault : null;
export const VAULTS_DEPLOY_BLOCK = Number(chainCfg.vaultsDeployBlock ?? 0);
/** Vaults are on when the USDC and the stable vault are configured. */
export const VAULTS_ON = !!(USDC && STABLE_VAULT);
/** The live (version 2) pools that have a stock vault, in chains.json order. */
export const VAULT_POOLS = VAULTS_ON ? POOLS.filter((p) => !p.retired && p.stockVault) : [];
/** Every vault the site lists: { kind, vault, symbol (stock vaults), pool (stock vaults) }. */
export function vaultList() {
  if (!VAULTS_ON) return [];
  return [{ kind: STABLE, vault: STABLE_VAULT, symbol: null, pool: null }, ...VAULT_POOLS.map((p) => ({ kind: STOCK, vault: p.stockVault, symbol: p.symbol, pool: p.address }))];
}

const read = (address, abi, functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });
const all = (label, fns) => withRetry(() => Promise.all(fns.map((f) => f())), 4, label);

// ---------------------------------------------------------------- the pools
/** A version 2 pool as the keeper needs it (one batched read). */
export async function readPool(pool) {
  const a = pool.address, r = (fn, args) => () => read(a, perpAbi, fn, args);
  const [lastScheduled, lastSettled, lastValue, skipRun, userLeadSecs, feeBps, fundingBps, hedgeTier, treasury, openEpoch, n, vaults, disputeWindowSecs, guardian] = await all(`${pool.label} state`,
    ["lastScheduled", "lastSettled", "lastValue", "skipRun", "userLeadSecs", "feeBps", "fundingBps", "hedgeTier", "treasury", "openEpoch", "tierCount", "vaults", "disputeWindowSecs", "guardian"].map((f) => r(f)));
  const tiers = await all(`${pool.label} tiers`, [...Array(Number(n)).keys()].map((i) => r("tierInfo", [i])));
  return { address: a, symbol: pool.symbol, lastScheduled: Number(lastScheduled), lastSettled: Number(lastSettled), lastValue, skipRun: Number(skipRun), userLeadSecs: Number(userLeadSecs),
    feeBps: Number(feeBps), fundingBps: Number(fundingBps), hedgeTier: Number(hedgeTier), treasury, openEpoch: Number(openEpoch), vaults, disputeWindowSecs: Number(disputeWindowSecs), guardian,
    tiers: tiers.map((t) => ({ c: Number(t.c), isLong: t.isLong, gen: Number(t.gen), held: t.held, shares: t.shares })) };
}
/** Epochs of `days` (one batch): Map(day → { day, cutoff, state, proposedAt, value, rolledTo }). */
export async function readEpochs(pool, days) {
  const ds = [...new Set(days)].filter((d) => d > 0);
  const es = await all(`${pool.symbol} epochs`, ds.map((d) => () => read(pool.address ?? pool, perpAbi, "epochs", [BigInt(d)])));
  return new Map(ds.map((d, i) => [d, { day: d, cutoff: Number(es[i][0]), state: Number(es[i][1]), proposedAt: Number(es[i][2]), value: es[i][3], rolledTo: Number(es[i][5]) }]));
}
/** Batches of (day, tier, bucket) triples: Map("d:i:b" → { depIn, sharesOut, redIn, tokensOut, gen }). */
export async function readBatches(poolAddr, triples) {
  const bs = await all("batches", triples.map(([d, i, b]) => () => read(poolAddr, perpAbi, "batch", [BigInt(d), i, b])));
  return new Map(triples.map(([d, i, b], k) => [`${d}:${i}:${b}`, { depIn: bs[k].depIn, sharesOut: bs[k].sharesOut, redIn: bs[k].redIn, tokensOut: bs[k].tokensOut, gen: Number(bs[k].gen) }]));
}
/** requests(user, day, tier) of the pool for several keys: [{ dep, red, redGen, exempt }]. */
export async function readRequests(poolAddr, keys) {
  const rs = await all("requests", keys.map(([u, d, t]) => () => read(poolAddr, perpAbi, "requests", [u, BigInt(d), t])));
  return rs.map((r) => ({ dep: r[0], red: r[1], redGen: Number(r[2]), exempt: r[3] }));
}
/** The settled day a request of `day` was filled on, following skipped days (null: not yet). `epoch(d)` reads one. */
export async function filledOn(day, epoch) {
  let d = day;
  for (let i = 0; i < 64 && d > 0; i++) {
    const e = await epoch(d);
    if (e.state === 3) return d;
    if (e.state !== 4) return null;
    d = e.rolledTo;
  }
  return null;
}

// ---------------------------------------------------------------- the vaults
const COMMON = ["admin", "keeper", "desk", "paused", "tradeBoundBps", "exposureSlackBps", "turnoverBps", "totalShares", "queuedShares", "pendingUsdc", "pendingStock", "owedUsdc",
  "usdcLedger", "lastNav", "lastPricedKey", "flowLeft", "turnoverKey", "turnoverUsed", "usdcHeld", "ownUsdc", "navNow", "turnoverRoom", "openKeys", "usdcDecimals",
  "maxMoveBps", "closeDelaySecs", "minDisputeSecs", "refundThrough"];
const N = new Set(["tradeBoundBps", "exposureSlackBps", "turnoverBps", "usdcDecimals", "maxMoveBps", "closeDelaySecs", "minDisputeSecs", "refundThrough"]);
// a request for an earlier key joins the latest open key and is priced at its close (evm/VAULT-SPEC.md §3); `refunded`:
// the deposits of a key up to refundThrough (open when a pool holding the vault's assets was removed) are paid back
const normDay = (d) => ({ depUsdc: d.depUsdc, depStock: d.depStock, redShares: d.redShares, priced: d.priced, value: d.value, depUsd: d.depUsd, sharesOut: d.sharesOut, usdcOut: d.usdcOut, nav: d.nav, navHi: d.navHi, totalShares: d.totalShares, pricedAt: d.pricedAt, refunded: d.refunded ?? 0n });
/** The close guard's state of a vault in one pool (§3b): its reference value and the pool day it is from, the pool day
 *  acked / rejected, the perp day of the keeper's last entry there (once a day; exits are not limited). */
const normGuard = (g) => ({ ref: g.ref, refDay: Number(g.refDay ?? 0), acked: Number(g.acked), rejected: Number(g.rejected), enterDay: Number(g.enterDay), prevRef: g.prevRef ?? 0n, prevRefDay: Number(g.prevRefDay ?? 0) });
const normExit = (x) => ({ day: Number(x.day), red: x.red, redGen: Number(x.redGen), exempt: x.exempt });
const normPos = (p) => ({ tokLo: p.tokLo, tokHi: p.tokHi, unfilled: p.unfilled });
async function common(address, abi, label) {
  const vals = await all(`${label} vault`, COMMON.map((f) => () => read(address, abi, f)));
  const v = Object.fromEntries(COMMON.map((f, i) => [f, N.has(f) ? Number(vals[i]) : vals[i]]));
  v.openKeys = v.openKeys.map(Number);
  const ds = await all(`${label} days`, v.openKeys.map((k) => () => read(address, abi, "day", [BigInt(k)])));
  v.days = Object.fromEntries(v.openKeys.map((k, i) => [k, normDay(ds[i])]));
  v.usdcBalance = await withRetry(() => read(USDC, tokenAbi, "balanceOf", [address]), 4, "usdc balance");
  return { address, ...v };
}
/** A pool's StockVault: every view the keeper uses, plus its open days. */
export async function readStockVault(address, pool) {
  const v = await common(address, stockVaultAbi, `${pool.symbol} stock`);
  const [tier, valueScale, stockLedger, stockHeld, ownStock, position, exits, guard] = await all(`${pool.symbol} stock vault`,
    [...["tier", "valueScale", "stockLedger", "stockHeld", "ownStock", "position", "exits"].map((f) => () => read(address, stockVaultAbi, f)), () => read(address, stockVaultAbi, "guard", [pool.address])]);
  const stockDecimals = Number(await withRetry(() => read(pool.token, tokenAbi, "decimals"), 4, "stock decimals"));
  return { ...v, kind: STOCK, symbol: pool.symbol, pool: pool.address, token: pool.token, tier: Number(tier), valueScale, stockDecimals, stockLedger, stockHeld, ownStock, position: normPos(position), exits: exits.map(normExit), guard: normGuard(guard) };
}
/** The StableVault: every view the keeper uses, its listed pools (each with its hedge position, exits and loose stock). */
export async function readStableVault(address = STABLE_VAULT) {
  const v = await common(address, stableVaultAbi, "stable");
  const [n, cc, memberLead, waiting, recoveryPending] = await all("stable vault", ["poolCount", "commonClose", "memberLead", "waiting", "recoveryPending"].map((f) => () => read(address, stableVaultAbi, f)));
  const infos = await all("stable pools", [...Array(Number(n)).keys()].map((i) => () => read(address, stableVaultAbi, "poolAt", [BigInt(i)])));
  const pools = await Promise.all(infos.map(async (pi) => {
    const [position, exits, stockHeld, dec, guard] = await all("stable pool", [() => read(address, stableVaultAbi, "position", [pi.perp]), () => read(address, stableVaultAbi, "exits", [pi.perp]),
      () => read(address, stableVaultAbi, "stockHeld", [pi.perp]), () => read(pi.stock, tokenAbi, "decimals"), () => read(address, stableVaultAbi, "guard", [pi.perp])]);
    // a removed pool's recovery target: its hedge shares at the removal still to exit (fee shares paid later are not
    // part of it), and whether entries unfilled then count in once they fill
    return { perp: pi.perp, stock: pi.stock, tier: Number(pi.tier), removed: pi.removed, abandoned: pi.abandoned, valueScale: pi.valueScale, stockDecimals: Number(dec), stockLedger: pi.stockLedger,
      recoverShares: pi.recoverShares ?? 0n, fillPending: !!pi.fillPending, stockHeld, position: normPos(position), exits: exits.map(normExit), guard: normGuard(guard) };
  }));
  const ZERO = "0x0000000000000000000000000000000000000000";
  return { ...v, kind: STABLE, pools, commonClose: { ok: cc[0], S: Number(cc[1]) }, memberLead: Number(memberLead),
    // what holds its sessions up (why: 1–4 that pool's close is held by the guard, 5 its last day is not a settlement,
    // 6 it is behind the others), and whether a removed pool is still being recovered (deposits refused meanwhile)
    waiting: { sessions: Number(waiting[0]), pool: waiting[1] === ZERO ? null : waiting[1], why: Number(waiting[2]) }, recoveryPending };
}
/** The member record of `who` in a vault, as stored (pending fields as of the last booking). */
export async function readMember(vault, who, kind = STOCK) {
  const m = await withRetry(() => read(vault, kind === STABLE ? stableVaultAbi : stockVaultAbi, "member", [who]), 4, "member");
  return { shares: m.shares, depKey: Number(m.depKey), depUsdc: m.depUsdc, depStock: m.depStock, redKey: Number(m.redKey), redShares: m.redShares, owedUsdc: m.owedUsdc };
}
export const balanceOf = (token, who) => withRetry(() => read(token, tokenAbi, "balanceOf", [who]), 4, "balance");

// ---------------------------------------------------------------- keys and writes
/** A hex private key from a file (0x… or bare hex, or a NAME=0x… line); never printed. */
export function keyFromFile(file) {
  if (!file || !fs.existsSync(file)) throw new Error(`key file ${file ?? "(unset)"} is missing`);
  const raw = fs.readFileSync(file, "utf8").trim();
  const hex = raw.match(/^(0x)?([0-9a-fA-F]{64})$/) ? `0x${raw.replace(/^0x/, "")}` : raw.match(/=\s*(0x[0-9a-fA-F]{64})\b/)?.[1];
  if (!hex) throw new Error(`key file ${file} holds no hex private key`);
  return hex;
}
export function walletFrom(file) {
  const account = privateKeyToAccount(keyFromFile(file));
  return { account, address: account.address, client: createWalletClient({ account, chain, transport: http(RPC, { retryCount: 3, retryDelay: 800 }) }) };
}

/** The contract error's name and arguments when a call reverted with one we know, else the first line of the error. */
export function revertReason(e) {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r?.data?.errorName) return `${r.data.errorName}${r.data.args?.length ? `(${r.data.args.map(String).join(", ")})` : ""}`;
    if (r?.signature) return `reverted with ${r.signature}`;
  }
  return String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 200);
}
/** Decodes a raw revert (hex data) against the vaults' and the pool's errors (tests, logs). */
export function decodeRevert(data) {
  for (const abi of [stableVaultAbi, stockVaultAbi]) { try { return decodeErrorResult({ abi, data }).errorName; } catch {} }
  return null;
}

// One send at a time per wallet in this process: a step abandoned at its budget may still be sending, and the next
// step's send from the same wallet must not take the same nonce (audit 2026-12-03 I13/R16).
const walletLocks = new Map();
function withWalletLock(addr, fn) {
  const k = addr.toLowerCase(), prev = walletLocks.get(k) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  walletLocks.set(k, run.catch(() => {}));
  return run;
}
/** The sender's mined nonce, refusing when a transaction of it is still pending (its pending nonce is ahead): every
 *  send checks the chain first, so a transaction nobody recorded is never doubled. */
export async function freeNonce(address) {
  const [latest, pending] = await withRetry(() => Promise.all([publicClient.getTransactionCount({ address, blockTag: "latest" }), publicClient.getTransactionCount({ address, blockTag: "pending" })]), 4, "nonce");
  if (pending > latest) throw Object.assign(new Error(`a transaction of ${address} (nonce ${latest}) is still pending: nothing more is sent from it until it is mined or replaced`), { busy: true });
  return latest;
}
const REJECTED = /insufficient funds|nonce too low|intrinsic gas|underpriced|exceeds block gas|invalid sender/i;
/**
 * Sends `functionName(args)` on `address` from `wallet` and waits for its receipt (audit 2026-12-03 R16):
 *   1. simulated first: a refusal is the contract's error, named, and nothing is sent (`refused`);
 *   2. one send at a time per wallet; `beforeSend()` (the step's budget check) runs right before signing;
 *   3. the chain's nonce is checked (freeNonce: nothing pending of this sender), the transaction is signed, and
 *      `onSigned({ hash, nonce, maxFeePerGas, maxPriorityFeePerGas })` must record it BEFORE it is broadcast (a record
 *      that cannot be written stops the send: nothing goes out unrecorded);
 *   4. broadcast; a node's outright rejection is `rejected` (it never went out); a receipt not seen within 90 s leaves the
 *      record (it may still land: the next run looks it up, and replaces it past its expiry).
 * Throws on a revert. Returns the hash.
 */
export function send(wallet, address, abi, functionName, args, { onSigned, onSent, beforeSend } = {}) {
  return withWalletLock(wallet.address, async () => {
    let request;
    try { ({ request } = await publicClient.simulateContract({ address, abi, functionName, args, account: wallet.account })); }
    catch (e) { throw Object.assign(new Error(`${functionName} refused: ${revertReason(e)}`), { refused: true, reason: revertReason(e) }); }
    return sendPrepared(wallet, { to: address, data: encodeFunctionData({ abi, functionName, args }), gas: request.gas }, functionName, { onSigned, onSent, beforeSend });
  });
}
async function sendPrepared(wallet, tx, label, { onSigned, onSent, beforeSend, nonce = null, fees = null } = {}) {
  beforeSend?.();
  const n = nonce ?? await freeNonce(wallet.address);
  const prepared = await wallet.client.prepareTransactionRequest({ account: wallet.account, chain, ...tx, nonce: n, ...(fees ?? {}) });
  const raw = await wallet.account.signTransaction(prepared);
  const hash = keccak256(raw);
  beforeSend?.();
  try { onSigned?.({ hash, nonce: n, maxFeePerGas: prepared.maxFeePerGas?.toString() ?? null, maxPriorityFeePerGas: prepared.maxPriorityFeePerGas?.toString() ?? null, label }); }
  catch (e) { throw Object.assign(new Error(`${label}: the transaction could not be recorded before sending (${String(e?.message ?? e).slice(0, 120)}): nothing was sent`), { refused: true }); }
  try { await publicClient.sendRawTransaction({ serializedTransaction: raw }); }
  catch (e) { if (REJECTED.test(String(e?.details ?? e?.shortMessage ?? e?.message ?? e))) throw Object.assign(new Error(`${label} rejected by the node: ${revertReason(e)}`), { rejected: true, hash }); throw e; }
  onSent?.(hash);   // the node took it: from now on it may be mined, and it is the base a replacement must outbid
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 90_000 });
  if (receipt.status !== "success") throw Object.assign(new Error(`${label} reverted in ${hash}`), { mined: true, hash });
  return hash;
}
/**
 * The fees of a replacement at a stuck nonce (pure; audit 2026-12-03 fix review K2/S1): 30 % over the last transaction
 * the node TOOK at that nonce (`base`: a refused one never counts, so a refusal cannot compound) and 25 % over what the
 * chain asks now, for both the fee cap and the tip — capped at `capWei` (VAULT_MAX_FEE_GWEI) and at `balanceBps` of the
 * key's balance for its 21,000 gas. Returns { fee, prio, capped } (capped: what was wanted was over the cap; the fee is
 * the cap).
 */
export function replacementFees({ base = null, now = null, capWei, balanceWei, balanceBps }) {
  const up = (x, pct) => (x == null ? 0n : (BigInt(x) * BigInt(100 + pct) + 99n) / 100n);
  const mx = (a, b) => (a > b ? a : b);
  let prio = mx(up(base?.maxPriorityFeePerGas, 30), up(now?.maxPriorityFeePerGas, 25));
  let fee = mx(up(base?.maxFeePerGas, 30), up(now?.maxFeePerGas, 25));
  if (fee === 0n) fee = 1_000_000_000n;
  if (prio > fee) prio = fee;
  const byBalance = (BigInt(balanceWei) * BigInt(balanceBps)) / 10_000n / 21_000n;
  const cap = BigInt(capWei) < byBalance ? BigInt(capWei) : byBalance;
  if (fee <= cap) return { fee, prio, capped: false, cap };
  return { fee: cap, prio: prio > cap ? cap : prio, capped: true, cap, wanted: fee };
}
/**
 * Replaces a transaction stuck unmined at `nonce` with a 0-ETH transfer to the sender itself — a cancel; the next run
 * recomputes from the chain and sends again what is still needed — at replacementFees(base = the last one the node
 * took). Recorded through `onSigned` before it is broadcast and marked taken through `onSent`; a node's refusal throws
 * `rejected` (the caller drops that record: it never went out). Returns { hash, fees }.
 */
export function replaceStuck(wallet, { nonce, base, capWei, balanceBps }, { onSigned, onSent } = {}) {
  return withWalletLock(wallet.address, async () => {
    const [now, bal, blk] = await Promise.all([publicClient.estimateFeesPerGas().catch(() => null), publicClient.getBalance({ address: wallet.address }), publicClient.getBlock().catch(() => null)]);
    const f = replacementFees({ base, now, capWei, balanceWei: bal, balanceBps });
    const over = base?.maxFeePerGas ? (BigInt(base.maxFeePerGas) * 110n + 99n) / 100n : 0n;   // a node takes a replacement 10 % over
    if (f.capped && f.fee < over) throw Object.assign(new Error(`a replacement within the cap (${f.cap} wei a gas: VAULT_MAX_FEE_GWEI and ${balanceBps / 100} % of the key's ${bal} wei) cannot outbid the stuck one (${base.maxFeePerGas} wei a gas)`), { capped: true, fees: f });
    const floor = blk?.baseFeePerGas ?? 0n;   // below the block's base fee it could not be mined at all
    if (f.fee === 0n || f.fee < floor) throw Object.assign(new Error(`a replacement within the cap (${f.cap} wei a gas: VAULT_MAX_FEE_GWEI and ${balanceBps / 100} % of the key's ${bal} wei) is below the chain's base fee now (${floor} wei a gas)`), { capped: true, fees: f });
    const raw = await wallet.account.signTransaction(await wallet.client.prepareTransactionRequest({ account: wallet.account, chain, to: wallet.address, value: 0n, gas: 21_000n, nonce, maxFeePerGas: f.fee, maxPriorityFeePerGas: f.prio }));
    const hash = keccak256(raw);
    onSigned?.({ hash, nonce, maxFeePerGas: f.fee.toString(), maxPriorityFeePerGas: f.prio.toString(), label: "cancel" });
    try { await publicClient.sendRawTransaction({ serializedTransaction: raw }); }
    catch (e) {
      const why = revertReason(e);
      if (REJECTED.test(String(e?.details ?? e?.shortMessage ?? e?.message ?? e))) throw Object.assign(new Error(`the replacement was refused by the node: ${why}`), { rejected: true, hash, fees: f });
      // no answer, or not a refusal (a timeout after the node took it): kept as taken, the next one bids over it
      // (fix review round 3, R3-8: dropping it re-sent the same fee, refused as already known, and never rose)
      onSent?.(hash);
      throw Object.assign(new Error(`the replacement's broadcast is unconfirmed: ${why}`), { unknown: true, hash, fees: f });
    }
    onSent?.(hash);
    return { hash, fees: f };
  });
}
/** ETH of an address, as a number of ETH (display and alerts). */
export const ethOf = async (address) => Number(await withRetry(() => publicClient.getBalance({ address }), 3, "eth balance")) / 1e18;
