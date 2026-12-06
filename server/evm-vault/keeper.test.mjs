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
const PORT = 56547, RPC = `http://127.0.0.1:${PORT}`, ANVIL = path.join(os.homedir(), ".foundry/bin/anvil"), CAST = path.join(os.homedir(), ".foundry/bin/cast");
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
async function startAnvil() {
  if (anvil) return;
  anvil = spawn(ANVIL, ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  anvil.unref();
  for (let i = 0; i < 100; i++) { try { if ((await rpc("eth_blockNumber")).result) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
}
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
  // a run that never finished (killed at its timeout) leaves its marker: the next run records it in its failing
  // streak — no alert of its own (the wrapper alerted the kill: fix review K5)
  fs.writeFileSync(path.join(dir, "run-started.json"), JSON.stringify({ at: 1, pid: 1 }));
  fs.writeFileSync(path.join(d, "spool.jsonl"), "");
  fs.rmSync(path.join(d, "ns.json"), { force: true });
  spawnSync(process.execPath, [path.join(REPO, "server/evm-vault/keeper.mjs")], { cwd: d, env, encoding: "utf8", timeout: 60_000 });
  const sp = fs.readFileSync(path.join(d, "spool.jsonl"), "utf8");
  assert.ok(!sp.includes("did not finish"), "no second alert for a kill");
  assert.ok(sp.includes("the keeper cannot run"), "its own failure still alerts");
  assert.ok(!fs.existsSync(path.join(dir, "run-started.json")), "the marker was taken up");
});

test("a node that keeps dropping the cancels: the fee never passes the cap (gwei and a share of the key's ETH), at most 3 records a nonce, a refused one is never kept nor outbid, at the cap a human is asked; more ETH and a node that behaves clear it (fix review K2/S1)", { skip: !fs.existsSync(ANVIL) && "no anvil" }, async () => {
  await startAnvil();
  const V = await import("./vchain.mjs");
  const run = await import("./run.mjs");
  const { parseConfig } = await import("./config.mjs");
  run.configure(parseConfig({ CLUSTER: "k-local", EVM_CHAIN: "k-local", VAULT_INFLIGHT_SECS: "60", VAULT_MAX_FEE_GWEI: "50", VAULT_MAX_FEE_BALANCE_BPS: "1000" }).cfg);
  const { publicClient } = await import("../evm/chain.mjs");
  const w = V.walletFrom(keyFile(8)), me = w.address.toLowerCase();
  const dataRoot = path.join(S, "data-k2"), F = path.join(run.dataDir(dataRoot), "vault-inflight.json");
  const BAL = 1_050_000_000_000_000n;   // 0.00105 ETH: 10 % of it pays 21,000 gas at 5 gwei — the cap
  const CAP = (BAL * 1000n) / 10_000n / 21_000n;
  await rpc("anvil_setBalance", [w.address, "0x" + BAL.toString(16)]);
  await rpc("anvil_setNextBlockBaseFeePerGas", ["0x" + (10_000_000n).toString(16)]);   // 0.01 gwei, as on Base
  await rpc("evm_mine");
  await rpc("evm_setAutomine", [false]);
  const pend = async () => Object.values((await rpc("txpool_content")).result.pending ?? {}).flatMap((o) => Object.values(o)).map((t) => t.hash);
  const dropAll = async () => { for (const h of await pend()) await rpc("anvil_dropTransaction", [h]); };
  const nonce = await publicClient.getTransactionCount({ address: w.address });
  const f0 = 20_000_000n;   // 0.02 gwei
  const h0 = await w.client.sendTransaction({ account: w.account, to: w.address, value: 0n, gas: 21_000n, nonce, maxFeePerGas: f0, maxPriorityFeePerGas: f0 });
  const age = (secs) => fs.writeFileSync(F, JSON.stringify(JSON.parse(fs.readFileSync(F, "utf8")).map((x) => ({ ...x, at: x.at - secs }))));
  fs.writeFileSync(F, JSON.stringify([{ hash: h0, from: w.address, nonce, at: Math.floor(Date.now() / 1000) - 400, maxFeePerGas: String(f0), maxPriorityFeePerGas: String(f0), label: "perpExit" }]));
  // a refused replacement: the pending transaction pays more than the record says, the cancel at record x 1.3 is
  // "underpriced" — it is not kept (k04: it used to be, and the next was priced over it)
  await dropAll();
  const hi = await w.client.sendTransaction({ account: w.account, to: w.address, value: 0n, gas: 21_000n, nonce, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 3_000_000_000n });
  await run.inflightCheck(dataRoot, [w]);
  assert.deepEqual(JSON.parse(fs.readFileSync(F, "utf8")).map((x) => x.hash), [h0], "the refused cancel is not on record");
  assert.ok(spool().some((a) => /could not be replaced/.test(a.title)), JSON.stringify(spool().map((a) => a.title)));
  assert.deepEqual(await pend(), [hi]);
  // from here the node drops everything it is sent: the keeper bumps, never past the cap
  await dropAll();
  const fees = [];
  for (let i = 0; i < 12; i++) {
    age(200);
    const busy = await run.inflightCheck(dataRoot, [w]);
    assert.ok(busy.has(me));
    const l = JSON.parse(fs.readFileSync(F, "utf8"));
    assert.ok(l.length <= 3, `at most 3 records a nonce (run ${i}: ${l.length})`);
    assert.ok(l.every((x) => !/cancel of/.test(x.label ?? "")), "no recursive labels");
    for (const x of l) assert.ok(BigInt(x.maxFeePerGas) <= CAP, `a fee past the cap: ${x.maxFeePerGas} > ${CAP}`);
    fees.push(BigInt(l.reduce((a, x) => (x.at > a.at ? x : a)).maxFeePerGas));
    await dropAll();
    await rpc("evm_mine");
  }
  for (let i = 1; i < fees.length; i++) assert.ok(fees[i] >= fees[i - 1], "the fee only rises");
  assert.equal(fees.at(-1), fees.at(-2), "at the cap it stops sending");
  const human = spool().filter((a) => /needs a human/.test(a.title));
  assert.equal(human.length, 1, "one alert (throttled), not one a run");
  assert.ok(/send Base ETH to/.test(human[0].body) && /unstick --key \S+base-vault-keeper\.key --nonce \d+/.test(human[0].body), human[0].body);
  // the key gets ETH and the node behaves again: the next replacement goes out at a fee that outbids the last one
  await rpc("anvil_setBalance", [w.address, "0x" + (10n ** 17n).toString(16)]);
  await rpc("evm_setAutomine", [true]);
  age(200);
  await run.inflightCheck(dataRoot, [w]);
  await rpc("evm_mine");
  assert.equal((await run.inflightCheck(dataRoot, [w])).size, 0, "the cancel took the nonce: the key sends again");
  assert.equal(await publicClient.getTransactionCount({ address: w.address }), nonce + 1);
});

test("base-vault-init.mjs unstick: a dry run says what it would send; --yes cancels the stuck nonce; a used nonce is done", { skip: !fs.existsSync(ANVIL) && "no anvil" }, async () => {
  await startAnvil();
  await rpc("evm_setAutomine", [false]);
  const V = await import("./vchain.mjs");
  const w = V.walletFrom(keyFile(9));
  const h = await w.client.sendTransaction({ account: w.account, to: w.address, value: 0n, gas: 21_000n, nonce: 0, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1n });
  await rpc("anvil_dropTransaction", [h]);
  await rpc("evm_setAutomine", [true]);
  const init = (...a) => spawnSync(process.execPath, [path.join(REPO, "scripts/base-vault-init.mjs"), "unstick", "--key", keyFile(9), ...a], { env: process.env, encoding: "utf8", timeout: 60_000 });
  let r = init("--nonce", "0", "--max-fee-gwei", "3");
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /would: cancel .* nonce 0 .* at 3 gwei/);
  r = init("--nonce", "0", "--max-fee-gwei", "3", "--yes");
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /mined in block/);
  r = init("--nonce", "0", "--max-fee-gwei", "3", "--yes");
  assert.match(r.stdout, /done: .* nonce 0 is already used/);
  assert.ok(!/[0-9a-f]{64}/i.test(r.stdout.replace(/0x[0-9a-f]{64}/gi, "")), "no key printed");
});

