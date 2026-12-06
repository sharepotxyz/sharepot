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
//   setup   --admin-key F --keeper-key F --desk-key F --seed-key F [--treasury ADDRESS] [--yes]
//           1. each vault: the admin key accepts the admin role (DeployVaults proposes ADMIN, two steps)
//           2. each vault: keeper and desk are the given keys (configure 0 / 1)
//           3. turnover: the stable vault 10000 bps (its whole hedge in one gap), each stock vault 2500
//           4. each live pool: user lead 1200 s, vault list [stable, its stock vault] (that is what makes the vaults'
//              entries and exits fee-free), the treasury = --treasury <address> (the platform's fee account; without it
//              the pool's treasury is left as DeployVaults set it: TREASURY),
//              listed in the stable vault
//           5. ETH for the keeper, the desk and the seed (from the admin key) up to KEEPER_ETH / DESK_ETH / SEED_ETH
//           6. the desk's USDC and each pool's stock up to DESK_USDC / DESK_STOCK whole tokens (public mints, sent by the
//              seed key)
//   keystore --key F --out F --password-file F
//           an encrypted keystore (Web3 secret storage v3: scrypt, aes-128-ctr) of the hex key in F, for forge's
//           --keystore/--password-file: no key on any command line, where every local user could read it from /proc
//           (audit 2026-12-03 whitebox-app #2). The password file is made (random, 600) when it does not exist.
//   retire-treasury --treasury-key F [--yes]
//           the old pools' treasury (the deployer) leaves the retired pools: asks to exit every share it holds there
//           (its fee shares), and on a later run (after the close) withdraws the exits that filled. Last, after the
//           users: their exit fees become new treasury shares (deploy/base-vault.md)
//   close ack|reject SYM --vault stable|stock --admin-key F [--yes]
//           a close the vaults' guard holds (evm/VAULT-SPEC.md §3b; the keeper's alert names it): `ack` = the admin prices
//           it anyway (a real move over 25 %, or a pool whose dispute window is below the floor), `reject` = never at this
//           close (the admin, or the pool's guardian's key)
//   unstick --key F --nonce N --max-fee-gwei G [--yes]
//           a transaction of that key stuck unmined at nonce N, which the keeper no longer outbids (its alert "a stuck
//           transaction needs a human"): replaced by a 0-ETH transfer to the key itself at N, G gwei a gas (tip
//           included); the keeper sees the nonce used on its next run and sends again what is still needed
//   seed    --seed-key F [--usdc 1000] [--yes]
//           the platform's seed deposit: $1,000 of test USDC (minted, public) in the stable vault and in each stock
//           vault, never withdrawn (a vault whose members all leave keeps a NAV, and a fall before its exits fill is
//           shared, as on Solana: fix review R-9). Done where the seed already has shares or a deposit waiting. Needs a
//           member window (not in a gap).
//   seed    --top-up --vault stable|SYM --usdc N [--stock T] --seed-key F [--yes]
//           the platform's seed adds to ONE vault (2026-12-06, proposal 3: room for the vaults to fill the thin side):
//           N test USDC and, into a stock vault, T stock tokens too (its half/half without a desk trade), minted (public
//           mints, in mintCap-sized calls), approved and deposited as any member's deposit: priced at the close its
//           request joins (before the user deadline, 20 min before the bell: that day's close; in the gap: the next
//           one), usable by the keeper from the gap after that close. Prints that close, the deadline, what the vault
//           will have after it and the room that gives. Done (nothing sent) while a deposit of the seed's waits for that
//           same close — a second run never adds twice; FAILED while an earlier one is not priced yet (the contract
//           refuses a deposit for another close then: PendingOtherDay). The seed's wallet is in perpDemoWallets: the
//           pages label its shares as the platform's.
//   env: EVM_CHAIN (base-sepolia), EVM_RPC (or EVM_RPC_FILE), EVM_CHAINS (another chains.json; tests)
import fs from "node:fs";
import path from "node:path";
// viem lives with the server (server/node_modules)
const { generatePrivateKey, privateKeyToAccount } = await import(new URL("../server/node_modules/viem/_esm/accounts/index.js", import.meta.url));

