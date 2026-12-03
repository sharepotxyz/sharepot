// node --test server/evm-vault/keeper.test.mjs — the Base keeper's failure paths and its stuck transactions (audit
// 2026-12-03): a keeper that fails before its run loop is recorded and heard (R7); a transaction the node dropped no
// longer blocks its sender forever, it is replaced at its nonce (R16); a send never goes out while a transaction of the
// same sender is pending (I13); a retired pool's dust and its treasury's own fee shares do not keep it alive (清單外-2).
// A local anvil (port 56547) for the chain parts; nothing leaves this host; keys are anvil's public test mnemonic.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const S = fs.mkdtempSync(path.join(os.tmpdir(), "bvault-keeper-test-"));
const PORT = 56547, RPC = `http://127.0.0.1:${PORT}`, ANVIL = "/root/.foundry/bin/anvil", CAST = "/root/.foundry/bin/cast";
const MN = "test test test test test test test test test test test junk";
const chainsFile = path.join(S, "chains.json");
fs.writeFileSync(chainsFile, JSON.stringify({ "k-local": { name: "local", chainId: 31337, rpc: RPC, test: true,
  perps: [{ symbol: "NVDA", pool: "0x3333333333333333333333333333333333333333", token: "0x4444444444444444444444444444444444444444", stockVault: "0x5555555555555555555555555555555555555555", deployBlock: 1 }],
  usdc: "0x1111111111111111111111111111111111111111", stableVault: "0x2222222222222222222222222222222222222222", vaultsDeployBlock: 1 } }));
