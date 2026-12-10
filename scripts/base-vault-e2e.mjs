// End-to-end run of the SharePot vaults on Base (started by scripts/base-vault-e2e.sh; see that file). The scripted
// users and members act with their own keys (anvil's test mnemonic); the daily job, the verifier, the init script, the
// keeper, root's desk restock and the site are the real programs, each run as its own process. Chain time is moved on
// with anvil's clock (evm_setNextBlockTimestamp): every step is run at the moment it would happen on Base Sepolia, on
// the fake calendar the job and the desk share (EVM_PERP_FAKE_FILE: 6-hour sessions). Every amount checked is
// recomputed here from the chain.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const viem = await import(new URL("../server/node_modules/viem/_esm/index.js", import.meta.url));
const { mnemonicToAccount } = await import(new URL("../server/node_modules/viem/_esm/accounts/index.js", import.meta.url));
const DIR = process.env.E2E_DIR, RPC = process.env.E2E_RPC, PORT = Number(process.env.E2E_PORT), T0 = Number(process.env.E2E_T0);
const SITE = `http://127.0.0.1:${PORT}`;
// the contracts' Foundry project (E2E_EVM_DIR: another checkout of evm/, e.g. a commit's, while evm/ is being changed)
const EVM = process.env.E2E_EVM_DIR ?? path.join(REPO, "evm");
// the vaults price no close under a 1 h dispute window or younger than 1 h (the close guard): the pools use 1 h here
const DAY = 6 * 3600, LEAD = 1200, MARGIN = 120, DISPUTE = 3600, PROPOSE_DELAY = 60;
const ONE = 100_000_000n, USD = 1_000_000n;
const MN = "test test test test test test test test test test test junk";
const t0 = Date.now(), log = (...a) => console.log(`[e2e +${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const results = []; let failures = 0;
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 600) }); if (!ok) failures++; log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 600)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = (raw) => (Number(raw) / 1e8).toFixed(4), usd = (raw) => "$" + (Number(raw) / 1e6).toFixed(2);
const low = (a) => String(a).toLowerCase();
const abiOf = (n) => { const a = JSON.parse(fs.readFileSync(path.join(REPO, "evm/abi", `${n}.json`), "utf8")); return Array.isArray(a) ? a : a.abi; };
const perpAbi = abiOf("SharePotPerp"), stockAbi = abiOf("StockVault"), stableAbi = abiOf("StableVault");
const mockAbi = viem.parseAbi(["function mint(address, uint256)", "function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function setMintCap(uint256)"]);
const errs = [...perpAbi, ...stockAbi, ...stableAbi].filter((x) => x.type === "error").filter((e, i, a) => a.findIndex((y) => y.name === e.name) === i);
const withErrs = (abi) => [...abi.filter((x) => x.type !== "error"), ...errs];
const chain = { id: 31337, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = viem.createPublicClient({ chain, transport: viem.http(RPC) });
const acct = (i) => mnemonicToAccount(MN, { addressIndex: i });
const hexKey = (i) => "0x" + Buffer.from(acct(i).getHdKey().privateKey).toString("hex");
// admin = the deployer (broadcasts the forge scripts); poolAdmin = ADMIN of DeployVaults (the pools' admin on Base Sepolia)
const ROLE = { admin: 0, operator: 1, guardian: 2, keeper: 3, desk: 4, seed: 5, longA: 6, shortB: 7, alice: 8, bob: 9, carol: 10, dave: 11, oldTreasury: 12, poolAdmin: 13, erin: 14, platform: 15 };
const A = Object.fromEntries(Object.entries(ROLE).map(([k, i]) => [k, acct(i)]));
const keyFile = (name) => { const f = path.join(DIR, "keys", `${name}.key`); if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, hexKey(ROLE[name]) + "\n", { mode: 0o600 }); } return f; };
for (const k of Object.keys(ROLE)) keyFile(k);

async function tx(who, address, abi, functionName, args = []) {
  const w = viem.createWalletClient({ account: who, chain, transport: viem.http(RPC) });
  const { request } = await pub.simulateContract({ address, abi: withErrs(abi), functionName, args, account: who });
  const hash = await w.writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}
const errName = (e) => { const r = e?.walk?.((x) => x?.data?.errorName); return r?.data?.errorName ?? String(e?.shortMessage ?? e?.message ?? e).split("\n")[0]; };
async function refused(who, address, abi, fn, args) { try { await tx(who, address, abi, fn, args); return "accepted"; } catch (e) { return errName(e); } }
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const chainNow = async () => Number((await pub.getBlock()).timestamp);
async function warp(ts) { const now = await chainNow(); if (ts <= now) return; await pub.request({ method: "evm_setNextBlockTimestamp", params: [ts] }); await pub.request({ method: "evm_mine", params: [] }); }

// ---------------------------------------------------------------- processes
const children = [];
process.on("exit", () => { for (const c of children) { try { process.kill(-c.pid, "SIGTERM"); } catch {} } });
const env0 = { ...process.env, EVM_CHAIN: "anvil", EVM_CHAINS: path.join(DIR, "chains.json"), EVM_RPC: RPC, TELEGRAM_CONFIG: "/nonexistent", NOTIFY_STATE: path.join(DIR, "notify-state.json"), CLUSTER: "anvil" };
for (const k of Object.keys(env0)) if (/^(VAULT|DESK)_/.test(k) || k === "EVM_VAULT_SETTINGS") delete env0[k];
function runOnce(name, args, env = {}) {
  const r = spawnSync("node", args, { cwd: REPO, env: { ...env0, ...env }, encoding: "utf8", timeout: 180_000 });
  const text = (r.stdout ?? "") + (r.stderr ?? "");
  fs.appendFileSync(path.join(DIR, `${name}.log`), `---- ${new Date().toISOString()} ${args.join(" ")}\n${text}`);
  return { code: r.status, text };
}
const fakeFile = path.join(DIR, "fake.json");
// the job's alerts go to a spool of their own; it reads the pools' event index where the site keeps it (on the VPS both
// share DATA_DIR)
const jobAlertsFile = path.join(DIR, "job-alerts.jsonl");
const jobEnv = { EVM_PROPOSER_KEY_FILE: keyFile("operator"), DATA_DIR: path.join(DIR, "job-data"), EVM_PERP_FAKE_FILE: fakeFile, PERP_PROPOSE_DELAY_SECS: String(PROPOSE_DELAY),
  NOTIFY_SPOOL: jobAlertsFile, PERP_INDEX_DATA_DIR: path.join(DIR, "site-data") };
const jobAlerts = () => { try { return fs.readFileSync(jobAlertsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const job = () => runOnce("job", ["server/evm/perp.mjs"], jobEnv);
const verify = () => runOnce("verify", ["server/evm/perp.mjs", "verify"], { ...jobEnv, DATA_DIR: path.join(DIR, "verify-data"), PERP_GUARDIAN_KEY_FILE: keyFile("guardian") });
const bin = path.join(DIR, "bin"), alertsFile = path.join(DIR, "keeper-alerts.jsonl");
fs.mkdirSync(bin, { recursive: true });
// the keeper copies its files to the site's host with scp + ssh: here fake ones that copy into this run's DIR
fs.writeFileSync(path.join(bin, "scp"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -q) shift;; -o|-i) shift 2;; *) break;; esac; done\nfor a in "$@"; do last="$a"; done\ndir="$FAKE_REMOTE/\${last#*:}"; [ -d "$dir" ] || { echo "scp: $dir: no such directory" >&2; exit 1; }\nn=$#; i=1; for a in "$@"; do [ $i -lt $n ] && cp "$a" "$dir"; i=$((i+1)); done\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o|-i) shift 2;; *) break;; esac; done\nshift; cd "$FAKE_REMOTE" && sh -c "$*"\n`, { mode: 0o755 });
const keeperData = path.join(DIR, "keeper-data"), siteData = path.join(DIR, "site-data");
const keeperEnv = { VAULT_KEEPER_KEY_FILE: keyFile("keeper"), VAULT_DESK_KEY_FILE: keyFile("desk"), VAULT_GAP_MARGIN_SECS: String(MARGIN), VAULT_RUN_DEADLINE_SECS: "90",
  DATA_DIR: keeperData, EVM_PERP_FAKE_FILE: fakeFile, VAULT_PUSH_HOST: "sharepot@site.invalid", VAULT_PUSH_KEY: path.join(DIR, "keys", "no-such-key"), VAULT_PUSH_DIR: "site-data",
  PATH: `${bin}:${process.env.PATH}`, FAKE_REMOTE: DIR, NOTIFY_SPOOL: alertsFile, NOTIFY_STATE: path.join(DIR, "keeper-notify.json") };