if (!process.env.EVM_RPC && process.env.EVM_RPC_FILE && fs.existsSync(process.env.EVM_RPC_FILE)) { const m = fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").match(/https?:\/\/\S+/); if (m) process.env.EVM_RPC = m[0]; }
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

const hexOf = (f) => { const raw = fs.readFileSync(f, "utf8").trim(); const m = raw.match(/^(0x)?([0-9a-fA-F]{64})$/) ?? raw.match(/=\s*(0x)([0-9a-fA-F]{64})\b/); if (!m) { say(`${f} holds no hex private key`); process.exit(2); } return `0x${m[2]}`; };
if (cmd === "keystore") {
  const keyF = opt("key"), out = opt("out"), passF = opt("password-file");
  if (!keyF || !out || !passF) { say("keystore --key F --out F --password-file F"); process.exit(2); }
  const crypto = await import("node:crypto");
  const { keccak256 } = await import(new URL("../server/node_modules/viem/_esm/index.js", import.meta.url));
  const pk = hexOf(keyF), address = privateKeyToAccount(pk).address;
  if (!fs.existsSync(passF)) { fs.mkdirSync(path.dirname(passF), { recursive: true }); fs.writeFileSync(passF, crypto.randomBytes(32).toString("hex"), { mode: 0o600 }); say(`password file: made ${passF}`); }
  const password = fs.readFileSync(passF, "utf8").trim();
  const salt = crypto.randomBytes(32), iv = crypto.randomBytes(16), n = 131_072, r = 8, p = 1;
  const dk = crypto.scryptSync(Buffer.from(password, "utf8"), salt, 32, { N: n, r, p, maxmem: 512 * 1024 * 1024 });
  const c = crypto.createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ct = Buffer.concat([c.update(Buffer.from(pk.slice(2), "hex")), c.final()]);
  const ks = { version: 3, id: crypto.randomUUID(), address: address.slice(2).toLowerCase(), crypto: { cipher: "aes-128-ctr", cipherparams: { iv: iv.toString("hex") }, ciphertext: ct.toString("hex"),
    kdf: "scrypt", kdfparams: { dklen: 32, n, p, r, salt: salt.toString("hex") }, mac: keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2) } };
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(ks), { mode: 0o600 });
  say(`keystore: ${out} for ${address} (forge script … --keystore ${out} --password-file ${passF} --sender ${address})`);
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
if (cmd === "retire-treasury") {
  const me = V.walletFrom(opt("treasury-key") ?? (say("--treasury-key is required"), process.exit(2)));
  const rd = (address, fn, a = []) => publicClient.readContract({ address, abi: perpAbi, functionName: fn, args: a });
  let sent = 0, would = 0, failed = 0;
  say(`${YES ? "retire-treasury" : "dry run (nothing is sent; add --yes)"} on ${CHAIN_KEY}: ${me.address} leaves the retired pools`);
  for (const pool of POOLS.filter((p) => p.retired)) {
    if (low(await rd(pool.address, "treasury")) !== low(me.address)) { say(`skip: ${pool.label} ${pool.address}: its treasury is not ${me.address}`); continue; }
    const [n, ls, lsch] = await Promise.all([rd(pool.address, "tierCount"), rd(pool.address, "lastSettled"), rd(pool.address, "lastScheduled")]);
    const ep = async (d) => { const e = await rd(pool.address, "epochs", [BigInt(d)]); return { state: Number(e[1]), rolledTo: Number(e[5]) }; };
    for (let i = 0; i < Number(n); i++) {
      // the exits it asked for that have filled: withdrawn (claim pays the treasury itself)
      for (let d = Math.max(1, Number(ls) - 40); d <= Number(lsch); d++) {
        const r = await rd(pool.address, "requests", [me.address, BigInt(d), i]);
        if (r[1] === 0n) continue;
        const filled = (await V.filledOn(d, ep)) != null;
        const label = `${pool.label} tier ${i}: withdraw the exit of day ${d} (${r[1]} shares)`;
        if (!filled) { say(`waits: ${label}: its close has not settled yet (run again after it)`); continue; }
        if (!YES) { would++; say(`would: ${label}`); continue; }
        try { say(`sent: ${label} (${await V.send(me, pool.address, perpAbi, "claim", [me.address, BigInt(d), i])})`); sent++; } catch (e) { failed++; say(`FAILED: ${label}: ${V.revertReason(e)}`); }
      }
      const sh = await rd(pool.address, "sharesOf", [me.address, i]);
      if (sh === 0n) { say(`done: ${pool.label} tier ${i}: no shares left`); continue; }
      const label = `${pool.label} tier ${i}: ask to exit all ${sh} shares at the next close`;
      if (!YES) { would++; say(`would: ${label}`); continue; }
      try { say(`sent: ${label} (${await V.send(me, pool.address, perpAbi, "requestRedeem", [i, sh])})`); sent++; } catch (e) { failed++; say(`FAILED: ${label}: ${V.revertReason(e)}`); }
    }
  }
  say(JSON.stringify({ result: failed ? "failed" : sent ? "sent" : would ? "dry-run" : "nothing-to-do", sent, would, failed }));
  process.exit(failed ? 1 : 0);
}
if (cmd === "unstick") {
  // a transaction of the keeper or the desk stuck unmined at a nonce the keeper no longer outbids (its alert "needs a
  // human"): a 0-ETH transfer to the key itself at that nonce, at the fee given (gwei a gas, tip included)
  const me = V.walletFrom(opt("key") ?? (say("--key is required"), process.exit(2)));
  const nonce = Number(opt("nonce")), gwei = Number(opt("max-fee-gwei"));
  if (!Number.isInteger(nonce) || nonce < 0 || !(gwei > 0 && gwei <= 10_000)) { say("usage: unstick --key F --nonce N --max-fee-gwei G [--yes]"); process.exit(2); }
  const [mined, pending, bal] = await Promise.all([publicClient.getTransactionCount({ address: me.address, blockTag: "latest" }), publicClient.getTransactionCount({ address: me.address, blockTag: "pending" }), publicClient.getBalance({ address: me.address })]);
  if (mined > nonce) { say(`done: ${me.address} nonce ${nonce} is already used (mined nonce ${mined}); the keeper sees it on its next run`); process.exit(0); }
  if (mined < nonce) { say(`${me.address}: nonce ${mined} is not mined yet either: unstick that one first (--nonce ${mined})`); process.exit(2); }
  const fee = BigInt(Math.round(gwei * 1e9)), cost = fee * 21_000n;
  const label = `cancel ${me.address} nonce ${nonce} (pending up to ${pending}) at ${gwei} gwei a gas, at most ${Number(cost) / 1e18} ETH of its ${Number(bal) / 1e18}`;
  if (cost > bal) { say(`FAILED: ${label}: the key has not that much ETH (send it some first)`); process.exit(1); }
  if (!YES) { say(`would: ${label}`); say(JSON.stringify({ result: "dry-run", would: 1 })); process.exit(0); }
  try {
    const hash = await me.client.sendTransaction({ account: me.account, to: me.address, value: 0n, gas: 21_000n, nonce, maxFeePerGas: fee, maxPriorityFeePerGas: fee });
    say(`sent: ${label} (${hash})`);
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 }).catch(() => null);
    say(r ? `mined in block ${r.blockNumber}` : "not mined within 2 min: run again with a higher --max-fee-gwei (each must be 10 % over the last)");
    process.exit(r ? 0 : 1);
  } catch (e) { say(`FAILED: ${label}: ${V.revertReason(e)}`); process.exit(1); }
}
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
// the pool's two-step admin hand-over (pendingAdmin / acceptAdmin; a pool without it simply has no pending admin)
const POOL_ADMIN_ABI = [...perpAbi.filter((x) => x.type === "error"), { type: "function", name: "pendingAdmin", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }, { type: "function", name: "acceptAdmin", stateMutability: "nonpayable", inputs: [], outputs: [] }];
const vaults = [{ kind: "stable", address: STABLE_VAULT, abi: stableVaultAbi, label: "stable vault" }, ...VAULT_POOLS.map((p) => ({ kind: "stock", address: p.stockVault, abi: stockVaultAbi, label: `${p.symbol} stock vault`, pool: p }))];