Object.assign(process.env, { EVM_CHAIN: "k-local", EVM_CHAINS: chainsFile, EVM_RPC: RPC, CLUSTER: "k-local", NOTIFY_SPOOL: path.join(S, "spool.jsonl"), NOTIFY_STATE: path.join(S, "ns.json"), TELEGRAM_CONFIG: "/nonexistent" });
const spool = () => { try { return fs.readFileSync(path.join(S, "spool.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
let anvil = null;
after(() => { try { anvil?.kill("SIGKILL"); } catch {} });
process.on("exit", () => { try { anvil?.kill("SIGKILL"); } catch {} fs.rmSync(S, { recursive: true, force: true }); });
const rpc = (method, params = []) => fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
const keyFile = (i) => { const f = path.join(S, `k${i}`); if (!fs.existsSync(f)) fs.writeFileSync(f, spawnSync(CAST, ["wallet", "private-key", "--mnemonic", MN, "--mnemonic-index", String(i)], { encoding: "utf8" }).stdout.trim(), { mode: 0o600 }); return f; };

test("a keeper that cannot even load its keys records the failure (failing streak, status with the error's kind only) and alerts at once (R7)", () => {
  const d = path.join(S, "k3"); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "bad.key"), "FAKE_not_a_hex_key\n", { mode: 0o600 });
  const env = { ...process.env, EVM_RPC: "http://127.0.0.1:1", DATA_DIR: path.join(d, "data"), VAULT_KEEPER_KEY_FILE: path.join(d, "bad.key"), VAULT_DESK_KEY_FILE: path.join(d, "bad.key"), NOTIFY_SPOOL: path.join(d, "spool.jsonl"), NOTIFY_STATE: path.join(d, "ns.json"), VAULT_RUN_DEADLINE_SECS: "30" };
  const r = spawnSync(process.execPath, [path.join(REPO, "server/evm-vault/keeper.mjs")], { cwd: d, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const dir = path.join(d, "data/perp/k-local/0x2222222222222222222222222222222222222222");
  const st = JSON.parse(fs.readFileSync(path.join(dir, "vault-status.json"), "utf8"));
  assert.equal(st.ok, false); assert.equal(st.error, "keys", "the status names the kind, never the message (no paths)");
  assert.ok(!JSON.stringify(st).includes(d), "no local path in the published status");
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, "failing-vault.json"), "utf8")).since > 0);
  const alerts = fs.readFileSync(path.join(d, "spool.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(alerts.some((a) => /the keeper cannot run/.test(a.title) && /key file/.test(a.body)), JSON.stringify(alerts));
  assert.ok(!fs.existsSync(path.join(dir, "run-started.json")), "a run that ended (badly) leaves no marker");
  // a run that never finished (killed at its timeout) leaves its marker: the next run counts it and alerts
  fs.writeFileSync(path.join(dir, "run-started.json"), JSON.stringify({ at: 1, pid: 1 }));
  fs.writeFileSync(path.join(d, "spool.jsonl"), "");
  spawnSync(process.execPath, [path.join(REPO, "server/evm-vault/keeper.mjs")], { cwd: d, env, encoding: "utf8", timeout: 60_000 });
  assert.ok(fs.readFileSync(path.join(d, "spool.jsonl"), "utf8").includes("did not finish"));
});

test("a retired pool: dust and its treasury's own fee shares do not keep it alive; anyone else's real position or entry does", async () => {
  const { retiredHolds } = await import("../evm/perp.mjs");
  const tiers = [{ held: 0n, shares: 0n }, { held: 21_400_000_000n, shares: 214_000_000_000_000_000_000n }];
  let h = retiredHolds({ tiers, treasuryShares: [0n, 214_000_000_000_000_000_000n], depIns: [], dustRaw: 1_000_000n });
  assert.equal(h.holds, false); assert.equal(h.treasuryOnly, true, "only the treasury's fee shares left: it is told to exit them");
  h = retiredHolds({ tiers: [{ held: 1n, shares: 10_000_000_000n }], treasuryShares: [0n], depIns: [1n], dustRaw: 1_000_000n });
  assert.equal(h.holds, false, "one raw unit no longer keeps a retired pool scheduled forever");
  h = retiredHolds({ tiers, treasuryShares: [0n, 200_000_000_000_000_000_000n], depIns: [], dustRaw: 1_000_000n });
  assert.equal(h.holds, true, "someone else's 1.4 tokens still need settlements to leave");
  assert.equal(retiredHolds({ tiers: [{ held: 0n, shares: 0n }], treasuryShares: [0n], depIns: [5_000_000n], dustRaw: 1_000_000n }).holds, true, "an entry waiting is settled");
});

test("a transaction the node dropped is replaced at its nonce after the expiry and stops blocking its sender (R16); no send while one is pending (I13)", { skip: !fs.existsSync(ANVIL) && "no anvil" }, async () => {
  anvil = spawn(ANVIL, ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  anvil.unref();
  for (let i = 0; i < 100; i++) { try { if ((await rpc("eth_blockNumber")).result) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  const V = await import("./vchain.mjs");
  const run = await import("./run.mjs");
  const { parseConfig } = await import("./config.mjs");
  run.configure(parseConfig({ CLUSTER: "k-local", EVM_CHAIN: "k-local", VAULT_INFLIGHT_SECS: "60" }).cfg);
  const w = V.walletFrom(keyFile(7));
  await rpc("evm_setAutomine", [false]);
  const hash = await w.client.sendTransaction({ account: w.account, to: "0x000000000000000000000000000000000000dEaD", value: 1n, nonce: 0 });
  // a transaction of the sender is pending: no other send may take a nonce now
  await assert.rejects(V.freeNonce(w.address), (e) => e.busy === true);
  await rpc("anvil_dropTransaction", [hash]);   // what a node does to a transaction it evicts
  await rpc("evm_setAutomine", [true]);
  const dataRoot = path.join(S, "data");
  fs.writeFileSync(path.join(run.dataDir(dataRoot), "vault-inflight.json"), JSON.stringify([{ hash, from: w.address, nonce: 0, at: Math.floor(Date.now() / 1000) - 3600, maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000000", label: "perpEnter" }]));
  const busy1 = await run.inflightCheck(dataRoot, [w]);
  assert.ok(busy1.has(w.address.toLowerCase()), "this run: the replacement is out, the sender still waits for it");
  assert.equal(run.runState.inflight.list.length, 2, "the replacement is recorded next to the stuck one");
  assert.ok(spool().some((a) => /unmined for 60 min: replaced/.test(a.title)), JSON.stringify(spool()));
  await rpc("evm_mine");
  const busy2 = await run.inflightCheck(dataRoot, [w]);
  assert.equal(busy2.size, 0, "the cancel took the nonce: the sender sends again (it stayed busy in every run before)");
  assert.equal(run.runState.inflight.list.length, 0);
  assert.equal(await V.freeNonce(w.address), 1);
});