test("a gap as /api/health shows it never carries the keeper's notes (its error text: paths, reasons) — fix review S2", async () => {
  const { publicGap } = await import("./status.mjs");
  const g = { day: 20800, cutoff: 1796000000, at: 1, result: "missed", concluded: true, vaults: { stable: { action: "enter", amount: "5000000000", done: "0", left: true, note: "stable NVDA: gap action FAILED: perpEnter: the in-flight record cannot be written (EACCES: permission denied, open '/tmp/keeper-home/data/x.tmp')" }, stock: { action: "<b>x</b>", amount: "1e9", done: 7, left: "yes" } } };
  const p = publicGap(g);
  assert.deepEqual(p, { day: 20800, cutoff: 1796000000, result: "missed", vaults: { stable: { action: "enter", amount: "5000000000", done: "0", left: true }, stock: { action: null, amount: null, done: null, left: false } } });
  assert.ok(!JSON.stringify(p).includes("keeper-home"), "no path");
  assert.equal(publicGap(null), null); assert.equal(publicGap("x"), null);
  const site = fs.readFileSync(path.join(REPO, "server/evm/perp-site.mjs"), "utf8");
  assert.match(site, /const gap = publicGap;/, "the site passes the gaps of a status file through the same filter (it may be an older keeper's)");
});