if (cmd === "setup") {
  const TREASURY_TO = opt("treasury");
  if (TREASURY_TO && !isAddr(TREASURY_TO)) { say(`--treasury ${TREASURY_TO} is not an address`); process.exit(2); }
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
    // the close guard's settings (§3b): 25 % move, held a day after the proposal, a dispute floor of an hour
    for (const [setting, name, want] of [[9, "maxMoveBps", 2_500], [10, "closeDelaySecs", 86_400], [11, "minDisputeSecs", 3_600]])
      await step(`${v.label}: ${name} ${want}`, async () => Number(await read(v.address, v.abi, name)) === want, () => send(admin, v.address, v.abi, "configure", [setting, BigInt(want)]));
  }
  const listed = await Promise.all([...Array(Number(await read(STABLE_VAULT, stableVaultAbi, "poolCount"))).keys()].map((i) => read(STABLE_VAULT, stableVaultAbi, "poolAt", [BigInt(i)])));
  for (const p of VAULT_POOLS) {
    const lead = Number(process.env.USER_LEAD_SECS ?? 1200);
    // the pool's admin: ADMIN takes it with acceptAdmin when the hand-over is two steps (the pool proposes it)
    await step(`${p.symbol} pool ${p.address}: admin ${admin.address}`, async () => low(await read(p.address, perpAbi, "admin")) === low(admin.address), async () => {
      const pending = await read(p.address, POOL_ADMIN_ABI, "pendingAdmin").catch(() => null);
      if (!pending || low(pending) !== low(admin.address)) throw new Error(`the pool's admin is ${await read(p.address, perpAbi, "admin")} and it does not propose ${admin.address} (DeployVaults with ADMIN=${admin.address})`);
      return send(admin, p.address, POOL_ADMIN_ABI, "acceptAdmin", []);
    });
    await step(`${p.symbol} pool: user lead ${lead} s`, async () => Number(await read(p.address, perpAbi, "userLeadSecs")) === lead, () => send(admin, p.address, perpAbi, "setUserLead", [BigInt(lead)]));
    await step(`${p.symbol} pool: vaults [stable, its stock vault]`, async () => { const vs = (await read(p.address, perpAbi, "vaults")).map(low); return vs.length === 2 && vs[0] === low(STABLE_VAULT) && vs[1] === low(p.stockVault); },
      () => send(admin, p.address, perpAbi, "setVaults", [[STABLE_VAULT, p.stockVault]]));
    if (TREASURY_TO) await step(`${p.symbol} pool: treasury = ${TREASURY_TO} (the platform's fee account)`, async () => low(await read(p.address, perpAbi, "treasury")) === low(TREASURY_TO), () => send(admin, p.address, perpAbi, "setTreasury", [TREASURY_TO]));
    else say(`${p.symbol} pool: treasury ${await read(p.address, perpAbi, "treasury")} (unchanged: no --treasury)`);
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
} else if (cmd === "close") {
  const action = args[1], sym = String(args[2] ?? "").toUpperCase(), which = opt("vault");
  if (!["ack", "reject"].includes(action) || !sym || !["stable", "stock"].includes(which)) { say("usage: close ack|reject SYM --vault stable|stock --admin-key F [--yes]"); process.exit(2); }
  const me = keyOf("admin-key"), pool = VAULT_POOLS.find((p) => p.symbol === sym) ?? POOLS.find((p) => p.symbol === sym && !p.retired);
  if (!pool) { say(`no live pool ${sym} in chains.json ${CHAIN_KEY}`); process.exit(2); }
  const vault = which === "stable" ? STABLE_VAULT : pool.stockVault, abi = which === "stable" ? stableVaultAbi : stockVaultAbi;
  // the close the vault acks or rejects: the pool's last settled day, skips after it or not (the contract's)
  const [last, skips, g] = await Promise.all([publicClient.readContract({ address: pool.address, abi: perpAbi, functionName: "lastSettled" }), publicClient.readContract({ address: pool.address, abi: perpAbi, functionName: "skipRun" }), read(vault, abi, "guard", [pool.address])]);
  const ls = last - skips;
  const e = await publicClient.readContract({ address: pool.address, abi: perpAbi, functionName: "epochs", args: [ls] });
  say(`${which} vault ${vault}, pool ${sym} ${pool.address}: day ${ls} settled at ${Number(e[3]) / 1e8} (proposed ${new Date(Number(e[2]) * 1000).toISOString()}); the vault's reference ${Number(g.ref) / 1e8} (day ${g.refDay}), acked day ${g.acked}, rejected day ${g.rejected}`);
  await step(`${action === "ack" ? "ackClose: price" : "rejectClose: never price"} day ${ls}'s close in the ${which} vault`, async () => (action === "ack" ? g.acked === ls && g.rejected !== ls : g.rejected === ls),
    () => send(me, vault, abi, action === "ack" ? "ackClose" : "rejectClose", which === "stable" ? [pool.address] : []));
} else if (cmd === "seed" && args.includes("--top-up")) {
  // one vault, N more (see the header): the stable vault or a live pool's stock vault
  const which = String(opt("vault") ?? ""), v = which === "stable" ? vaults[0] : vaults.find((x) => x.kind === "stock" && x.pool.symbol === which.toUpperCase());
  const usage = `usage: seed --top-up --vault stable|${VAULT_POOLS.map((p) => p.symbol).join("|")} --usdc N [--stock T] --seed-key F [--yes]`;
  if (!v) { say(`${which ? `no vault "${which}" on ${CHAIN_KEY}` : "--vault is required"}; ${usage}`); process.exit(2); }
  const stockTok = v.kind === "stock" ? v.pool.token : null;
  const sDec = stockTok ? Number(await read(stockTok, tokenAbi, "decimals")) : 8;
  // a plain decimal with at most `dec` decimals → raw units (null when it is not one)
  const rawOf = (x, dec) => { const m = String(x ?? "").match(/^(\d{1,15})(?:\.(\d+))?$/); if (!m || (m[2] ?? "").length > dec) return null; return BigInt(m[1]) * 10n ** BigInt(dec) + BigInt((m[2] ?? "").padEnd(dec, "0") || "0"); };
  const usd = rawOf(opt("usdc", "0"), 6), stk = rawOf(opt("stock", "0"), sDec);
  if (usd == null || stk == null || (usd === 0n && stk === 0n)) { say(`--usdc (whole dollars, up to 6 decimals) and/or --stock (tokens) must be a positive amount; ${usage}`); process.exit(2); }
  if (stk > 0n && v.kind !== "stock") { say("--stock goes into a stock vault only (the stable vault takes USDC)"); process.exit(2); }
  const seed = keyOf("seed-key");
  const fmtU = (raw) => `$${(Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`, fmtS = (raw) => `${(Number(raw) / 10 ** sDec).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${v.pool?.tokenSymbol ?? ""}`;
  const what = `${fmtU(usd)}${stk > 0n ? ` + ${fmtS(stk)}` : ""}`;
  say(`${YES ? "seed top-up" : "dry run (nothing is sent; add --yes)"} on ${CHAIN_KEY}: ${what} from the seed ${seed.address} (the platform's, labelled ours) into the ${v.label} ${v.address}`);
  // the close it is priced at: the request's key, or the latest open key when that is later (a request joins it)
  const reqKey = v.kind === "stable" ? await read(STABLE_VAULT, stableVaultAbi, "requestSession") : await read(v.address, stockVaultAbi, "requestDay");
  const open = await read(v.address, v.abi, "openKeys"), key = open.length && open[open.length - 1] > reqKey ? open[open.length - 1] : reqKey;
  const pool = v.kind === "stock" ? v.pool : VAULT_POOLS[0];
  const lead = Number(await read(pool.address, perpAbi, "userLeadSecs"));
  const cutoff = v.kind === "stable" ? Number(key) : Number((await read(pool.address, perpAbi, "epochs", [key]))[0]);
  const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  say(`priced at the close of ${iso(cutoff)} (${v.kind === "stable" ? "session" : `${v.pool.symbol} day`} ${key}); a request after ${iso(cutoff - lead)} joins the next close; the keeper can use it from the gap after that close has settled and the vault has priced it`);
  // what the vault has after it, and the room that gives (stock vault: half its NAV in Long 2x, 1x; stable: its NAV less
  // the 1 % reserve, across every pool)
  const [navNow, paused, capUsd, lastNav, pendU] = await Promise.all(["navNow", "paused", "capUsd", "lastNav", "pendingUsdc"].map((f) => read(v.address, v.abi, f)));
  const value = await read(pool.address, perpAbi, "lastValue");
  const addUsd = usd + (stk > 0n ? await read(v.address, stockVaultAbi, "usdOf", [stk, value, false]) : 0n), navAfter = navNow + addUsd;
  if (v.kind === "stock") {
    // half its NAV in stock, as many tokens at the pool's last close (USD per token = value / valueScale)
    const scale = await read(v.address, stockVaultAbi, "valueScale"), room = value > 0n ? ((navAfter / 2n) * scale * 10n ** BigInt(sDec)) / (value * 10n ** 6n) : 0n;
    say(`the vault: NAV ${fmtU(navNow)} now, ≈ ${fmtU(navAfter)} after that close: room for ≈ ${fmtS(room)} in Long 2x (its stock half, 1x) at the last close's ${fmtU((value * 10n ** 6n) / scale)} a token`);
  } else say(`the vault: NAV ${fmtU(navNow)} now, ≈ ${fmtU(navAfter)} after that close: room for ≈ ${fmtU((navAfter * 99n) / 100n)} of hedges across the pools (its NAV less the 1 % reserve)`);
  const checks = async () => {
    if (paused) throw new Error("the vault is paused: it takes no deposit");
    if (v.kind === "stable" && (await read(STABLE_VAULT, stableVaultAbi, "recoveryPending"))) throw new Error("a removed pool is being recovered: the stable vault takes no deposit until it is (RecoveryPending)");
    if (capUsd !== 0n && lastNav + pendU + addUsd > capUsd) throw new Error(`over the vault's cap of ${fmtU(capUsd)} (CapReached)`);
  };
  await step(`${v.label} ${v.address}: the seed adds ${what} (priced at the close of ${iso(cutoff)})`, async () => {
    await checks();
    const m = await read(v.address, v.abi, "member", [seed.address]);
    if (m.depKey === 0n || (await read(v.address, v.abi, "day", [m.depKey])).priced) return false;
    if (m.depKey === key) { say(`the seed's deposit of ${fmtU(m.depUsdc)}${m.depStock > 0n ? ` + ${fmtS(m.depStock)}` : ""} already waits for that close: nothing more is sent (run it again after the close to add more)`); return true; }
    throw new Error(`the seed's deposit for key ${m.depKey} is not priced yet: a deposit for another close is refused until it is (PendingOtherDay); run again after that close`);
  }, async () => {
    // the seed's own balances, topped up by the public mints (in mintCap-sized calls), then approved and deposited
    const mintTo = async (token, need) => {
      const have = await read(token, tokenAbi, "balanceOf", [seed.address]);
      if (have >= need) return;
      const cap = await read(token, tokenAbi, "mintCap").catch(() => 0n);
      for (let left = need - have; left > 0n;) { const n = cap > 0n && left > cap ? cap : left; await send(seed, token, tokenAbi, "mint", [seed.address, n]); left -= n; }
    };
    const approve = async (token, amount) => { if ((await read(token, tokenAbi, "allowance", [seed.address, v.address])) < amount) await send(seed, token, tokenAbi, "approve", [v.address, amount]); };
    if (usd > 0n) { await mintTo(USDC, usd); await approve(USDC, usd); }
    if (stk > 0n) { await mintTo(stockTok, stk); await approve(stockTok, stk); }
    const h = await send(seed, v.address, v.abi, "deposit", [usd, stk]);
    const m = await read(v.address, v.abi, "member", [seed.address]);
    say(`the seed's deposit waiting for key ${m.depKey}: ${fmtU(m.depUsdc)}${m.depStock > 0n ? ` + ${fmtS(m.depStock)}` : ""}`);
    return h;
  });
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
} else { say("usage: base-vault-init.mjs keys|keystore|config|setup|close|seed [--top-up]|retire-treasury … (see the header)"); process.exit(2); }
say(JSON.stringify({ result: failed ? "failed" : sent ? "sent" : would ? "dry-run" : "nothing-to-do", sent, would, failed }));
process.exit(failed ? 1 : 0);
