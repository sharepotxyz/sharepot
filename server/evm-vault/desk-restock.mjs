// The Base vault desk's top-ups on the Tokyo host, run by ROOT after each keeper run (scripts/base-vault-keeper-cron.sh),
// as the Solana desk's (server/solana-vault/desk-restock.mjs). Whenever the desk holds less than DESK_MIN_USDC of the
// mock USDC or DESK_MIN_STOCK of a live pool's mock stock it is topped up to twice that, at most DESK_DAY_MAX_USDC /
// DESK_DAY_MAX_STOCK a UTC day per token (RESTOCK_STATE). On Base Sepolia both are public-mint tokens with a cap per
// call (the mock USDC: 1,000,000 a call, evm/script/DeployVaults.s.sol; the mock stocks: 10,000 a call — their owner,
// the deployer, only sets that cap and never needs to sign here), so the top-up is `mint(desk, …)` in as many calls as
// the cap needs, sent from RESTOCK_KEY_FILE (a key of ours that pays the gas: the platform seed key; never the
// deployer's, never anything the keeper user holds). It reads nothing the keeper wrote. It also reports the keeper's
// and the desk's ETH (it does not send ETH: an alert asks a human). Test networks only. Prints one line; never a key.
//   env: EVM_CHAIN, EVM_RPC / EVM_RPC_FILE, RESTOCK_KEY_FILE, VAULT_DESK_KEY_FILE (only its address is used),
//        RESTOCK_STATE, DESK_MIN_USDC (100000), DESK_MIN_STOCK (200), DESK_DAY_MAX_USDC (2000000), DESK_DAY_MAX_STOCK (4000)
import fs from "node:fs";
if (!process.env.EVM_RPC && process.env.EVM_RPC_FILE) { const m = fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").match(/https?:\/\/\S+/); if (m) process.env.EVM_RPC = m[0]; }
const { chainCfg, CHAIN_KEY, publicClient } = await import("../evm/chain.mjs");
const { USDC, VAULT_POOLS, VAULTS_ON, tokenAbi, walletFrom, send, balanceOf } = await import("./vchain.mjs");
const { firstLine, withRetry } = await import("../retry.mjs");
const { notify, notifyFlush } = await import("../notify.mjs");

const log = (...a) => console.log(new Date().toISOString(), `[desk restock ${CHAIN_KEY}]`, ...a);
const whole = (name, dflt, unit) => {
  const s = process.env[name] ?? String(dflt);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${name}=${JSON.stringify(s)} is not a number`);
  return BigInt(Math.round(Number(s) * unit));
};

async function main() {
  if (!chainCfg.test) { log("not a test network: the desk is a real market maker there, nothing to do"); return; }
  if (!VAULTS_ON || !VAULT_POOLS.length) { log("no vaults on this chain yet"); return; }
  const min = { usdc: whole("DESK_MIN_USDC", 100_000, 1e6), stock: whole("DESK_MIN_STOCK", 200, 1e8) };
  const cap = { usdc: whole("DESK_DAY_MAX_USDC", 2_000_000, 1e6), stock: whole("DESK_DAY_MAX_STOCK", 4_000, 1e8) };
  const deskAddr = walletFrom(process.env.VAULT_DESK_KEY_FILE).address, me = walletFrom(process.env.RESTOCK_KEY_FILE);
  const stateFile = process.env.RESTOCK_STATE;
  const day = new Date().toISOString().slice(0, 10);
  let state = { day, used: {} };
  try { const s = JSON.parse(fs.readFileSync(stateFile, "utf8")); if (s.day === day && s.used) state = s; } catch {}
  const lines = [];
  for (const [kind, token, sym] of [["usdc", USDC, "USDC"], ...VAULT_POOLS.map((p) => ["stock", p.token, p.tokenSymbol])]) {
    const k = token.toLowerCase(), have = await balanceOf(token, deskAddr);
    if (have >= min[kind]) continue;
    let want = 2n * min[kind] - have;
    const used = BigInt(state.used[k] ?? 0), left = cap[kind] > used ? cap[kind] - used : 0n;
    if (want > left) { lines.push(`${sym} capped at today's ${cap[kind]} raw`); want = left; }
    if (want <= 0n) continue;
    const perCall = await withRetry(() => publicClient.readContract({ address: token, abi: tokenAbi, functionName: "mintCap" }), 4, "mintCap").catch(() => 0n);
    let sent = 0n;
    while (sent < want) {
      const n = perCall > 0n && want - sent > perCall ? perCall : want - sent;
      await send(me, token, tokenAbi, "mint", [deskAddr, n]);
      sent += n;
      state.used[k] = (BigInt(state.used[k] ?? 0) + n).toString();
      if (stateFile) { const tmp = `${stateFile}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, stateFile); }
    }
    lines.push(`${sym} +${sent} raw (had ${have})`);
  }
  log(lines.length ? `desk topped up: ${lines.join("; ")}` : "desk stocked");
  if (lines.some((l) => /capped/.test(l))) notify(`Vaults ${CHAIN_KEY}: the desk's top-ups reached today's cap`, `${lines.join("; ")}. Vault trades larger than the desk holds wait until tomorrow (DESK_DAY_MAX_*).`, `vault-desk-cap-${CHAIN_KEY}`, 1440);
  const eth = Number(await publicClient.getBalance({ address: me.address })) / 1e18;
  if (eth < 0.002) notify(`Vaults ${CHAIN_KEY}: the desk's restock key is low on ETH`, `${me.address} has ${eth.toFixed(5)} ETH; it pays the desk's top-ups (mint calls). Send it Base Sepolia ETH.`, `vault-desk-restock-eth-${CHAIN_KEY}`, 1440);
}

main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => {
  log(`FAILED: ${firstLine(e).replace(/https?:\/\/\S+/g, "<url>")}`);
  notify(`Vaults ${CHAIN_KEY}: the desk cannot be restocked`, `${firstLine(e).replace(/https?:\/\/\S+/g, "<url>")}\nVault trades fail once the desk runs short.`, `vault-desk-restock-${CHAIN_KEY}`, 360);
  await notifyFlush(); process.exit(1);
});
