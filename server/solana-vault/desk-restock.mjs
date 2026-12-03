// The vault desk's top-ups on the Tokyo host, run by ROOT after each keeper run (scripts/solana-vault-keeper-cron.sh),
// so the unprivileged keeper user never holds the faucet key (audit 2026-12-02 fix review R3-5: it is the mock USDC's
// mint authority — free capital — and holds the stock the site's faucet hands out). It reads nothing the keeper wrote:
// whenever the desk holds less than DESK_MIN_USDC / DESK_MIN_STOCK of a token it is topped up to twice that, from the
// faucet key (USDC minted, stock transferred), at most DESK_DAY_MAX_USDC / DESK_DAY_MAX_STOCK a UTC day (RESTOCK_STATE).
// A trade larger than the desk holds fails in the keeper and waits; raise DESK_MIN_* if vaults grow past them.
// Test networks only. Prints one line; never a key.
//   env: SOLANA_PERP_NET, CLUSTER_RPC / CLUSTER_RPC_FILE, FAUCET_KEYPAIR, VAULT_DESK_KEY_FILE (only its address is used),
//        RESTOCK_STATE, DESK_MIN_USDC (100000), DESK_MIN_STOCK (200), DESK_DAY_MAX_USDC (2000000), DESK_DAY_MAX_STOCK (4000)
import fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CHAIN_KEY, POOLS, cfg, keypairFrom, send, tokenProgramOf } from "../solana-perp/chain.mjs";
import { USDC_MINT, balanceOf } from "./vchain.mjs";
import { faucetIxs } from "./desk.mjs";
import { firstLine } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";

const log = (...a) => console.log(new Date().toISOString(), `[desk restock ${CHAIN_KEY}]`, ...a);
const whole = (name, dflt, unit) => {
  const s = process.env[name] ?? String(dflt);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${name}=${JSON.stringify(s)} is not a number`);
  return BigInt(Math.round(Number(s) * unit));
};

async function main() {
  if (!cfg.test) { log("not a test network: the desk is a real market maker there, nothing to do"); return; }
  if (!USDC_MINT) { log("no vaults on this network yet"); return; }
  const min = { usdc: whole("DESK_MIN_USDC", 100_000, 1e6), stock: whole("DESK_MIN_STOCK", 200, 1e8) };
  const cap = { usdc: whole("DESK_DAY_MAX_USDC", 2_000_000, 1e6), stock: whole("DESK_DAY_MAX_STOCK", 4_000, 1e8) };
  const deskPub = keypairFrom(process.env.VAULT_DESK_KEY_FILE).publicKey, faucet = keypairFrom(process.env.FAUCET_KEYPAIR);
  const stateFile = process.env.RESTOCK_STATE;
  const day = new Date().toISOString().slice(0, 10);
  let state = { day, usdc: "0", stock: "0" };
  try { const s = JSON.parse(fs.readFileSync(stateFile, "utf8")); if (s.day === day) state = s; } catch {}
  const used = { usdc: BigInt(state.usdc), stock: BigInt(state.stock) };
  const usdcTp = await tokenProgramOf(USDC_MINT.toBase58());
  const lines = [], ixs = [];
  for (const [kind, mint, tp] of [["usdc", USDC_MINT, usdcTp], ...await Promise.all(POOLS.map(async (p) => ["stock", new PublicKey(p.mint), await tokenProgramOf(p.mint)]))]) {
    const ata = getAssociatedTokenAddressSync(mint, deskPub, false, tp), have = await balanceOf(ata);
    if (have >= min[kind]) continue;
    let want = 2n * min[kind] - have;
    const left = cap[kind] > used[kind] ? cap[kind] - used[kind] : 0n;
    if (want > left) { lines.push(`${kind} capped at today's ${cap[kind]} raw`); want = left; }
    if (want <= 0n) continue;
    const desk = { publicKey: deskPub, usdc: kind === "usdc" ? ata : null, stock: kind === "stock" ? ata : null, usdcMint: USDC_MINT, stockMint: mint, usdcTp, stockTp: tp };
    ixs.push(...await faucetIxs(desk, faucet, faucet.publicKey, kind === "usdc" ? want : 0n, kind === "stock" ? want : 0n));
    used[kind] += want;
    lines.push(`${kind} +${want} raw (had ${have})`);
  }
  if (!ixs.length) { log(`desk stocked${lines.length ? ` (${lines.join("; ")})` : ""}`); return; }
  const sig = await send(ixs, [faucet]);
  if (stateFile) { const tmp = `${stateFile}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify({ day, usdc: used.usdc.toString(), stock: used.stock.toString() })); fs.renameSync(tmp, stateFile); }
  log(`desk topped up: ${lines.join("; ")} (${sig})`);
  if (lines.some((l) => /capped/.test(l))) notify(`Vaults ${CHAIN_KEY}: the desk's top-ups reached today's cap`, `${lines.join("; ")}. Vault trades larger than the desk holds wait until tomorrow (DESK_DAY_MAX_*).`, `vault-desk-cap-${CHAIN_KEY}`, 1440);
}

main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => {
  log(`FAILED: ${firstLine(e).replace(/https?:\/\/\S+/g, "<url>")}`);
  notify(`Vaults ${CHAIN_KEY}: the desk cannot be restocked`, `${firstLine(e).replace(/https?:\/\/\S+/g, "<url>")}\nVault trades fail once the desk runs short.`, `vault-desk-restock-${CHAIN_KEY}`, 360);
  await notifyFlush(); process.exit(1);
});
