// The desk of the SharePot vaults on a test network: the counterparty of every vault trade. It trades only through the
// vault program's `trade` instruction (the keeper and the desk both sign), at the live price — the last close moved by
// the stock's move since (strategy.mjs deskValue) — with the rounding in the vault's favour: a purchase costs
// floor(usd(stock)), a sale pays ceil(usd(stock)). The live price needs two feeds (solana-perp/sources.mjs
// confirmedLive): while the market is open Yahoo's last regular trade and Alpaca's latest IEX trade, both at most
// 2 minutes old and within 0.2 % of each other; while it is closed Yahoo's final price and Alpaca's SIP close of that
// session (15 min after the bell), within 0.2 %. Otherwise there is no price and no trade, and the plan says why.
// The keeper reads Alpaca's paper data key from ALPACA_ENV_FILE (Tokyo: the vaultkeeper's keys dir, deploy/alpaca.md).
// So the stable vault buys its hedge at today's price, not yesterday's close (audit 2026-12-02, reliability 清單外-5:
// it was not 0x on its entry day). The program bounds the price (±3 % of the last close): beyond it, no trade.
// The desk key lives with the keeper on the Tokyo host, never on the web server (audit 清單外 D).
//
// It is stocked from the network's faucet key (FAUCET_KEYPAIR, the key the site's faucet pays from) — on Tokyo by the
// root wrapper after each keeper run (desk-restock.mjs; the keeper user never holds that key: fix review R3-5), in a
// keeper given the key (tests) by the keeper itself before a trade:
//   * mock USDC: the faucet key is the mint authority (scripts/solana-vault-init.mjs creates the mint that way): minted.
//   * the pool's test stock (mock SPYx): the faucet key holds its supply; its mint authority is the devnet deployer
//     (= the pool admin, which never lives on the VPS), so the desk is topped up by transfer, never by minting.
// Test networks only (solana-perps.json `test: true`): on a real network a desk is a real market maker, not this.
//   env: VAULT_DESK_KEY_FILE (the desk key), FAUCET_KEYPAIR, DESK_MIN_USDC (100000 USDC), DESK_MIN_STOCK (200 tokens):
//        both checked by config.mjs and passed in (a typo fails the run loudly instead of crashing at import)
import fs from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import { CHAIN_KEY, cfg, conn, tokenProgramOf } from "../solana-perp/chain.mjs";
import { withRetry } from "../retry.mjs";
import { notify } from "../notify.mjs";
import { balanceOf } from "./vchain.mjs";
import { withinBound } from "./strategy.mjs";
import { sessions, nyDate, addDays, ALPACA_SIP_DELAY_SECS, ALPACA_SIP_MARGIN_SECS } from "../prices.mjs";

const loadKey = (file) => {
  if (!file || !fs.existsSync(file)) return null;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
};

/** The desk: its key, its two token accounts, and its faucet for top-ups (null when FAUCET_KEYPAIR is not there). */
export async function openDesk({ keyFile = process.env.VAULT_DESK_KEY_FILE, faucetFile = process.env.FAUCET_KEYPAIR, usdcMint, stockMint }) {
  const kp = loadKey(keyFile);
  if (!kp) throw new Error(`desk key file ${keyFile ?? "(VAULT_DESK_KEY_FILE unset)"} is missing`);
  const usdcTp = await tokenProgramOf(usdcMint), stockTp = await tokenProgramOf(stockMint);
  return {
    kp, publicKey: kp.publicKey, faucet: cfg.test ? loadKey(faucetFile) : null,
    usdcMint: new PublicKey(usdcMint), stockMint: new PublicKey(stockMint), usdcTp, stockTp,
    usdc: getAssociatedTokenAddressSync(new PublicKey(usdcMint), kp.publicKey, false, usdcTp),
    stock: getAssociatedTokenAddressSync(new PublicKey(stockMint), kp.publicKey, false, stockTp),
  };
}

/**
 * Instructions that top the desk's token accounts up from the faucet key: `shortU` USDC minted (the faucet key is the
 * mock USDC's mint authority), `shortS` stock transferred from the faucet's own (its mint authority is the deployer,
 * never here). `desk` = { publicKey, usdc, stock, usdcMint, stockMint, usdcTp, stockTp }; `payer` pays rent and fee.
 * Throws when the faucet cannot (not the USDC authority, short of stock — that also alerts).
 */
export async function faucetIxs(desk, faucet, payer, shortU, shortS) {
  const ixs = [], f = faucet.publicKey;
  if (shortU > 0n) {
    const mint = await withRetry(() => conn.getParsedAccountInfo(desk.usdcMint, "confirmed"), 4, "usdc mint");
    const auth = mint.value?.data?.parsed?.info?.mintAuthority;
    if (auth !== f.toBase58()) throw new Error(`the faucet key ${f.toBase58()} is not the USDC mint authority (${auth}): cannot restock the desk's USDC`);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, desk.usdc, desk.publicKey, desk.usdcMint, desk.usdcTp),
      createMintToInstruction(desk.usdcMint, desk.usdc, f, shortU, [], desk.usdcTp));
  }
  if (shortS > 0n) {
    const from = getAssociatedTokenAddressSync(desk.stockMint, f, false, desk.stockTp), have = await balanceOf(from);
    if (have < shortS) {
      notify(`Vaults ${CHAIN_KEY}: the faucet cannot stock the vault desk`, `The faucet key ${f.toBase58()} holds ${have} raw units of the stock token; the desk needs ${shortS}. Vault trades fail until the deployer mints more to the faucet (Tokyo).`, `vault-desk-faucet-${CHAIN_KEY}`, 360);
      throw new Error(`the faucet key holds ${have} of the stock token, the desk needs ${shortS}: top the faucet up (the mint authority is the deployer key)`);
    }
    const dec = (await withRetry(() => conn.getParsedAccountInfo(desk.stockMint, "confirmed"), 4, "stock mint")).value.data.parsed.info.decimals;
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, desk.stock, desk.publicKey, desk.stockMint, desk.stockTp),
      createTransferCheckedInstruction(from, desk.stockMint, desk.stock, f, shortS, dec, [], desk.stockTp));
  }
  return ixs;
}

