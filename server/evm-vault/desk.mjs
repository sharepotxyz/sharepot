// The desk of the SharePot vaults on Base Sepolia: the counterparty of every vault trade, at the live price (live.mjs:
// Yahoo confirmed by Alpaca within 0.2 %, as on Solana) with the rounding in the vault's favour (a purchase costs
// floor(usd(stock)), a sale pays ceil(usd(stock))). On EVM one transaction has one sender, so "keeper and desk both
// sign" (evm/VAULT-SPEC.md §4) is: the KEEPER signs an EIP-712 authorization of exactly the trade's parameters
// (`Trade`, `HedgeBuy`, `HedgeExit`, each with a fresh random 256-bit nonce — the vaults' nonces are unordered — and a
// deadline VAULT_AUTH_SECS ahead of the chain's clock), and the DESK sends the transaction with it. The stable vault's
// sale of loose stock (`deskSell`) is the desk's alone. The desk holds the stock and USDC it trades and approves each
// vault for them once. The desk key lives with the keeper on the Tokyo host, never on the web server.
//
// It is stocked by root's side on Tokyo after every keeper run (desk-restock.mjs: the mock USDC and the mock stocks are
// public-mint, capped per call), never by the keeper itself: a trade larger than the desk holds throws `deskShort` and
// waits for the next run. Test networks only (chains.json `test: true`): on a real network the desk is a market maker.
import fs from "node:fs";
import crypto from "node:crypto";
import { chain } from "../evm/chain.mjs";
import { CAL } from "../evm/perp.mjs";
import { publicClient } from "../evm/chain.mjs";
import { notify } from "../notify.mjs";
import { addDays, ALPACA_SIP_DELAY_SECS, ALPACA_SIP_MARGIN_SECS } from "../prices.mjs";
import { tokenAbi, walletFrom, send, balanceOf } from "./vchain.mjs";
import { withRetry } from "../retry.mjs";

const MAX = 2n ** 256n - 1n;
/** The desk's wallet (its key file: VAULT_DESK_KEY_FILE). */
export const openDesk = (keyFile) => walletFrom(keyFile);

/** The EIP-712 domain of a vault (name by kind, version "1", this chain, the vault's address). */
export const domainOf = (kind, vault) => ({ name: kind === "stable" ? "SharePot StableVault" : "SharePot StockVault", version: "1", chainId: chain.id, verifyingContract: vault });
export const TYPES = {
  Trade: [{ name: "buyStock", type: "bool" }, { name: "amountIn", type: "uint256" }, { name: "amountOut", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  HedgeBuy: [{ name: "pool", type: "address" }, { name: "usdcIn", type: "uint256" }, { name: "stockOut", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
  HedgeExit: [{ name: "pool", type: "address" }, { name: "shares", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
};
/** A fresh unordered nonce (any 256-bit value works once). */
export const freshNonce = () => BigInt("0x" + crypto.randomBytes(32).toString("hex"));
/**
 * The keeper's authorization: { nonce, deadline, sig } for `primaryType` with `message` (without nonce and deadline)
 * on `vault` of `kind`, valid until `deadline` = `chainNow` + `secs`. viem signs low-s, 65 bytes r ‖ s ‖ v.
 */
export async function authorize(keeper, kind, vault, primaryType, message, chainNow, secs) {
  const nonce = freshNonce(), deadline = BigInt(chainNow + secs);
  const sig = await keeper.account.signTypedData({ domain: domainOf(kind, vault), types: { [primaryType]: TYPES[primaryType] }, primaryType, message: { ...message, nonce, deadline } });
  return { nonce, deadline, sig };
}

/** The desk approves `spender` (a vault) for `token` once (the maximum), unless it already may. */
export async function ensureApproval(desk, token, spender, need, onHash) {
  const have = await withRetry(() => publicClient.readContract({ address: token, abi: tokenAbi, functionName: "allowance", args: [desk.address, spender] }), 4, "allowance");
  if (have >= need) return null;
  return send(desk, token, tokenAbi, "approve", [spender, MAX], { onHash });
}
/** What the desk pays out for a quote: stock on a vault's buy, USDC on its sale. */
export const deskPays = (q) => (q.buy ? { needStock: q.stock } : { needUsdc: q.usdc });
/**
 * Whether the desk can deliver `needUsdc` / `needStock` now. It never restocks itself (root's side does, after the run:
 * desk-restock.mjs); a trade it cannot pay throws `deskShort` and waits for the next run.
 */
export async function deskCan(desk, { usdc, stock }, { needUsdc = 0n, needStock = 0n } = {}) {
  const [u, s] = await Promise.all([needUsdc > 0n ? balanceOf(usdc, desk.address) : 0n, needStock > 0n ? balanceOf(stock, desk.address) : 0n]);
  if (u < needUsdc || s < needStock) throw Object.assign(new Error(`the desk is short for this trade (it has ${u} USDC / ${s} stock raw, needs ${needUsdc} / ${needStock}): root's side tops it up after this run`), { deskShort: true });
}

// ---------------------------------------------------------------- no confirmed price while leavers wait on a sale
// (the Solana desk's watch, server/solana-vault/desk.mjs, with this chain's calendar)
export const DESK_NO_PRICE_ALERT_SECS = Number(process.env.DESK_NO_PRICE_ALERT_SECS ?? 7200);
/** Pure: see the Solana desk.mjs noPriceWatch. Returns { state, alert }. */
export function noPriceWatch(state, { now, readableFrom = 0, alertAfterSecs = DESK_NO_PRICE_ALERT_SECS }) {
  const s = { since: state?.since ?? now, alerted: !!state?.alerted };
  if (!s.alerted && now - Math.max(s.since, readableFrom) >= alertAfterSecs) return { state: { ...s, alerted: true }, alert: true };
  return { state: s, alert: false };
}
/** When the SIP close of the last session before `now` became readable (Alpaca serves it 15 min after the bell). */
export async function lastSipReadable(now) {
  const today = CAL.dateOf(now), prev = (await CAL.sessions(addDays(today, -10), today)).filter((s) => s.close <= now).pop();
  return prev ? prev.close + ALPACA_SIP_DELAY_SECS + ALPACA_SIP_MARGIN_SECS : 0;
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")) ?? {}; } catch { return {}; } };
const writeJson = (file, v) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, file); };
/** The keeper's side of noPriceWatch: the stall of `name` (a vault and pool) is kept in `file`; one alert when due. */
export async function watchNoPrice(file, name, { now, title, owed, why, key }) {
  try {
    const all = readJson(file), from = await lastSipReadable(now), w = noPriceWatch(all[name] ?? null, { now, readableFrom: from });
    all[name] = w.state; writeJson(file, all);
    if (w.alert) notify(title, `Members who left are owed ${owed} that only a desk sale can pay, and the desk has had no confirmed price for ${Math.round((now - Math.max(w.state.since, from)) / 60)} min: ${why}. The sale waits for a price (Yahoo and Alpaca within 0.2 %). If Alpaca is the missing one, check the keeper's key (deploy/alpaca.md step 4); otherwise the admin's topUp pays them now.`, key, 1440);
    return w;
  } catch { return null; }
}
export function clearNoPrice(file, name) {
  try { const all = readJson(file); if (all[name]) { delete all[name]; writeJson(file, all); } } catch {}
}