const keeper = (mode = "run") => runOnce("keeper", ["server/evm-vault/keeper.mjs", ...(mode === "plan" ? ["plan"] : [])], keeperEnv);
const restock = () => runOnce("restock", ["server/evm-vault/desk-restock.mjs"], { RESTOCK_KEY_FILE: keyFile("seed"), VAULT_DESK_KEY_FILE: keyFile("desk"), RESTOCK_STATE: path.join(DIR, "restock.json") });
const init = (args) => runOnce("init", ["scripts/base-vault-init.mjs", ...args]);
const keeperAlerts = () => { try { return fs.readFileSync(alertsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
let alertsMark = 0;
const api = async (p) => { const r = await fetch(SITE + p); return { status: r.status, headers: r.headers, body: await r.json().catch(() => null), text: null }; };

// the deploy as on Base Sepolia: the deployer's key reaches forge as an encrypted keystore (init keystore), never on its
// command line (DeployPerp, a local test pool, takes anvil's public key directly)
function forge(script, env, wallet = ["--private-key", hexKey(0)]) {
  const r = spawnSync("forge", ["script", script, "--rpc-url", RPC, "--broadcast", ...wallet], { cwd: EVM, env: { ...process.env, ...env }, encoding: "utf8", timeout: 600_000 });
  fs.appendFileSync(path.join(DIR, "forge.log"), (r.stdout ?? "") + (r.stderr ?? ""));
  if (r.status !== 0) throw new Error(`forge ${script} failed: ${(r.stderr || r.stdout).slice(-600)}`);
  return r.stdout;
}

async function main() {
  // ---------------------------------------------------------------- tokens, a version 1 pool, the vaults
  // the old NVDA pool on its own mock NVDAc (DeployPerp makes both), then mock TSLAc and METAc from the same build
  const v1out = forge("script/DeployPerp.s.sol", { OPERATOR: A.operator.address, GUARDIAN: A.guardian.address, TREASURY: A.oldTreasury.address, MOCK_SYMBOL: "NVDAc", FEE_BPS: "0", DISPUTE_WINDOW_SECS: String(DISPUTE) });
  const v1 = v1out.match(/SharePotPerp (0x[0-9a-fA-F]{40})/)[1];
  const token = { NVDA: v1out.match(/MockStock NVDAc (0x[0-9a-fA-F]{40})/)[1] };
  const art = JSON.parse(fs.readFileSync(path.join(EVM, "out/MockStock.sol/MockStock.json"), "utf8"));
  const deployer = viem.createWalletClient({ account: A.admin, chain, transport: viem.http(RPC) });
  for (const sym of ["TSLA", "META"]) {
    const h = await deployer.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [`${sym}c (SharePot testnet mock)`, `${sym}c`, 8] });
    token[sym] = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;
    await tx(A.admin, token[sym], art.abi, "setMintCap", [10_000n * ONE]);
  }
  // ---------------------------------------------------------------- the fake calendar (session i closes at T0 + 6 h × i)
  // day 8: META +32 %, and it stays there on day 9 (a lasting move: fix review FR-C1)
  // days 10 and 11: the platform's top-ups and Base Sepolia's thresholds (TSLA shorts crowded by a large Hedge)
  const closes = { NVDA: [100, 101, 102, 101.5, 102.5, 103, 103.5, 104, 104.5, 105, 105.5], TSLA: [200, 202, 201, 203, 204, 205, 204, 206, 207, 208, 209], META: [300, 297, 300, 303, 300, 302, 301, 400, 402, 403, 404] };
  const dateOf = (i) => new Date(Date.parse("2030-01-01T12:00:00Z") + i * 864e5).toISOString().slice(0, 10);
  fs.writeFileSync(fakeFile, JSON.stringify({ start: T0, daySecs: DAY, base: "2030-01-01", closes: Object.fromEntries(Object.entries(closes).map(([s, xs]) => [s, Object.fromEntries(xs.map((x, k) => [dateOf(k + 1), x]))])) }));
  const C = (i) => T0 + i * DAY;
  // before the vaults: the old pool is the live NVDA pool, scheduled by the job; dave enters it
  fs.writeFileSync(env0.EVM_CHAINS, JSON.stringify({ anvil: { name: "anvil", chainId: 31337, rpc: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org", test: true, stocks: [],
    perps: [{ symbol: "NVDA", tokenSymbol: "NVDAc", pool: v1, token: token.NVDA, deployBlock: 1 }] } }, null, 2));
  let j = job();
  check("job (before the vaults): schedules the old NVDA pool", j.code === 0 && /NVDA\] scheduled 14 day/.test(j.text), j.text.slice(-600));
  await tx(A.dave, token.NVDA, mockAbi, "mint", [A.dave.address, 100n * ONE]); await tx(A.dave, token.NVDA, mockAbi, "approve", [v1, 2n ** 255n]);
  await tx(A.dave, v1, perpAbi, "requestDeposit", [0, 50n * ONE]);
  // erin: 0.005 NVDAc, under the retired pools' dust threshold (0.01): she no longer keeps the pool scheduled once dave
  // has left, and is named in the job's alert (fix review K9)
  const erinTier = 0;   // dave's side: no counterparty to him (he gets his 50 back), only a raw unit of rounding
  await tx(A.erin, token.NVDA, mockAbi, "mint", [A.erin.address, ONE]); await tx(A.erin, token.NVDA, mockAbi, "approve", [v1, 2n ** 255n]);
  await tx(A.erin, v1, perpAbi, "requestDeposit", [erinTier, ONE / 200n]);
  const ks = init(["keystore", "--key", keyFile("admin"), "--out", path.join(DIR, "keys", "deployer.keystore.json"), "--password-file", path.join(DIR, "keys", "deployer.keystore.pass")]);
  check("init keystore: the deployer's key as an encrypted keystore for forge (no key on a command line)", ks.code === 0 && ks.text.includes(A.admin.address) && !ks.text.includes(hexKey(0).slice(2)), ks.text);
  forge("script/DeployVaults.s.sol", { OPERATOR: A.operator.address, GUARDIAN: A.guardian.address, KEEPER: A.keeper.address, DESK: A.desk.address, TOKENS: `${token.NVDA} ${token.TSLA} ${token.META}`,
    DISPUTE_WINDOW_SECS: String(DISPUTE), USER_LEAD_SECS: String(LEAD), ADMIN: A.poolAdmin.address, TREASURY: A.platform.address },
    ["--keystore", path.join(DIR, "keys", "deployer.keystore.json"), "--password-file", path.join(DIR, "keys", "deployer.keystore.pass"), "--sender", A.admin.address]);
  const broadcast = path.join(EVM, "broadcast/DeployVaults.s.sol/31337/run-latest.json");
  // the config as committed before the deploy: the new pools are placeholders, the old one is retired
  const placeholder = (sym) => ({ symbol: sym, tokenSymbol: `${sym}c`, pool: "", token: token[sym], deployBlock: 0, stockVault: "" });
  fs.writeFileSync(env0.EVM_CHAINS, JSON.stringify({ anvil: { name: "anvil", chainId: 31337, rpc: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org", test: true, stocks: [],
    perps: [placeholder("NVDA"), placeholder("TSLA"), placeholder("META"), { symbol: "NVDA", tokenSymbol: "NVDAc", pool: v1, token: token.NVDA, deployBlock: 1, retired: true }],
    perpDemoWallets: [], usdc: "", stableVault: "", vaultsDeployBlock: 0 } }, null, 2));
  let c = init(["config", "--broadcast", broadcast, "--seed-key", keyFile("seed")]);
  check("config: a dry run writes nothing and names every address", c.code === 0 && /dry run/.test(c.text) && (c.text.match(/would set:/g) ?? []).length === 5 && JSON.parse(fs.readFileSync(env0.EVM_CHAINS, "utf8")).anvil.stableVault === "", c.text);
  c = init(["config", "--broadcast", broadcast, "--seed-key", keyFile("seed"), "--yes"]);
  const cfg = JSON.parse(fs.readFileSync(env0.EVM_CHAINS, "utf8")).anvil;
  const pools = Object.fromEntries(cfg.perps.filter((p) => !p.retired).map((p) => [p.symbol, p])), STABLE = cfg.stableVault, USDC = cfg.usdc;
  check("config: the three new pools, their stock vaults, the USDC and the stable vault are written; the old pool stays retired; the seed is labelled ours",
    c.code === 0 && ["NVDA", "TSLA", "META"].every((s) => /^0x/.test(pools[s].pool) && /^0x/.test(pools[s].stockVault)) && /^0x/.test(STABLE) && /^0x/.test(USDC) && cfg.perps.find((p) => p.retired).pool === v1 && cfg.perpDemoWallets.includes(A.seed.address), c.text);
  log(`pools ${Object.entries(pools).map(([s, p]) => `${s} ${p.pool}`).join(", ")}; stable ${STABLE}; usdc ${USDC}; old NVDA ${v1}`);
  const sv = (sym) => pools[sym].stockVault;

  j = job();
  check("job: schedules the three new pools; the retired one holds dave's entry, so it is kept as it was", j.code === 0 && ["NVDA]", "TSLA]", "META]"].every((s) => j.text.includes(`${s} scheduled`)) && !/retired and empty/.test(j.text), j.text.slice(-800));

  // ---------------------------------------------------------------- init: setup (dry run, for real, again), seed
  const setupArgs = ["setup", "--admin-key", keyFile("poolAdmin"), "--keeper-key", keyFile("keeper"), "--desk-key", keyFile("desk"), "--seed-key", keyFile("seed"), "--treasury", A.platform.address];
  // what DeployVaults could leave undone or a later change could undo: the turnover of a stock vault (its admin is still
  // the deployer until the pools' admin accepts it), a pool's lead (the pools' admin's at once)
  await tx(A.admin, sv("META"), stockAbi, "configure", [8, 3000n]);
  // (the pools' admin: ADMIN at once, or — with the two-step hand-over — still the deployer until setup accepts it)
  const poolAdminNow = low(await read(pools.TSLA.pool, perpAbi, "admin")) === low(A.poolAdmin.address) ? A.poolAdmin : A.admin;
  await tx(poolAdminNow, pools.TSLA.pool, perpAbi, "setUserLead", [600n]);
  let r = init(setupArgs);
  check("init setup: a dry run sends nothing and lists what it would do (the vaults' admin, turnover, lead, the desk's ETH and stock)", r.code === 0 && /dry run/.test(r.text) && (r.text.match(/would: [^\n]*vault 0x[0-9a-fA-F]{40}: admin/g) ?? []).length === 4 && /would: META stock vault: turnover 2500/.test(r.text) && /would: TSLA pool: user lead 1200/.test(r.text) && /would: desk: 1000000 test USDC/.test(r.text) && !/0x[0-9a-f]{64}/.test(r.text), r.text.slice(-900));
  r = init([...setupArgs, "--yes"]);
  check("init setup --yes: every step sent (the pools' admin accepted every vault)", r.code === 0 && /"result":"sent"/.test(r.text) && low(await read(STABLE, stableAbi, "admin")) === low(A.poolAdmin.address) && (await read(sv("META"), stockAbi, "turnoverBps")) === 2500 && (await read(pools.TSLA.pool, perpAbi, "userLeadSecs")) === 1200n && (await read(USDC, mockAbi, "balanceOf", [A.desk.address])) >= 1_000_000n * USD, r.text.slice(-900));
  r = init(setupArgs);
  check("init setup again: everything done, nothing to send", r.code === 0 && /"result":"nothing-to-do"/.test(r.text) && !/would:/.test(r.text) && (r.text.match(/done:/g) ?? []).length >= 30, r.text.slice(-600));
  check("roles: the platform is every new pool's treasury (the fees are its), the stable vault listed first in each pool's vaults (fee-free); turnover 10000 / 2500",
    (await Promise.all(Object.values(pools).map(async (p) => low(await read(p.pool, perpAbi, "treasury")) === low(A.platform.address) && low((await read(p.pool, perpAbi, "vaults"))[0]) === low(STABLE)))).every(Boolean) && (await read(STABLE, stableAbi, "turnoverBps")) === 10000);
  r = init(["seed", "--seed-key", keyFile("seed")]);
  const rs = init(["seed", "--seed-key", keyFile("seed"), "--yes"]), rs2 = init(["seed", "--seed-key", keyFile("seed")]);
  check("seed: a dry run sends nothing; --yes deposits $1,000 into each of the four vaults; again: all done", /would:.*stable vault/.test(r.text) && (r.text.match(/would:/g) ?? []).length === 4 && /"result":"sent"/.test(rs.text) && (rs2.text.match(/done:/g) ?? []).length === 4,
    rs.text.slice(-500));

  // ---------------------------------------------------------------- the site
  const staticDir = path.join(DIR, "static"); fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "perp.html"), `<!doctype html><html><head><title>x</title><script>window.x=1</script></head><body><script type="module" src="/assets/x.js"></script></body></html>`);
  const site = spawn("node", ["server/evm/perp-site.mjs"], { cwd: REPO, env: { ...env0, PORT: String(PORT), STATIC_DIR: staticDir, DATA_DIR: siteData, SYNC_SECS: "2" }, detached: true, stdio: ["ignore", fs.openSync(path.join(DIR, "site.log"), "a"), fs.openSync(path.join(DIR, "site.log"), "a")] });
  children.push(site);
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${SITE}/api/health`)).ok) break; } catch {} await sleep(500); }

  // ---------------------------------------------------------------- day 1: users and members
  const tiersOf = { long2x: 0, hedge: 1, short1x: 2, short2x: 3 };
  for (const who of [A.longA, A.shortB, A.carol]) for (const sym of ["NVDA", "TSLA", "META"]) { await tx(who, token[sym], mockAbi, "mint", [who.address, 1000n * ONE]); await tx(who, token[sym], mockAbi, "approve", [pools[sym].pool, 2n ** 255n]); }
  const enter = (who, sym, tier, n) => tx(who, pools[sym].pool, perpAbi, "requestDeposit", [tiersOf[tier], BigInt(Math.round(n * 1e8))]);
  // longs ahead in TSLA (r ≈ 43 %) more than in NVDA (r ≈ 25 %); shorts ahead in META (r ≈ −71 %)
  await enter(A.longA, "NVDA", "long2x", 100); await enter(A.shortB, "NVDA", "short1x", 30);
  await enter(A.longA, "TSLA", "long2x", 100); await enter(A.shortB, "TSLA", "short1x", 20);
  await enter(A.longA, "META", "long2x", 20); await enter(A.shortB, "META", "short1x", 60);
  const member = async (who, vault, abi, usdc) => { await tx(who, USDC, mockAbi, "mint", [who.address, usdc]); await tx(who, USDC, mockAbi, "approve", [vault, usdc]); return tx(who, vault, abi, "deposit", [usdc, 0n]); };
  await member(A.alice, STABLE, stableAbi, 2_000n * USD);
  await member(A.bob, sv("META"), stockAbi, 4_000n * USD);
  check("a stock deposit before the pool's first close is refused (NoPrice)", (await (async () => { await tx(A.bob, token.META, mockAbi, "mint", [A.bob.address, ONE]); await tx(A.bob, token.META, mockAbi, "approve", [sv("META"), ONE]); return refused(A.bob, sv("META"), stockAbi, "deposit", [0n, ONE]); })()) === "NoPrice");
  log("day 1: longA/shortB in the three pools; alice $2,000 → stable vault; bob $4,000 → META stock vault; dave 50 NVDAc into the retired pool");
  const dry = keeper("plan");
  check("keeper plan (dry run): prints the plan, sends and writes nothing", dry.code === 0 && /"pools": \[/.test(dry.text) && !/0x[0-9a-f]{64}\)/.test(dry.text) && !fs.existsSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json")), dry.text.slice(-600));
  let k = keeper();
  check("keeper (no vault day priced yet): runs clean and writes a plan for the three pools", k.code === 0 && !/FAILED/.test(k.text) && fs.existsSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json")), k.text.slice(-1200));
  let plan = (await api("/api/vault-plan")).body;
  check("plan day 1 via the site: three pools, the stable vault waits for its streak in TSLA (longs ahead 43 %), META's stock vault waits too",
    plan && plan.pools.length === 3 && plan.pools.find((p) => p.symbol === "TSLA").stable.action === "wait" && /longs ahead 43% for 0 closes; enters after 3/.test(plan.pools.find((p) => p.symbol === "TSLA").stable.reason) && plan.pools.find((p) => p.symbol === "META").stock.action === "wait",
    JSON.stringify(plan?.pools?.map((p) => [p.symbol, p.stable?.action, p.stable?.reason, p.stock?.action])));

  // ---------------------------------------------------------------- a day: the close, the proposal, the settlement, the keeper
  const settleDay = async (i, between = async () => {}) => {
    await warp(C(i) + PROPOSE_DELAY + 1); const a = job();
    const v = verify();
    await between();
    await warp(C(i) + PROPOSE_DELAY + DISPUTE + 120); const b = job();
    const kk = keeper(); const rr = restock();
    return { a, b, v, k: kk, rr };
  };
  let d1 = await settleDay(1, async () => {});
  check("day 1: proposed and settled in the three new pools and the retired one (dave's entry holds something now)", ["NVDA]", "TSLA]", "META]", "NVDA-old-"].every((s) => new RegExp(`${s.replace("]", "\\]")}[^\\n]*day 1 \\(2030-01-02\\) settled`).test(d1.b.text)), d1.b.text.slice(-900));
  check("verifier: recomputes and verifies every proposal of the new pools and the retired one", (d1.v.text.match(/day 1 \(2030-01-02\) verified/g) ?? []).length === 4, d1.v.text.slice(-600));
  check("keeper after day 1: the stable vault's session and the stock vaults' day 1 priced, nothing failed", d1.k.code === 0 && /priced session/.test(d1.k.text) && (d1.k.text.match(/priced day\(s\) 1 at day 1's close/g) ?? []).length === 3 && !/FAILED/.test(d1.k.text), d1.k.text.slice(-1500));
  const metaV = async () => ({ usdcHeld: await read(sv("META"), stockAbi, "usdcHeld"), stock: await read(sv("META"), stockAbi, "stockHeld"), owed: await read(sv("META"), stockAbi, "owedUsdc"), nav: await read(sv("META"), stockAbi, "navNow") });
  let m1 = await metaV();
  check("META stock vault after its first close: half/half bought from the desk at the live price ($5,000 → ≈ $2,500 + ≈ 8.33 METAc)",
    m1.usdcHeld > 2_400n * USD && m1.usdcHeld < 2_600n * USD && m1.stock > 8n * ONE && m1.stock < 87n * ONE / 10n && /bought .* to buy stock/.test(d1.k.text), `${usd(m1.usdcHeld)} + ${tok(m1.stock)}`);
  check("restock (root's side): the desk was stocked at setup; nothing to top up", d1.rr.code === 0 && /desk stocked/.test(d1.rr.text), d1.rr.text);

  // ---------------------------------------------------------------- days 2 and 3: the streaks; dave leaves the retired pool
  await tx(A.dave, v1, perpAbi, "requestRedeem", [0, await read(v1, perpAbi, "sharesOf", [A.dave.address, 0])]);
  const d2 = await settleDay(2);
  check("the retired pool's day 2 is settled with dave's exit", /NVDA-old-[^\n]*day 2 \(2030-01-03\) settled/.test(d2.b.text), d2.b.text.slice(-500));
  const daveBefore = await read(token.NVDA, mockAbi, "balanceOf", [A.dave.address]);
  await tx(A.dave, v1, perpAbi, "claim", [A.dave.address, 2n, 0]);
  const daveGot = (await read(token.NVDA, mockAbi, "balanceOf", [A.dave.address])) - daveBefore;
  check("dave withdraws his exit from the retired pool (50 NVDAc at the 101/100 move, no fee; a raw unit of rounding with erin's dust beside him)", daveGot <= 50n * ONE + 2n && daveGot >= 50n * ONE - 2n, `${daveGot}`);
  const d3 = await settleDay(3);
  check("the job schedules no new day in the retired pool once it is empty (the days already scheduled are still settled)", /NVDA-old-[^\n]*retired and empty[^\n]*no new days scheduled/.test(d3.a.text) && /NVDA-old-[^\n]*day 3 \(2030-01-04\) settled/.test(d3.b.text), (d3.a.text + d3.b.text).slice(-500));
  const dust = jobAlerts().filter((a) => /holders below the dust threshold/.test(a.title));
  // since 698b62b (2026-12-08) who is left below the dust threshold is an operator's chore noted in the job's log (in the
  // first 10 minutes of each UTC day, with the holders and how they get out: fix review K9), never a Telegram alert
  check("the job sends no Telegram alert for holders left below the dust threshold in the retired pool (an operator's chore, in its log)", dust.length === 0,
    JSON.stringify(jobAlerts().map((a) => a.title)).slice(0, 500));
  k = keeper();
  plan = JSON.parse(fs.readFileSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json"), "utf8"));
  const pT = plan.pools.find((p) => p.symbol === "TSLA"), pN = plan.pools.find((p) => p.symbol === "NVDA"), pM = plan.pools.find((p) => p.symbol === "META");
  check("plan day 4 (before the gap): streak 3 in TSLA and NVDA; the stable vault will enter TSLA (largest r) and NVDA is left the rest; META's stock vault will enter",
    pT.streak.long === 3 && pT.stable.action === "enter" && pM.stock.action === "enter" && pM.streak.short === 3 && plan.final === false && pT.userCutoff === C(4) - LEAD,
    JSON.stringify([pT.streak, pT.stable, pN.stable, pM.stock, plan.stable]));

  // ---------------------------------------------------------------- day 4's gap: the vaults act; a user is refused
  await warp(C(4) - LEAD + 30);
  const carolRefused = await refused(A.carol, pools.TSLA.pool, perpAbi, "requestDeposit", [0, 5n * ONE]);
  check("a user's entry in the gap is refused (UserWindowClosed)", carolRefused === "UserWindowClosed", carolRefused);
  const keyBefore = await read(STABLE, stableAbi, "requestSession");
  check("a member's request in the gap belongs to the next session (the vault's window closed with the users')", Number(keyBefore) === C(5), `${keyBefore} vs ${C(5)}`);
  const navBefore4 = await read(STABLE, stableAbi, "navNow");
  k = keeper();
  const posT = await read(STABLE, stableAbi, "position", [pools.TSLA.pool]), posN = await read(STABLE, stableAbi, "position", [pools.NVDA.pool]), posM = await read(sv("META"), stockAbi, "position");
  plan = (await (async () => { for (let i = 0; i < 20; i++) { const p = (await api("/api/vault-plan")).body; if (p?.final) return p; await sleep(300); } return (await api("/api/vault-plan")).body; })());
  const fT = plan.pools.find((p) => p.symbol === "TSLA"), fN = plan.pools.find((p) => p.symbol === "NVDA"), fM = plan.pools.find((p) => p.symbol === "META");
  check("gap: the stable vault buys its TSLA hedge from the desk straight into the hedge tier (hedgeBuy, the desk sending the keeper's authorization)",
    /stable TSLA: hedgeBuy [\d.,]+ for \$[\d.,]+ at the live price \(\+[\d.]+% on the last close\)/.test(k.text) && posT.unfilled > 0n, k.text.split("\n").filter((l) => /TSLA/.test(l)).join(" | ").slice(0, 800));
  check("one NAV for every pool, the most crowded first: TSLA takes the room; what is left goes to NVDA (or it waits)", posT.unfilled > posN.unfilled && fT.stable.action === "enter" && ["enter", "stay-out", "wait"].includes(fN.stable.action),
    `TSLA ${tok(posT.unfilled)} NVDA ${tok(posN.unfilled)}; ${fN.stable.action}: ${fN.stable.reason}`);
  const lv3 = await read(pools.META.pool, perpAbi, "lastValue"), ownU = await read(sv("META"), stockAbi, "ownUsdc");
  check("META's stock vault enters Long 2x with its own stock while shorts are crowded, within 1x (Long 2x tokens worth ≤ its own USDC)",
    posM.unfilled > 8n * ONE && posM.unfilled * lv3 / 10n ** 10n <= ownU * 105n / 100n && fM.stock.action === "enter" && /stock META: asked to enter/.test(k.text), `${tok(posM.unfilled)} worth ${usd(posM.unfilled * lv3 / 10n ** 10n)} vs own ${usd(ownU)}`);
  check("never both newly in on one pool: no stock vault enters TSLA or NVDA, the stable vault requests nothing in META",
    (await read(sv("TSLA"), stockAbi, "position")).unfilled === 0n && (await read(sv("NVDA"), stockAbi, "position")).unfilled === 0n && (await read(STABLE, stableAbi, "position", [pools.META.pool])).unfilled === 0n);
  check("plan day 4 final: amounts = what was requested on-chain; every field of the interface", plan.final === true && fT.stable.amount === posT.unfilled.toString() && fM.stock.amount === posM.unfilled.toString() &&
    plan.stable?.vault === STABLE && plan.stable.navUsd && plan.stable.turnoverRoom != null && typeof plan.stable.exposure === "number" && /the most crowded first: TSLA/.test(plan.stable.reason) && plan.pools.every((p) => p.tiers.length === 4 && p.forecast && p.others && p.streak && p.stock?.vault && "exposure" in p.stock && typeof p.value === "string"),
    JSON.stringify(plan).slice(0, 600));
  const k2 = keeper();
  check("a second run in the same gap sends nothing more", !/0x[0-9a-f]{64}\)/.test(k2.text) && k2.code === 0, k2.text.slice(-600));
  const d4 = await settleDay(4);
  const navAfter4 = await read(STABLE, stableAbi, "navNow");
  check(`stable vault ≈ 0x on its entry day: NAV ${usd(navBefore4)} → ${usd(navAfter4)} while TSLA rose 0.99 % (bought at the live price, hedged)`, Number(navAfter4) / Number(navBefore4) - 1 < 0.002 && Number(navAfter4) / Number(navBefore4) - 1 > -0.003);

  // ---------------------------------------------------------------- day 5: alice leaves; freed in the gap; paid right after the close
  await tx(A.bob, STABLE, stableAbi, "syncMember", [A.alice.address]);   // anyone may book alice's priced deposit
  const aliceShares1 = (await read(STABLE, stableAbi, "member", [A.alice.address])).shares;
  await tx(A.alice, STABLE, stableAbi, "withdraw", [aliceShares1]);
  await enter(A.carol, "TSLA", "long2x", 5);   // a user's entry pays a fee: the platform, the treasury, gets it
  // bob leaves most of the META stock vault while it is in Long 2x: freed in the gap, paid right after the close
  await tx(A.bob, sv("META"), stockAbi, "syncMember", [A.bob.address]);
  const bobLeaves = (await read(sv("META"), stockAbi, "member", [A.bob.address])).shares * 8n / 10n;
  await tx(A.bob, sv("META"), stockAbi, "withdraw", [bobLeaves]);
  await warp(C(5) - LEAD + 30);
  const hedgeT = (await read(STABLE, stableAbi, "position", [pools.TSLA.pool])).tokLo;
  k = keeper();
  const xs = await read(STABLE, stableAbi, "exits", [pools.TSLA.pool]);
  const mx = await read(sv("META"), stockAbi, "exits"), mts = await read(sv("META"), stockAbi, "totalShares");
  check("day 5's gap: the META stock vault frees at least bob's share of its Long 2x position (in shares, rounded up)", mx.length === 1 && mx[0].red > 0n && /stock META: asked to exit/.test(k.text), `${mx.length} exit(s); leaving ${bobLeaves} of ${mts}`);
  const ts5 = await read(STABLE, stableAbi, "totalShares");
  check("day 5's gap: the stable vault frees at least the leaver's share of its TSLA hedge (hedgeExit sent by the desk with the keeper's authorization)",
    xs.length === 1 && /stable TSLA: asked to exit/.test(k.text) && xs[0].red > 0n, `${xs.length} exit(s) ${xs[0]?.red}; hedge ${tok(hedgeT)}; shares ${ts5}`);
  const before = await read(USDC, mockAbi, "balanceOf", [A.alice.address]);
  let paidAt = null;
  const d5 = await settleDay(5);
  const claim = await refused(A.alice, STABLE, stableAbi, "claim", [A.alice.address]);
  paidAt = await chainNow();
  const got = (await read(USDC, mockAbi, "balanceOf", [A.alice.address])) - before;
  const day5 = await read(STABLE, stableAbi, "day", [BigInt(C(5))]);
  check(`alice's withdrawal is paid right after the close (first try): ${usd(got)}`, claim === "accepted" && got > 0n && got === day5.usdcOut && /priced session/.test(d5.k.text), `${claim}; ${d5.k.text.split("\n").filter((l) => /stable/.test(l)).slice(-6).join(" | ").slice(0, 900)}`);
  check("hedged: alice gets ≈ what her $2,000 was worth (the stock moved, the NAV only by funding and fees)", Number(got) > 1_970e6 && Number(got) < 2_030e6, usd(got));
  check("the stable vault keeps no loose stock after its close (sold by the desk)", (await read(STABLE, stableAbi, "stockHeld", [pools.TSLA.pool])) === 0n);
  const bobBefore = await read(USDC, mockAbi, "balanceOf", [A.bob.address]);
  const bobClaim = await refused(A.bob, sv("META"), stockAbi, "claim", [A.bob.address]);
  const bobGot = (await read(USDC, mockAbi, "balanceOf", [A.bob.address])) - bobBefore, mday5 = await read(sv("META"), stockAbi, "day", [5n]);
  check(`bob's withdrawal from the META stock vault is paid right after the close (its loose stock sold to cover all it owes, rounded up): ${usd(bobGot)}`,
    bobClaim === "accepted" && bobGot > 0n && bobGot === mday5.usdcOut && /stock: sold [\d.,]+ for \$[\d.,]+ at the live price [^\n]*members are owed/.test(d5.k.text), `${bobClaim}; ${d5.k.text.split("\n").filter((l) => /META/.test(l)).slice(-6).join(" | ").slice(0, 900)}`);

  // ---------------------------------------------------------------- the site: health, history, events, activity, CSP
  // the site's index reads the chain every 2 s here (30 s in production): wait until it has alice's claim
  for (let i = 0; i < 120; i++) { const x = (await api(`/api/vault-activity/${A.alice.address}`)).body; if (x?.rows?.some((r) => r.ev === "Claimed")) break; await sleep(500); }
  const h = (await api("/api/health")).body;
  check("health: the vaults, the USDC, the user lead, the live pools apart from the retired one", h.vaults?.stable === STABLE && h.vaults.stock.length === 3 && h.vaults.stock.every((x) => x.vault === sv(x.symbol)) && h.usdc === USDC && h.userLeadSecs === LEAD &&
    h.pools.length === 3 && h.retiredPools.length === 1 && h.retiredPools[0].pool === v1, JSON.stringify(h).slice(0, 700));
  check("health: the keeper is fresh, ok (no missed gap, ETH known and enough, nothing insolvent, sessions not blocked, nothing stuck), and its last gaps are recorded (done)", h.ok === true && h.vaultKeeper.length === 3 && h.vaultKeeper.every((x) => !x.stale && x.ok && !x.bad && !x.missed && !x.keeperEthUnknown && !x.deskEthUnknown && x.insolvent.length === 0 && !x.sessionsBlocked && x.stuckTx === 0 && x.error === null) && h.vaultKeeper.find((x) => x.symbol === "TSLA").lastGap?.result === "done" && typeof h.vaultKeeper[0].keeperEth === "number",
    JSON.stringify(h.vaultKeeper).slice(0, 700));
  const hs = (await api("/api/vault-history?v=stable")).body, hm = (await api("/api/vault-history?s=META")).body;
  const row5 = hs.closes.find((x) => x.key === C(5));
  check("history (stable): one row per session with a part per pool; at day 5 its TSLA hedge earned funding (longs crowded) and no fees (they are the platform's)", row5 && BigInt(row5.pools.TSLA.inPool) > 0n && BigInt(row5.pools.TSLA.fundingTokens) > 0n && row5.pools.TSLA.feeTokens === "0" && row5.navUsd && row5.totalShares,
    JSON.stringify(row5).slice(0, 600));
  const platformTsla = await read(pools.TSLA.pool, perpAbi, "sharesOf", [A.platform.address, 1]);
  check("the users' fees are the platform's: its hedge shares in TSLA (carol's entry)", platformTsla > 0n, `${platformTsla}`);
  const mrow = hm.closes.find((x) => x.day === 5);
  check("history (META stock vault): in Long 2x since day 4, it earns funding from the crowded shorts at day 5", mrow && BigInt(mrow.inPool) > 0n && BigInt(mrow.fundingTokens) > 0n && mrow.feeTokens === "0", JSON.stringify(mrow));
  const ev = (await api("/api/vault-events?v=stable")).body, evm = (await api("/api/vault-events?v=META")).body;
  check("events: the stable vault's closes, hedge buys, exits and sales, and the members' requests", ["Closed", "DayPriced", "Traded", "PerpEntered", "PerpExitRequested", "PerpClaimed", "Deposited", "WithdrawRequested", "Claimed"].every((e) => ev.rows.some((x) => x.ev === e)) && evm.rows.some((x) => x.ev === "PerpEntered"),
    ev.rows.map((x) => x.ev).join(","));
  const va = (await api(`/api/vault-activity/${A.alice.address}`)).body;
  check("activity: alice's deposit, withdrawal request and claim (the paid amount)", ["Deposited", "WithdrawRequested", "Claimed"].every((e) => va.rows.some((x) => x.ev === e && x.kind === "stable")) && va.rows.find((x) => x.ev === "Claimed").usdc === got.toString() && va.next === null, JSON.stringify(va).slice(0, 600));
  const page = await fetch(SITE + "/");
  const csp = page.headers.get("content-security-policy") ?? "";
  check("pages carry the Solana site's Content-Security-Policy (scripts from this site, Cloudflare's beacon and the page's own inline script by hash; requests to this site, the chain's RPC and the beacon's endpoint, nothing else)", /script-src 'self' https:\/\/static\.cloudflareinsights\.com 'sha256-[^']+'(;|$)/.test(csp) && /connect-src 'self' https:\/\/sepolia\.base\.org https:\/\/cloudflareinsights\.com(;|$)/.test(csp) && /frame-ancestors 'none'/.test(csp), csp);
  const ah = (await fetch(SITE + "/api/health")).headers.get("content-security-policy");
  check("API answers: default-src 'none'", /default-src 'none'/.test(ah ?? ""), ah);
  check("the retired pool's days are still served by address", (await api(`/api/days?pool=${v1}`)).body?.retired === true);

  // ---------------------------------------------------------------- day 6: a close the guard holds, a pool behind the others
  // carol joins the stable vault, bob adds to META's stock vault; then the pool's guardian rejects TSLA's day-6 proposal
  // (the pool proposes again) and, once META's day 6 has settled, rejects that close for META's stock vault
  // the stable vault holds an NVDA hedge before day 7's removal, filled at day 6's close (bought from the desk on the vault
  // admin's authorization):
  // with the fees the platform's (2026-12-04) it would hold nothing there otherwise — it only ever had fee shares in NVDA
  {
    // a quarter of what the vault has free (its USDC net of what it owes and members' unpriced deposits)
    const lvN = await read(pools.NVDA.pool, perpAbi, "lastValue"), freeU = await read(STABLE, stableAbi, "ownUsdc");
    const stockOut = ((freeU / 4n) * 10n ** 10n) / lvN, usdcIn = (stockOut * lvN) / 10n ** 10n;
    if (stockOut === 0n) throw new Error(`the stable vault has no USDC of its own for an NVDA hedge (${freeU})`);
    await tx(A.desk, token.NVDA, mockAbi, "approve", [STABLE, stockOut]);
    const nonce = BigInt(Date.now()) * 1000n + 7n, deadline = BigInt((await chainNow()) + 600);
    const sig = await A.poolAdmin.signTypedData({ domain: { name: "SharePot StableVault", version: "1", chainId: await pub.getChainId(), verifyingContract: STABLE },
      types: { HedgeBuy: [{ name: "pool", type: "address" }, { name: "usdcIn", type: "uint256" }, { name: "stockOut", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      primaryType: "HedgeBuy", message: { pool: pools.NVDA.pool, usdcIn, stockOut, nonce, deadline } });
    await tx(A.desk, STABLE, stableAbi, "hedgeBuy", [pools.NVDA.pool, usdcIn, stockOut, nonce, deadline, sig]);
    check("day 6: the stable vault enters an NVDA hedge for day 7's removal (hedgeBuy on the vault admin's authorization)", (await read(STABLE, stableAbi, "position", [pools.NVDA.pool])).unfilled > 0n);
  }
  await member(A.carol, STABLE, stableAbi, 500n * USD);
  await member(A.bob, sv("META"), stockAbi, 500n * USD);
  await warp(C(6) + PROPOSE_DELAY + 1); job();
  await tx(A.guardian, pools.TSLA.pool, perpAbi, "reject", [6n]);
  await warp(C(6) + PROPOSE_DELAY + DISPUTE + 120); const b6 = job();
  check("day 6: NVDA and META settle; TSLA's rejected proposal is proposed again", /META\][^\n]*day 6 \(2030-01-07\) settled/.test(b6.text) && /TSLA\][^\n]*day 6 \(2030-01-07\) proposed/.test(b6.text), b6.text.slice(-700));
  await tx(A.guardian, sv("META"), stockAbi, "rejectClose", []);
  alertsMark = keeperAlerts().length;
  let k6 = keeper(); restock();
  const heldA = keeperAlerts().slice(alertsMark).find((a) => /the stock vault's close of day 6 is held \(rejected\)/.test(a.title));
  check("a rejected close is held, not priced: META's stock vault does not price bob's day-6 deposit, and the keeper alerts with the admin's ack command (not a failure)",
    !(await read(sv("META"), stockAbi, "day", [6n])).priced && heldA && /close ack META --vault stock/.test(heldA.body) && /close held/.test(k6.text) && k6.code === 0, `${heldA?.body?.slice(0, 300)} | ${k6.text.split("\n").filter((l) => /META|FAILED/.test(l)).slice(-4).join(" | ").slice(0, 500)}`);
  check("the stable vault's session waits on TSLA (behind the others): carol's deposit is not priced yet", !(await read(STABLE, stableAbi, "day", [BigInt(C(6))])).priced && /sessions wait: TSLA/.test(k6.text), k6.text.split("\n").filter((l) => /stable/.test(l)).slice(-3).join(" | ").slice(0, 400));
  const h6 = await (async () => { for (let i = 0; i < 40; i++) { const x = (await api("/api/health")).body; if (x?.vaultKeeper?.[0]?.heldCloses?.length) return x; await sleep(250); } return (await api("/api/health")).body; })();
  check("health: the held close and the waiting session show, and ok is false", h6.ok === false && h6.vaultKeeper[0].heldCloses.some((x) => x.vault === "stock" && x.symbol === "META" && x.reason === "rejected") && h6.vaultKeeper[0].waiting?.symbol === "TSLA",
    JSON.stringify(h6.vaultKeeper?.[0]).slice(0, 600));
  const ack = init(["close", "ack", "META", "--vault", "stock", "--admin-key", keyFile("poolAdmin"), "--yes"]);
  k6 = keeper(); restock();
  check("the admin acks it (base-vault-init.mjs close ack): the keeper prices bob's day-6 deposit at that close", ack.code === 0 && /sent: ackClose/.test(ack.text) && (await read(sv("META"), stockAbi, "day", [6n])).priced, ack.text.slice(-400));
  check("and says the close is no longer held (fix review K3: what was alerted and is over is told)", keeperAlerts().some((a) => /the stock vault's close of META is no longer held/.test(a.title) && /acked, or released by itself/.test(a.body)), JSON.stringify(keeperAlerts().slice(alertsMark).map((a) => a.title)).slice(0, 600));
  const tslaProposed = Number((await read(pools.TSLA.pool, perpAbi, "epochs", [6n]))[2]);
  await warp(tslaProposed + DISPUTE + 60); job();
  k6 = keeper(); restock();
  check("once TSLA settles day 6 the stable vault prices carol's session", (await read(STABLE, stableAbi, "day", [BigInt(C(6))])).priced && /priced session/.test(k6.text), k6.text.slice(-500));

  // ---------------------------------------------------------------- day 7: the admin removes NVDA from the stable vault
  // alice's $50 waits for the C(7) session when NVDA is removed: it is paid back at that close (refundThrough), never
  // priced against the write-off
  await member(A.alice, STABLE, stableAbi, 50n * USD);
  await tx(A.poolAdmin, STABLE, stableAbi, "removePool", [pools.NVDA.pool]);
  const refundThrough = await read(STABLE, stableAbi, "refundThrough");
  const nvdaShares = await read(pools.NVDA.pool, perpAbi, "sharesOf", [STABLE, 1]);
  check("removePool: deposits into the stable vault are refused while NVDA still holds its hedge shares (RecoveryPending)", nvdaShares > 0n && (await read(STABLE, stableAbi, "recoveryPending")) === true &&
    (await refused(A.carol, STABLE, stableAbi, "deposit", [1_000_000n, 0n])) === "RecoveryPending", `${nvdaShares} shares`);
  let k7 = keeper(); restock();
  check("the keeper recovers the removed pool: asks every share out (the desk sending the keeper's HedgeExit) and says deposits are refused meanwhile",
    (await read(STABLE, stableAbi, "exits", [pools.NVDA.pool])).length === 1 && /asked to exit its \d+ shares of the removed pool/.test(k7.text) && keeperAlerts().some((a) => /deposits into the stable vault are refused/.test(a.title)), k7.text.split("\n").filter((l) => /removed|NVDA/.test(l)).slice(-4).join(" | ").slice(0, 600));
  const d7 = await settleDay(7);
  k7 = keeper(); restock();
  await tx(A.carol, USDC, mockAbi, "mint", [A.carol.address, USD]); await tx(A.carol, USDC, mockAbi, "approve", [STABLE, USD]);
  check("after the close: its exit claimed, its stock sold back to USDC by the desk; nothing left, deposits reopen", (await read(STABLE, stableAbi, "recoveryPending")) === false && (await read(STABLE, stableAbi, "stockHeld", [pools.NVDA.pool])) === 0n &&
    /recovered: nothing of the vault's own assets is left in NVDA/.test(d7.k.text + k7.text) && (await refused(A.carol, STABLE, stableAbi, "deposit", [1_000_000n, 0n])) === "accepted", (d7.k.text + k7.text).split("\n").filter((l) => /NVDA|removed/.test(l)).slice(-6).join(" | ").slice(0, 700));
  const aliceBefore = await read(USDC, mockAbi, "balanceOf", [A.alice.address]);
  const aliceClaim = await refused(A.alice, STABLE, stableAbi, "claim", [A.alice.address]);
  const refundDay = await read(STABLE, stableAbi, "day", [refundThrough]);
  check("the deposit waiting at the removal is paid back at its session's close (refunded, no shares), and alice claims her $50",
    refundThrough >= BigInt(C(7)) && refundDay.priced && refundDay.refunded === 50n * USD && aliceClaim === "accepted" && (await read(USDC, mockAbi, "balanceOf", [A.alice.address])) - aliceBefore === 50n * USD,
    `refundThrough ${refundThrough}, refunded ${refundDay.refunded}, claim ${aliceClaim}`);
  k7 = keeper();
  const rec = keeperAlerts().filter((a) => /removed pool NVDA is recovered/.test(a.title));
  check("the recovery is told once (not every run), with what is left to do: abandonPool (fix review K6; no setTreasury: the platform, not the vault, is the pool's treasury)", rec.length === 1 && !/setTreasury/.test(rec[0].body) && /abandonPool/.test(rec[0].body), JSON.stringify(rec.map((a) => a.body)).slice(0, 600));
  const h7 = await (async () => { for (let i = 0; i < 40; i++) { const x = (await api("/api/health")).body; if (x?.ok) return x; await sleep(250); } return (await api("/api/health")).body; })();
  check("health is ok again: nothing held, no session waiting, no recovery pending", h7.ok === true && !h7.vaultKeeper[0].heldCloses.length && !h7.vaultKeeper[0].recoveryPending, JSON.stringify(h7.vaultKeeper?.[0]).slice(0, 500));

  // ---------------------------------------------------------------- days 8 and 9: META +32 % and it stays there; fees in the removed pool
  // (fix review FR-C1/C2/C3) — the close delay as one trading day, as on Base (24 h for a close a day; a day is 6 h here)
  for (const [v, abi] of [[STABLE, stableAbi], [sv("META"), stockAbi]]) await tx(A.poolAdmin, v, abi, "configure", [10n, BigInt(DAY)]);
  await member(A.carol, STABLE, stableAbi, 100n * USD);
  await member(A.bob, sv("META"), stockAbi, 100n * USD);
  await enter(A.longA, "NVDA", "long2x", 10);   // an entry fee in the removed pool: fee shares for its treasury, the platform
  alertsMark = keeperAlerts().length;
  const d8 = await settleDay(8);
  const held8 = keeperAlerts().slice(alertsMark).filter((a) => /close of day 8 is held \(moved\)/.test(a.title));
  check("day 8: META +32 % is held (moved) in the stock vault and the stable vault: neither prices at it; TSLA's day 8 goes on",
    held8.some((a) => /the stock vault/.test(a.title)) && !(await read(sv("META"), stockAbi, "day", [8n])).priced && !(await read(STABLE, stableAbi, "day", [BigInt(C(8))])).priced && /sessions wait: META/.test(d8.k.text),
    `${keeperAlerts().slice(alertsMark).map((a) => a.title).join(" | ").slice(0, 500)} || ${d8.k.text.split("\n").filter((l) => /META|stable/.test(l)).slice(-4).join(" | ").slice(0, 500)}`);
  const nvdaFees = await read(pools.NVDA.pool, perpAbi, "sharesOf", [STABLE, 1]), nvdaPlatform = await read(pools.NVDA.pool, perpAbi, "sharesOf", [A.platform.address, 1]);
  await tx(A.alice, USDC, mockAbi, "mint", [A.alice.address, USD]); await tx(A.alice, USDC, mockAbi, "approve", [STABLE, USD]);
  check("fees in the removed pool go to the platform (its treasury), none to the stable vault; nothing reopens — no recovery pending, deposits taken, the keeper asks no exit",
    nvdaFees === 0n && nvdaPlatform > 0n && (await read(STABLE, stableAbi, "recoveryPending")) === false && (await refused(A.alice, STABLE, stableAbi, "deposit", [USD, 0n])) === "accepted" &&
    (await read(STABLE, stableAbi, "exits", [pools.NVDA.pool])).length === 0 && !/removed pool[^\n]*asked to exit|asked to exit[^\n]*removed pool/.test(d8.k.text), `${nvdaFees} fee shares`);
  alertsMark = keeperAlerts().length;
  const d9 = await settleDay(9);
  const g9 = await read(sv("META"), stockAbi, "guard", [pools.META.pool]);
  check("day 9, at the new level: day 8's close is a day old (trusted), so it is the reference — META is priced again in both vaults, day 9 is not held, the keeper says so",
    (await read(sv("META"), stockAbi, "day", [8n])).priced && (await read(STABLE, stableAbi, "day", [BigInt(C(8))])).priced && !keeperAlerts().slice(alertsMark).some((a) => /close of day 9 is held/.test(a.title)) &&
    keeperAlerts().some((a) => /the stock vault's close of META is no longer held/.test(a.title) && /a later close|acked, or released by itself/.test(a.body)) && Number(g9.refDay) >= 8,
    `guard ${g9.ref}/${g9.refDay} || ${d9.k.text.split("\n").filter((l) => /META|stable|guard/.test(l)).slice(-6).join(" | ").slice(0, 700)}`);
  check("the keeper keeps each vault's close guard on the pool's newest trusted close (syncGuard)", /close guard: the reference follows the pool to day \d+'s close/.test(d8.k.text + d9.k.text), (d8.k.text + d9.k.text).split("\n").filter((l) => /guard/.test(l)).slice(-4).join(" | ").slice(0, 500));

  // ---------------------------------------------------------------- days 10 and 11 (2026-12-06, proposal 3): the platform tops
  // vaults up (base-vault-init.mjs seed --top-up), and the keeper runs on a network entry of its own (Base Sepolia's
  // thresholds: 3 % ahead after one settled close, out below 1 %) read from a settings file, as on Tokyo under env -i
  const seedM = (v, abi) => read(v, abi, "member", [A.seed.address]);
  const topUp = (vault, more = [], yes = false) => init(["seed", "--top-up", "--vault", vault, ...more, "--seed-key", keyFile("seed"), ...(yes ? ["--yes"] : [])]);
  const tslaV = sv("TSLA"), before10 = await seedM(tslaV, stockAbi);
  let tu = topUp("TSLA", ["--usdc", "3000"]);
  check("seed --top-up: a dry run names the vault, the amount, the close it is priced at and the room it gives; sends nothing",
    tu.code === 0 && /would: TSLA stock vault 0x[0-9a-fA-F]{40}: the seed adds \$3,000 \(priced at the close of /.test(tu.text) && /TSLA day 10\)/.test(tu.text) && /room for ≈ [\d.,]+ TSLAc in Long 2x/.test(tu.text) &&
    /"result":"dry-run"/.test(tu.text) && (await seedM(tslaV, stockAbi)).depKey === before10.depKey, tu.text.slice(-700));
  tu = topUp("TSLA", ["--usdc", "3000"], true);
  const m10 = await seedM(tslaV, stockAbi);
  // (the deposit books the seed's first, priced one: its shares show in the member record from now on)
  check("seed --top-up --yes: $3,000 more from the seed into the TSLA stock vault, waiting for day 10's close (it already has shares: the first seed does not do this)",
    tu.code === 0 && /"result":"sent"/.test(tu.text) && m10.depKey === 10n && m10.depUsdc === 3_000n * USD && m10.shares > 0n && before10.depKey > 0n && before10.depKey < 10n, tu.text.slice(-600));
  const tu2 = topUp("TSLA", ["--usdc", "3000"], true);
  check("seed --top-up again before that close: nothing more (a second run never adds twice)", tu2.code === 0 && /already waits for that close/.test(tu2.text) && /"result":"nothing-to-do"/.test(tu2.text) && (await seedM(tslaV, stockAbi)).depUsdc === 3_000n * USD, tu2.text.slice(-500));
  const tu3 = topUp("NVDA", ["--usdc", "500", "--stock", "5"], true), mN = await seedM(sv("NVDA"), stockAbi);
  check("seed --top-up into a stock vault with its stock too (its half/half without a desk trade): USDC and NVDAc minted, both deposited", tu3.code === 0 && mN.depUsdc === 500n * USD && mN.depStock === 5n * ONE && mN.depKey === 10n, tu3.text.slice(-500));
  const tu4 = topUp("stable", ["--usdc", "100"], true), mS = await seedM(STABLE, stableAbi);
  check("seed --top-up into the stable vault: priced at the session of day 10's close", tu4.code === 0 && mS.depUsdc === 100n * USD && mS.depKey === BigInt(C(10)) && /session \d+/.test(tu4.text), tu4.text.slice(-500));
  const refusedTu = [topUp("stable", ["--usdc", "1", "--stock", "1"]), topUp("AAPL", ["--usdc", "1"]), topUp("TSLA", ["--usdc", "1.0000001"])];
  check("seed --top-up refuses stock into the stable vault, an unknown vault and a bad amount (exit 2, nothing sent)", refusedTu.every((x) => x.code === 2) && /stock vault only/.test(refusedTu[0].text) && /no vault "AAPL"/.test(refusedTu[1].text), refusedTu.map((x) => x.text.slice(-160)).join(" | "));

  // Base Sepolia's thresholds for this network, from a file (the keeper's environment sets none of them)
  const netFile = path.join(DIR, "network-settings.json");
  fs.writeFileSync(netFile, JSON.stringify({ anvil: { VAULT_ENTER_BPS: 300, VAULT_EXIT_BPS: 100, VAULT_STREAK: 1 } }));
  keeperEnv.EVM_VAULT_SETTINGS = netFile;
  // carol's large Hedge in TSLA (twice the longs): shorts now crowded after the queue; until the close they were not
  const p9 = JSON.parse(fs.readFileSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json"), "utf8")).pools.find((p) => p.symbol === "TSLA");
  const hedgeN = Math.ceil((2 * Number(p9.others.long)) / 1e8);
  await enter(A.carol, "TSLA", "hedge", hedgeN);
  k = keeper();
  check("the keeper takes this network's thresholds from the file and counts every pool's streaks again at 3 % (they were counted at 20 %)",
    k.code === 0 && /settings: a vault enters once its side is 3% ahead for 1 close in a row and leaves below 1% \(VAULT_ENTER_BPS, VAULT_EXIT_BPS, VAULT_STREAK from network-settings\.json anvil\)/.test(k.text) &&
    (k.text.match(/counted again from this close at 3% \(the record was counted at 20%\)/g) ?? []).length === 3, k.text.split("\n").filter((l) => /settings|streaks/.test(l)).join(" | ").slice(0, 900));
  await warp(C(10) - LEAD + 30);
  k = keeper();
  plan = JSON.parse(fs.readFileSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json"), "utf8"));
  const g10 = plan.pools.find((p) => p.symbol === "TSLA");
  const tslaPos10 = await read(tslaV, stockAbi, "position");
  check("day 10's gap: shorts crowded in TSLA, so the stable vault leaves its hedge (below 1 % on its side); the stock vault waits — the lead shows first in this queue (streak 1: a close later), never both in",
    g10.final && g10.stable.action === "exit" && /stable TSLA: asked to exit/.test(k.text) && g10.stock.action === "wait" && /shorts ahead \d+% for 0 closes; enters after 1/.test(g10.stock.reason) && tslaPos10.unfilled === 0n,
    JSON.stringify([g10.streak, g10.others, g10.stable, g10.stock]).slice(0, 700));
  const room10 = await read(tslaV, stockAbi, "ownUsdc");
  const d10 = await settleDay(10);
  const day10 = await read(tslaV, stockAbi, "day", [10n]), st10 = JSON.parse(fs.readFileSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-streaks.json"), "utf8")).pools[low(pools.TSLA.pool)];
  const tslaStock10 = await read(tslaV, stockAbi, "stockHeld");
  check("day 10's close prices the seed's top-ups (TSLA: $3,000, NVDA: $500 + 5 NVDAc, stable: $100); TSLA's stock vault buys its half at the live price within its turnover cap (the deposit's own allowance); TSLA's short streak is 1 at 3 %",
    day10.priced && day10.depUsdc >= 3_000n * USD && (await read(sv("NVDA"), stockAbi, "day", [10n])).priced && (await read(STABLE, stableAbi, "day", [BigInt(C(10))])).priced &&
    /TSLA[^\n]*stock: bought [\d.,]+ for \$[\d.,]+ at the live price/.test(d10.k.text) && tslaStock10 > 8n * ONE && st10.short === 1 && st10.enterBps === 300 && !keeperAlerts().some((a) => /TSLA[^]*does not fit/.test(a.title)),
    `own USDC before ${usd(room10)}, stock ${tok(tslaStock10)}, streak ${JSON.stringify(st10)} || ${d10.k.text.split("\n").filter((l) => /TSLA/.test(l)).slice(-5).join(" | ").slice(0, 700)}`);
  await warp(C(11) - LEAD + 30);
  k = keeper();
  plan = JSON.parse(fs.readFileSync(path.join(keeperData, "perp/anvil", low(STABLE), "vault-plan.json"), "utf8"));
  const g11 = plan.pools.find((p) => p.symbol === "TSLA"), pos11 = await read(tslaV, stockAbi, "position"), own11 = await read(tslaV, stockAbi, "ownUsdc"), lv10 = await read(pools.TSLA.pool, perpAbi, "lastValue");
  const L11 = BigInt(g11.others.long), S11 = BigInt(g11.others.short), T11 = L11 + S11, vstar = (() => { const n = T11 * T11 + T11 * (S11 - L11); let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x - T11; })();   // T(√(1+r) − 1), floor √ by Newton from above
  check("day 11's gap: the TSLA stock vault fills the long side with V* (about half the lead), more than the seed's first $1,000 could, within 1x; the stable vault stays out (never both in)",
    g11.final && g11.stock.action === "enter" && pos11.unfilled > 0n && pos11.unfilled === BigInt(g11.stock.amount) && (pos11.unfilled === vstar || /capped/.test(g11.stock.reason)) && pos11.unfilled > 3n * ONE &&
    pos11.unfilled * lv10 / 10n ** 10n <= own11 * 105n / 100n && ["stay-out", "wait"].includes(g11.stable.action) && (await read(STABLE, stableAbi, "position", [pools.TSLA.pool])).unfilled === 0n,
    `${tok(pos11.unfilled)} (V* ${tok(vstar)}) worth ${usd(pos11.unfilled * lv10 / 10n ** 10n)} vs own ${usd(own11)}; ${JSON.stringify([g11.stock, g11.stable]).slice(0, 500)}`);
  const d11 = await settleDay(11);
  check("day 11's close fills it: the TSLA stock vault is in Long 2x", (await read(tslaV, stockAbi, "position")).tokLo > 3n * ONE && d11.k.code === 0, d11.k.text.slice(-400));

  // ---------------------------------------------------------------- the keeper's own record
  const klog = fs.readFileSync(path.join(DIR, "keeper.log"), "utf8");
  // the alerts this scenario called for: a held close, the removed pool's recovery and its end, a trade over the cap
  const bad = keeperAlerts().filter((a) => !/does not fit the day's limit|close of day 6 is held|close of day 8 is held \(moved\)|close of META is no longer held|deposits into the stable vault are refused|removed pool NVDA is recovered/.test(a.title));
  check("the keeper raised no other alert (no failure, no missed gap, no stale publish, nothing stuck)", bad.length === 0, bad.map((a) => a.title).join(" | ").slice(0, 600));
  check("no keeper run failed", !/FAILED/.test(klog), klog.split("\n").filter((l) => /FAILED/.test(l)).slice(0, 3).join(" | "));
}

main().then(() => {
  fs.writeFileSync(path.join(DIR, "results.json"), JSON.stringify({ passed: results.filter((r) => r.ok).length, failed: failures, results }, null, 1));
  log(`${results.filter((r) => r.ok).length} passed, ${failures} failed (${DIR}/results.json)`);
  process.exit(failures ? 1 : 0);
}, (e) => {
  fs.writeFileSync(path.join(DIR, "results.json"), JSON.stringify({ passed: results.filter((r) => r.ok).length, failed: failures + 1, error: String(e?.stack ?? e), results }, null, 1));
  log("ERROR", e?.stack ?? e);
  process.exit(1);
});