/**
 * Instructions (and extra signers) that make sure the desk can deliver `needUsdc` USDC and `needStock` stock now, with
 * `mins` (DESK_MIN_*, raw units) left over: below that it is topped up to the need plus twice the minimum from the
 * faucet key — when this process has it (tests). On Tokyo the keeper user does not (audit fix review R3-5: the faucet
 * key is the mock USDC's mint authority): the root wrapper tops the desk up after every run (desk-restock.mjs), and a
 * desk short for a trade throws `deskShort` — the trade waits for the next run.
 */
export async function restock(desk, payer, { needUsdc = 0n, needStock = 0n } = {}, { usdc: MIN_USDC = 100_000n * 1_000_000n, stock: MIN_STOCK = 200n * 100_000_000n } = {}) {
  const [hasU, hasS] = await Promise.all([balanceOf(desk.usdc), balanceOf(desk.stock)]);
  const shortU = hasU < needUsdc + MIN_USDC ? needUsdc + 2n * MIN_USDC - hasU : 0n;
  const shortS = hasS < needStock + MIN_STOCK ? needStock + 2n * MIN_STOCK - hasS : 0n;
  if (shortU <= 0n && shortS <= 0n) return { ixs: [], signers: [], usdc: hasU, stock: hasS };
  if (!cfg.test) throw new Error("the test desk only restocks itself on a test network");
  if (!desk.faucet) {
    // without the faucet key a trade the desk cannot pay for waits; with what it has above the minimum it goes on
    if (hasU >= needUsdc && hasS >= needStock) return { ixs: [], signers: [], usdc: hasU, stock: hasS };
    throw Object.assign(new Error(`the desk is short for this trade (it has ${hasU} USDC / ${hasS} stock raw, needs ${needUsdc} / ${needStock}): the root wrapper tops it up after this run`), { deskShort: true });
  }
  const ixs = await faucetIxs(desk, desk.faucet, payer, shortU, shortS);
  return { ixs, signers: [desk.faucet], usdc: hasU + shortU, stock: hasS + shortS };
}

// ---------------------------------------------------------------- no confirmed price while leavers wait on a sale
/** How long leavers may wait on a desk sale without a confirmed price before a human hears of it. */
export const DESK_NO_PRICE_ALERT_SECS = Number(process.env.DESK_NO_PRICE_ALERT_SECS ?? 7200);
/**
 * Pure: members who left are owed USDC that only a desk sale can raise, and the desk has no confirmed price (two feeds:
 * sources.mjs confirmedLive). `state` = { since, alerted } or null the first time. The wait counts from when a price
 * could have been confirmed — never before the last session's SIP close is readable (`readableFrom`: its bell + 15 min
 * + margin) — and one alert comes once it has lasted `alertAfterSecs`. Returns { state, alert }.
 */
export function noPriceWatch(state, { now, readableFrom = 0, alertAfterSecs = DESK_NO_PRICE_ALERT_SECS }) {
  const s = { since: state?.since ?? now, alerted: !!state?.alerted };
  if (!s.alerted && now - Math.max(s.since, readableFrom) >= alertAfterSecs) return { state: { ...s, alerted: true }, alert: true };
  return { state: s, alert: false };
}
/** When the SIP close of the last session before `now` became readable (Alpaca serves it 15 min after the bell). */
export async function lastSipReadable(now) {
  const today = nyDate(now), prev = (await sessions(addDays(today, -10), today)).filter((s) => s.close <= now).pop();
  return prev ? prev.close + ALPACA_SIP_DELAY_SECS + ALPACA_SIP_MARGIN_SECS : 0;
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")) ?? {}; } catch { return {}; } };
const writeJson = (file, v) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, file); };
/** The keeper's side of noPriceWatch: the stall of vault `kind` is kept in `file` (the pool's desk-noprice.json), and
 *  one Telegram goes out when it is due. Never throws: a watch must not break a run. */
export async function watchNoPrice(file, kind, { now, title, owed, why, key }) {
  try {
    const all = readJson(file), w = noPriceWatch(all[kind] ?? null, { now, readableFrom: await lastSipReadable(now) });
    all[kind] = w.state; writeJson(file, all);
    if (w.alert) notify(title, `Members who left are owed ${owed} that only a desk sale can pay, and the desk has had no confirmed price for ${Math.round((now - Math.max(w.state.since, await lastSipReadable(now))) / 60)} min: ${why}. The sale waits for a price (Yahoo and Alpaca within 0.2 %). If Alpaca is the missing one, check the keeper's key (deploy/alpaca.md step 4); otherwise the admin's top_up pays them now.`, key, 1440);
    return w;
  } catch { return null; }
}
/** The price is back, or nobody waits on a sale: the stall of vault `kind` ends (the next one alerts again). */
export function clearNoPrice(file, kind) {
  try { const all = readJson(file); if (all[kind]) { delete all[kind]; writeJson(file, all); } } catch {}
}

/** The desk's side of a quote: what it pays out (stock on a vault's buy, USDC on its sale). */
export const deskPays = (q) => (q.buy ? { needStock: q.stock } : { needUsdc: q.usdc });
export { TOKEN_PROGRAM_ID, withinBound };
