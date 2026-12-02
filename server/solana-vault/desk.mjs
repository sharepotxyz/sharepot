// The desk of the SharePot vaults on a test network: the counterparty of every vault trade. It trades only through the
// vault program's `trade` instruction (the keeper and the desk both sign), always at the pool's last settled value
// (pool.last_value) with the rounding in the vault's favour — a purchase costs floor(usd(stock)), a sale pays
// ceil(usd(stock)) — so a vault's NAV never moves by trading with it. The program bounds the price anyway (±3 %).
//
// It keeps itself stocked from the network's faucet key (FAUCET_KEYPAIR, the key the site's faucet pays from):
//   * mock USDC: the faucet key is the mint authority (scripts/solana-vault-init.mjs creates the mint that way): minted.
//   * the pool's test stock (mock SPYx): the faucet key holds its supply; its mint authority is the devnet deployer
//     (= the pool admin, which never lives on the VPS), so the desk is topped up by transfer, never by minting.
// Test networks only (solana-perps.json `test: true`): on a real network a desk is a real market maker, not this.
//   env: VAULT_DESK_KEY_FILE (the desk key), FAUCET_KEYPAIR, DESK_MIN_USDC (100000 USDC), DESK_MIN_STOCK (200 tokens)
import fs from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import { cfg, conn, tokenProgramOf } from "../solana-perp/chain.mjs";
import { withRetry } from "../retry.mjs";
import { balanceOf } from "./vchain.mjs";
import { withinBound } from "./strategy.mjs";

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

const MIN_USDC = BigInt(Math.round(Number(process.env.DESK_MIN_USDC ?? 100_000) * 1e6));
const MIN_STOCK = BigInt(Math.round(Number(process.env.DESK_MIN_STOCK ?? 200) * 1e8));

/**
 * Instructions (and extra signers) that make sure the desk can deliver `needUsdc` USDC and `needStock` stock now, with
 * DESK_MIN_* left over: creates its token accounts, mints USDC / transfers stock from the faucet key. `payer` pays the
 * account rent and the fee. Throws when it cannot (no faucet key, faucet short of stock, not a test network).
 */
export async function restock(desk, payer, { needUsdc = 0n, needStock = 0n } = {}) {
  const [hasU, hasS] = await Promise.all([balanceOf(desk.usdc), balanceOf(desk.stock)]);
  const ixs = [], signers = [];
  // below what it must pay now plus its minimum: topped up to that plus twice the minimum
  const shortU = hasU < needUsdc + MIN_USDC ? needUsdc + 2n * MIN_USDC - hasU : 0n;
  const shortS = hasS < needStock + MIN_STOCK ? needStock + 2n * MIN_STOCK - hasS : 0n;
  if (shortU <= 0n && shortS <= 0n) return { ixs, signers, usdc: hasU, stock: hasS };
  if (!cfg.test) throw new Error("the test desk only restocks itself on a test network");
  if (!desk.faucet) throw new Error(`the desk is short (USDC ${hasU}, stock ${hasS}) and has no faucet key (FAUCET_KEYPAIR) to restock from`);
  const f = desk.faucet.publicKey;
  if (shortU > 0n) {
    const mint = await withRetry(() => conn.getParsedAccountInfo(desk.usdcMint, "confirmed"), 4, "usdc mint");
    const auth = mint.value?.data?.parsed?.info?.mintAuthority;
    if (auth !== f.toBase58()) throw new Error(`the faucet key ${f.toBase58()} is not the USDC mint authority (${auth}): cannot restock the desk's USDC`);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, desk.usdc, desk.publicKey, desk.usdcMint, desk.usdcTp),
      createMintToInstruction(desk.usdcMint, desk.usdc, f, shortU, [], desk.usdcTp));
  }
  if (shortS > 0n) {
    const from = getAssociatedTokenAddressSync(desk.stockMint, f, false, desk.stockTp), have = await balanceOf(from);
    if (have < shortS) throw new Error(`the faucet key holds ${have} of the stock token, the desk needs ${shortS}: top the faucet up (the mint authority is the deployer key)`);
    const dec = (await withRetry(() => conn.getParsedAccountInfo(desk.stockMint, "confirmed"), 4, "stock mint")).value.data.parsed.info.decimals;
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, desk.stock, desk.publicKey, desk.stockMint, desk.stockTp),
      createTransferCheckedInstruction(from, desk.stockMint, desk.stock, f, shortS, dec, [], desk.stockTp));
  }
  signers.push(desk.faucet);
  return { ixs, signers, usdc: hasU + shortU, stock: hasS + shortS };
}

/** The desk's side of a quote: what it pays out (stock on a vault's buy, USDC on its sale). */
export const deskPays = (q) => (q.buy ? { needStock: q.stock } : { needUsdc: q.usdc });
export { TOKEN_PROGRAM_ID, withinBound };