test("a held close: a pool's dispute window below the floor says how to fix it and never gives a release time; a young proposal is not alerted (fix review K4)", async () => {
  const run = await import("./run.mjs");
  const V = await import("./vchain.mjs");
  const v = { kind: V.STOCK, minDisputeSecs: 3600, maxMoveBps: 2500, closeDelaySecs: 86_400, guard: { ref: 10_000_000_000n } };
  const P = { pool: { symbol: "NVDA", address: "0x3333333333333333333333333333333333333333" }, st: { disputeWindowSecs: 1800 } };
  // the contracts' own reason 4 (VaultPools HELD_WINDOW), until 0
  let n = run.heldNote(v, P, 7, { why: 4, value: 10_100_000_000n, until: 0 });
  assert.ok(n.alert, "alerted: time never releases it");
  assert.match(n.alert.title, /dispute window is below the floor/); assert.equal(n.rec.reason, "window");
  assert.match(n.alert.body, /setDisputeWindow\(3600\) on 0x3333/); assert.match(n.alert.body, /close ack NVDA --vault stock/);
  assert.ok(!/released by itself|priced from|1970/.test(n.alert.body), n.alert.body);
  assert.equal(n.rec.until, null);
  n = run.heldNote(v, { ...P, st: { disputeWindowSecs: 3600 } }, 7, { why: 1, value: 10_100_000_000n, until: 2_000_000_000 });
  assert.equal(n.alert, null, "a proposal younger than the floor releases itself within the hour: status only");
  n = run.heldNote(v, { ...P, st: { disputeWindowSecs: 3600 } }, 7, { why: 2, value: 13_000_000_000n, until: 2_000_000_000 });
  assert.match(n.alert.body, /priced by itself at 2033-05-18T03:33:20.000Z/);
});

test("replacementFees: 30 % over the base the node took, 25 % over the chain, the lower of the two caps", async () => {
  const { replacementFees } = await import("./vchain.mjs");
  const g = 1_000_000_000n;
  let f = replacementFees({ base: { maxFeePerGas: String(g), maxPriorityFeePerGas: String(g / 10n) }, now: { maxFeePerGas: g / 2n, maxPriorityFeePerGas: g / 100n }, capWei: 10n * g, balanceWei: 10n ** 18n, balanceBps: 1000 });
  assert.equal(f.fee, 1_300_000_000n); assert.equal(f.prio, 130_000_000n); assert.equal(f.capped, false);
  f = replacementFees({ base: null, now: { maxFeePerGas: 4n * g, maxPriorityFeePerGas: g }, capWei: 10n * g, balanceWei: 10n ** 18n, balanceBps: 1000 });
  assert.equal(f.fee, 5n * g, "25 % over what the chain asks");
  f = replacementFees({ base: { maxFeePerGas: String(9n * g) }, now: null, capWei: 10n * g, balanceWei: 10n ** 18n, balanceBps: 1000 });
  assert.equal(f.fee, 10n * g); assert.equal(f.capped, true, "VAULT_MAX_FEE_GWEI");
  f = replacementFees({ base: { maxFeePerGas: String(g) }, now: null, capWei: 10n * g, balanceWei: 21_000n * g * 10n, balanceBps: 500 });
  assert.equal(f.fee, g / 2n); assert.equal(f.capped, true, "5 % of the key's ETH for 21,000 gas");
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
  await startAnvil();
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
