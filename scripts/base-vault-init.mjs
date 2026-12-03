// SharePot vaults on Base Sepolia: the one-off steps after the contracts are deployed (evm/script/DeployVaults.s.sol, which
// the lead runs: deploy/base-vault.md). Every step reads the chain first and is skipped when already done; nothing is
// sent without --yes (a dry run prints "would: …" for each step). Prints addresses, amounts and transaction hashes,
// never a key.
//
//   keys    --keeper-key F --desk-key F --seed-key F
//           makes each key file that does not exist yet (a fresh hex key, mode 600) and prints the addresses
//   config  --broadcast <forge run-latest.json> [--seed-key F] [--yes]
//           writes the deployed addresses into server/evm/chains.json (or EVM_CHAINS) for EVM_CHAIN: each live pool's
//           `pool`, `deployBlock` and `stockVault` (matched by its stock token), `usdc`, `stableVault`,
//           `vaultsDeployBlock`, and the seed address in `perpDemoWallets` (the pages label it as ours); the older
//           pools keep `retired: true`
//   setup   --admin-key F --keeper-key F --desk-key F --seed-key F [--yes]
//           1. each vault: the admin key accepts the admin role (DeployVaults proposes ADMIN, two steps)
//           2. each vault: keeper and desk are the given keys (configure 0 / 1)
//           3. turnover: the stable vault 10000 bps (its whole hedge in one gap), each stock vault 2500
//           4. each live pool: user lead 1200 s, vault list [stable, its stock vault], the stable vault as treasury,
//              listed in the stable vault
//           5. ETH for the keeper, the desk and the seed (from the admin key) up to KEEPER_ETH / DESK_ETH / SEED_ETH
//           6. the desk's USDC and each pool's stock up to DESK_USDC / DESK_STOCK whole tokens (public mints, sent by the
//              seed key)
//   seed    --seed-key F [--usdc 1000] [--yes]
//           the platform's seed deposit: $1,000 of test USDC (minted, public) in the stable vault and in each stock
//           vault, never withdrawn (a vault whose members all leave keeps a NAV, and a fall before its exits fill is
//           shared, as on Solana: fix review R-9). Done where the seed already has shares or a deposit waiting. Needs a
//           member window (not in a gap).
//   env: EVM_CHAIN (base-sepolia), EVM_RPC (or EVM_RPC_FILE), EVM_CHAINS (another chains.json; tests)
import fs from "node:fs";
import path from "node:path";
// viem lives with the server (server/node_modules)
const { generatePrivateKey, privateKeyToAccount } = await import(new URL("../server/node_modules/viem/_esm/accounts/index.js", import.meta.url));

if (!process.env.EVM_RPC && process.env.EVM_RPC_FILE) { const m = fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").match(/https?:\/\/\S+/); if (m) process.env.EVM_RPC = m[0]; }
const args = process.argv.slice(2), cmd = args[0];
const opt = (name, dflt = null) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt; };
const YES = args.includes("--yes");
const say = (...a) => console.log(...a);
const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const low = (a) => String(a).toLowerCase();

if (cmd === "keys") {
  for (const k of ["keeper-key", "desk-key", "seed-key"]) {
    const f = opt(k);
    if (!f) { say(`--${k} is required`); process.exit(2); }
    if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, generatePrivateKey() + "\n", { mode: 0o600 }); say(`${k}: made ${f}`); }
    const hex = fs.readFileSync(f, "utf8").trim().match(/^(0x)?([0-9a-fA-F]{64})$/);
    if (!hex) { say(`${k}: ${f} holds no hex key`); process.exit(2); }
    say(`${k}: ${privateKeyToAccount(`0x${hex[2]}`).address} (${f})`);
  }
  process.exit(0);
}

const { CHAIN_KEY, publicClient } = await import("../server/evm/chain.mjs");
const chainsFile = process.env.EVM_CHAINS ?? new URL("../server/evm/chains.json", import.meta.url).pathname;

if (cmd === "config") {
  const file = opt("broadcast");
  if (!file) { say("--broadcast <evm/broadcast/DeployVaults.s.sol/<chain id>/run-latest.json> is required"); process.exit(2); }
  const b = JSON.parse(fs.readFileSync(file, "utf8"));
  const created = (b.transactions ?? []).filter((t) => t.transactionType === "CREATE" && isAddr(t.contractAddress));
  const blockOf = (addr) => { const tx = created.find((t) => low(t.contractAddress) === low(addr)); const r = (b.receipts ?? []).find((x) => low(x.transactionHash) === low(tx?.hash)); return r ? Number(BigInt(r.blockNumber)) : null; };
  const stable = created.find((t) => t.contractName === "StableVault")?.contractAddress;
  const usdc = created.find((t) => t.contractName === "MockStock" && /USD/.test(JSON.stringify(t.arguments ?? [])))?.contractAddress ?? null;
  const pools = created.filter((t) => t.contractName === "SharePotPerp"), svs = created.filter((t) => t.contractName === "StockVault");
  if (!stable || !pools.length) { say("the broadcast file has no StableVault or no SharePotPerp"); process.exit(2); }
  const { perpAbi } = await import("../server/evm/perp.mjs");
  const { stableVaultAbi } = await import("../server/evm-vault/vchain.mjs");
  const usdcOnChain = await publicClient.readContract({ address: stable, abi: stableVaultAbi, functionName: "usdc" });
  if (usdc && low(usdc) !== low(usdcOnChain)) { say(`the stable vault's USDC ${usdcOnChain} is not the mock USDC ${usdc} of the broadcast`); process.exit(2); }
  const all = JSON.parse(fs.readFileSync(chainsFile, "utf8")), c = all[CHAIN_KEY];
  const lines = [];
  for (const p of pools) {
    const pool = p.contractAddress, token = await publicClient.readContract({ address: pool, abi: perpAbi, functionName: "token" });
    const vs = await publicClient.readContract({ address: pool, abi: perpAbi, functionName: "vaults" });
    const sv = vs.find((v) => svs.some((t) => low(t.contractAddress) === low(v)));
    const e = c.perps.find((x) => x.retired !== true && low(x.token) === low(token));
    if (!e) { say(`no live entry in chains.json ${CHAIN_KEY} for the pool ${pool} of token ${token}`); process.exit(2); }
    if (isAddr(e.pool) && low(e.pool) !== low(pool)) { say(`chains.json ${e.symbol} already has the pool ${e.pool}, not ${pool}: refusing to overwrite`); process.exit(2); }
    Object.assign(e, { pool, deployBlock: blockOf(pool) ?? 0, stockVault: sv ?? "" });
    lines.push(`${e.symbol}: pool ${pool} (block ${e.deployBlock}), stock vault ${sv}`);
  }
  for (const e of c.perps) if (e.retired !== true && !isAddr(e.pool)) { say(`chains.json ${e.symbol} is still a placeholder (not in this broadcast)`); process.exit(2); }
  Object.assign(c, { usdc: usdcOnChain, stableVault: stable, vaultsDeployBlock: blockOf(stable) ?? 0 });
  lines.push(`usdc ${usdcOnChain}, stable vault ${stable} (block ${c.vaultsDeployBlock})`);
  const seedF = opt("seed-key");
  if (seedF) {
    const seed = privateKeyToAccount(fs.readFileSync(seedF, "utf8").trim().replace(/^(0x)?/, "0x")).address;
    c.perpDemoWallets = [...new Set([...(c.perpDemoWallets ?? []), seed])];
    lines.push(`seed ${seed} in perpDemoWallets`);
  }
  for (const l of lines) say(`${YES ? "set" : "would set"}: ${l}`);
  if (YES) { const tmp = `${chainsFile}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n"); fs.renameSync(tmp, chainsFile); say(`written: ${chainsFile} (${CHAIN_KEY}); review the diff and commit it`); }
  else say("dry run: nothing written (add --yes)");
  process.exit(0);
}

const { POOLS, perpAbi } = await import("../server/evm/perp.mjs");
const V = await import("../server/evm-vault/vchain.mjs");
const { STABLE_VAULT, USDC, VAULT_POOLS, VAULTS_ON, stableVaultAbi, stockVaultAbi, tokenAbi, walletFrom, send, revertReason } = V;
if (!VAULTS_ON || !VAULT_POOLS.length) { say(`chains.json ${CHAIN_KEY} has no vaults yet (usdc, stableVault, the pools' stockVault): run "config" first`); process.exit(2); }
const read = (address, abi, functionName, a = []) => publicClient.readContract({ address, abi, functionName, args: a });
const keyOf = (name) => { const f = opt(name); if (!f) { say(`--${name} is required`); process.exit(2); } return walletFrom(f); };
let sent = 0, would = 0, failed = 0;
/** One step: `isDone` (read) → done; else `act` (with --yes) → sent, or would. */
async function step(label, isDone, act) {
  try {
    if (await isDone()) { say(`done: ${label}`); return; }
    if (!YES) { would++; say(`would: ${label}`); return; }
    const h = await act();
    sent++; say(`sent: ${label}${h ? ` (${h})` : ""}`);
  } catch (e) { failed++; say(`FAILED: ${label}: ${revertReason(e)}`); }
}
const vaults = [{ kind: "stable", address: STABLE_VAULT, abi: stableVaultAbi, label: "stable vault" }, ...VAULT_POOLS.map((p) => ({ kind: "stock", address: p.stockVault, abi: stockVaultAbi, label: `${p.symbol} stock vault`, pool: p }))];

if (cmd === "setup") {
  const admin = keyOf("admin-key"), keeper = keyOf("keeper-key"), desk = keyOf("desk-key"), seed = keyOf("seed-key");
  if (low(keeper.address) === low(desk.address)) { say("the keeper and the desk must be two keys"); process.exit(2); }
  say(`${YES ? "setup" : "dry run (nothing is sent; add --yes)"} on ${CHAIN_KEY}: admin ${admin.address}, keeper ${keeper.address}, desk ${desk.address}, seed ${seed.address}`);
  for (const v of vaults) {
    await step(`${v.label} ${v.address}: admin ${admin.address}`, async () => low(await read(v.address, v.abi, "admin")) === low(admin.address), async () => {
      if (low(await read(v.address, v.abi, "pendingAdmin")) !== low(admin.address)) throw new Error(`the admin key is neither the admin nor the proposed admin of ${v.address} (DeployVaults with ADMIN=${admin.address})`);
      return send(admin, v.address, v.abi, "acceptAdmin", []);
    });
    await step(`${v.label}: keeper ${keeper.address}`, async () => low(await read(v.address, v.abi, "keeper")) === low(keeper.address), () => send(admin, v.address, v.abi, "configure", [0, BigInt(keeper.address)]));
    await step(`${v.label}: desk ${desk.address}`, async () => low(await read(v.address, v.abi, "desk")) === low(desk.address), () => send(admin, v.address, v.abi, "configure", [1, BigInt(desk.address)]));
    const bps = v.kind === "stable" ? 10_000 : 2_500;
    await step(`${v.label}: turnover ${bps} bps`, async () => Number(await read(v.address, v.abi, "turnoverBps")) === bps, () => send(admin, v.address, v.abi, "configure", [8, BigInt(bps)]));
  }
  const listed = await Promise.all([...Array(Number(await read(STABLE_VAULT, stableVaultAbi, "poolCount"))).keys()].map((i) => read(STABLE_VAULT, stableVaultAbi, "poolAt", [BigInt(i)])));
  for (const p of VAULT_POOLS) {
    const lead = Number(process.env.USER_LEAD_SECS ?? 1200);
    await step(`${p.symbol} pool ${p.address}: admin ${admin.address}`, async () => low(await read(p.address, perpAbi, "admin")) === low(admin.address), async () => { throw new Error(`the pool's admin is ${await read(p.address, perpAbi, "admin")} (DeployVaults with ADMIN hands it over at once)`); });
    await step(`${p.symbol} pool: user lead ${lead} s`, async () => Number(await read(p.address, perpAbi, "userLeadSecs")) === lead, () => send(admin, p.address, perpAbi, "setUserLead", [BigInt(lead)]));
    await step(`${p.symbol} pool: vaults [stable, its stock vault]`, async () => { const vs = (await read(p.address, perpAbi, "vaults")).map(low); return vs.length === 2 && vs[0] === low(STABLE_VAULT) && vs[1] === low(p.stockVault); },
      () => send(admin, p.address, perpAbi, "setVaults", [[STABLE_VAULT, p.stockVault]]));
    await step(`${p.symbol} pool: treasury = the stable vault`, async () => low(await read(p.address, perpAbi, "treasury")) === low(STABLE_VAULT), () => send(admin, p.address, perpAbi, "setTreasury", [STABLE_VAULT]));
    await step(`${p.symbol} pool: listed in the stable vault`, async () => listed.some((x) => low(x.perp) === low(p.address)), () => send(admin, STABLE_VAULT, stableVaultAbi, "addPool", [p.address, 10n ** 8n]));
    await step(`${p.symbol} stock vault: on this pool`, async () => low(await read(p.stockVault, stockVaultAbi, "perp")) === low(p.address), async () => { throw new Error(`${p.stockVault} is another pool's stock vault`); });
  }
  const eth = (name, dflt) => BigInt(Math.round(Number(process.env[name] ?? dflt) * 1e18));
  for (const [who, w, target] of [["keeper", keeper, eth("KEEPER_ETH", 0.05)], ["desk", desk, eth("DESK_ETH", 0.05)], ["seed", seed, eth("SEED_ETH", 0.03)]]) {
    await step(`${who} ${w.address}: ETH ≥ ${Number(target) / 1e18}`, async () => (await publicClient.getBalance({ address: w.address })) >= target / 2n, async () => {
      const have = await publicClient.getBalance({ address: w.address });
      const h = await admin.client.sendTransaction({ account: admin.account, to: w.address, value: target - have });
      await publicClient.waitForTransactionReceipt({ hash: h }); return h;
    });
  }
  const mintTo = async (token, to, amount) => {
    const cap = await read(token, tokenAbi, "mintCap").catch(() => 0n);
    let left = amount, last = null;
    while (left > 0n) { const n = cap > 0n && left > cap ? cap : left; last = await send(seed, token, tokenAbi, "mint", [to, n]); left -= n; }
    return last;
  };
  const deskUsdc = BigInt(process.env.DESK_USDC ?? 1_000_000) * 10n ** 6n, deskStock = BigInt(process.env.DESK_STOCK ?? 1_000) * 10n ** 8n;
  await step(`desk: ${deskUsdc / 10n ** 6n} test USDC`, async () => (await read(USDC, tokenAbi, "balanceOf", [desk.address])) >= deskUsdc / 2n, async () => mintTo(USDC, desk.address, deskUsdc - (await read(USDC, tokenAbi, "balanceOf", [desk.address]))));
  for (const p of VAULT_POOLS) await step(`desk: ${deskStock / 10n ** 8n} ${p.tokenSymbol}`, async () => (await read(p.token, tokenAbi, "balanceOf", [desk.address])) >= deskStock / 2n, async () => mintTo(p.token, desk.address, deskStock - (await read(p.token, tokenAbi, "balanceOf", [desk.address]))));
} else if (cmd === "seed") {
  const seed = keyOf("seed-key"), usd = BigInt(opt("usdc", "1000")) * 10n ** 6n;
  say(`${YES ? "seed" : "dry run (nothing is sent; add --yes)"} on ${CHAIN_KEY}: ${usd / 10n ** 6n} test USDC from ${seed.address} into each vault`);
  for (const v of vaults) {
    await step(`${v.label} ${v.address}: the seed's $${usd / 10n ** 6n}`, async () => { const m = await read(v.address, v.abi, "member", [seed.address]); return m.shares > 0n || m.depKey > 0n; }, async () => {
      const have = await read(USDC, tokenAbi, "balanceOf", [seed.address]);
      if (have < usd) await send(seed, USDC, tokenAbi, "mint", [seed.address, usd - have]);
      if ((await read(USDC, tokenAbi, "allowance", [seed.address, v.address])) < usd) await send(seed, USDC, tokenAbi, "approve", [v.address, usd]);
      return send(seed, v.address, v.abi, "deposit", [usd, 0n]);
    });
  }
} else { say("usage: base-vault-init.mjs keys|config|setup|seed … (see the header)"); process.exit(2); }
say(JSON.stringify({ result: failed ? "failed" : sent ? "sent" : would ? "dry-run" : "nothing-to-do", sent, would, failed }));
process.exit(failed ? 1 : 0);
