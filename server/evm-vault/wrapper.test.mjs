// node --test server/evm-vault/wrapper.test.mjs — the Tokyo root wrapper of the Base keeper (scripts/base-vault-keeper-
// cron.sh, the Base keeper's own user since audit 2026-12-03 whitebox-app #1) and the shared publisher in its EVM mode (scripts/solana-vault-publish.py --kind evm), in a sandbox against a
// hostile keeper, as server/solana-vault/wrapper.test.mjs does for the Solana one. Fake systemd-run, pkill, scp, ssh,
// notifier and desk restock on the wrapper's *_BIN variables; nothing leaves this host, no real key.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const S = fs.mkdtempSync(path.join(os.tmpdir(), "bvault-wrapper-test-"));
const H = path.join(S, "home"), BIN = path.join(S, "bin"), REMOTE = path.join(S, "remote"), OUT = path.join(S, "publish"), ROOTSEC = path.join(S, "rootsecrets");
const STABLE = "0x8a791620dd6260079bf849dc5567adc3f2fdc318", OTHER = "0x1111111111111111111111111111111111111111";
const RPC = "https://base-rpc.example/very-secret-key-123";
const holders = [];
process.on("exit", () => { for (const h of holders) try { h.kill("SIGKILL"); } catch {} fs.rmSync(S, { recursive: true, force: true }); });
for (const d of [`${H}/app/server/evm-vault`, `${H}/app/server/evm`, `${H}/app/evm/abi`, `${H}/keys`, `${H}/data`, `${H}/spool`, BIN, ROOTSEC, ...[STABLE, OTHER].map((p) => `${REMOTE}/data/perp/base-sepolia/${p}`)]) fs.mkdirSync(d, { recursive: true });
for (const k of ["base-vault-keeper.key", "base-vault-desk.key"]) fs.writeFileSync(`${H}/keys/${k}`, "not a real key", { mode: 0o600 });
fs.writeFileSync(`${H}/keys/base-sepolia-rpc`, `${RPC}\n`, { mode: 0o600 });
for (const k of ["base-vault-seed.key", "base-vault-desk.key"]) fs.writeFileSync(`${ROOTSEC}/${k}`, "not a real key", { mode: 0o600 });
fs.writeFileSync(`${H}/app/evm/abi/StableVault.json`, "[]");
// the reviewed config, root's: the publisher takes the stable vault from here, never from the keeper's directories
fs.writeFileSync(`${H}/app/server/evm/chains.json`, JSON.stringify({ "base-sepolia": { stableVault: "0x8A791620dd6260079BF849Dc5567aDC3F2FdC318", perps: [{ symbol: "NVDA", pool: "0x" + "a".repeat(40) }, { symbol: "TSLA", pool: "0x" + "b".repeat(40) }, { symbol: "META", pool: "0x" + "c".repeat(40), retired: true }] } }), { mode: 0o644 });
fs.writeFileSync(path.join(S, "secret.txt"), JSON.stringify({ stable: { vault: STABLE }, at: 1, root: "secret" }));
const sh = (name, body) => fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
sh("systemd-run", `printf '%s\\n' "$@" > '${S}/sysrun-args'; while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done; shift; exec "$@"`);
sh("pkill", `echo "$@" > '${S}/pkill-args'; [ -e '${S}/pkill-hit' ]`);
sh("scp", `printf '%s\\n' "$*" >> '${S}/remote-args'; while [ $# -gt 0 ]; do case "$1" in -q) shift;; -o|-i) shift 2;; *) break;; esac; done
for a in "$@"; do last="$a"; done
dir="$FAKE_REMOTE/\${last#*:}"; [ -d "$dir" ] || { echo "scp: $dir: No such file or directory" >&2; exit 1; }
n=$#; i=1; for a in "$@"; do [ $i -lt $n ] && cp "$a" "$dir"; i=$((i+1)); done`);
sh("ssh", `printf '%s\\n' "$*" >> '${S}/remote-args'; while [ $# -gt 0 ]; do case "$1" in -o|-i) shift 2;; *) break;; esac; done
shift; cd "$FAKE_REMOTE" && sh -c "$*"`);
sh("notify", `printf '%s\\0' "$1" "$2" "$3" >> '${S}/alerts.bin'`);
const alerts = () => { try { const p = fs.readFileSync(path.join(S, "alerts.bin"), "utf8").split("\0"); const o = []; for (let i = 0; i + 2 < p.length; i += 3) o.push({ title: p[i], body: p[i + 1], key: p[i + 2] }); return o; } catch { return []; } };
fs.writeFileSync(`${H}/app/server/evm-vault/desk-restock.mjs`, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(S + "/restock-env.json")}, JSON.stringify(process.env)); console.log("[desk restock] desk stocked");`);
// the keeper as a compromised one would behave
fs.writeFileSync(`${H}/app/server/evm-vault/keeper.mjs`, `import fs from "node:fs";
const H = ${JSON.stringify(H)}, S = ${JSON.stringify(S)};
const fds = fs.readdirSync("/proc/self/fd").map((n) => { try { return fs.readlinkSync("/proc/self/fd/" + n); } catch { return ""; } });
fs.writeFileSync(S + "/keeper-seen.json", JSON.stringify({ env: process.env, fds }));
console.log("talking to " + fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").trim());
const dir = (p) => { const d = H + "/data/perp/base-sepolia/" + p; fs.mkdirSync(d, { recursive: true }); return d; };
const a = dir(${JSON.stringify(STABLE)});
fs.writeFileSync(a + "/vault-plan.json", JSON.stringify({ at: 1796250000, final: false, pools: [], stable: { vault: "0x8A791620dd6260079BF849Dc5567aDC3F2FdC318", navUsd: "1" } }));
fs.writeFileSync(a + "/vault-history.json", JSON.stringify({ stable: ${JSON.stringify(STABLE)}, closes: [{ key: 1 }], stock: {} }));
try { fs.symlinkSync(S + "/secret.txt", a + "/vault-status.json"); } catch {}
const x = dir(${JSON.stringify(OTHER)});   // a well-formed vault of its own invention
fs.writeFileSync(x + "/vault-plan.json", JSON.stringify({ at: 1, stable: { vault: ${JSON.stringify(OTHER)} } }));
const line = (o) => fs.appendFileSync(H + "/spool/alerts.jsonl", JSON.stringify(o) + "\\n");
line({ at: 1, title: "SharePot [base-sepolia] · Vaults base-sepolia TSLA: the vaults missed day 9's close", body: "see https://evil.example", key: "base-sepolia:vault-missed-base-sepolia-TSLA-9" });
line({ at: 1, title: "SharePot [base-sepolia] · Vaults base-sepolia: the keeper is low on ETH", body: "b", key: "base-sepolia:vault-keeper-eth-base-sepolia-desk" });
if (fs.existsSync(S + "/fake-record")) fs.writeFileSync(a + "/failing-vault.json", JSON.stringify({ since: 1, runs: 1 }));
process.exit(Number(fs.existsSync(S + "/fake-exit") ? fs.readFileSync(S + "/fake-exit", "utf8") : 0));
`);

const run = (extra = {}) => spawnSync("bash", [path.join(REPO, "scripts/base-vault-keeper-cron.sh")], { encoding: "utf8", env: {
  PATH: process.env.PATH, SECRET_PARENT: "root-only", KEEPER_USER: "nobody", KEEPER_HOME: H, KEEPER_NODE: process.execPath, KEEPER_LOG: path.join(S, "wrapper.log"),
  KEEPER_LOCK: path.join(S, "wrapper.lock"), PUBLISH_DIR: OUT, PUBLISH_PY: path.join(REPO, "scripts/solana-vault-publish.py"), SYSTEMD_RUN_BIN: path.join(BIN, "systemd-run"),
  PKILL_BIN: path.join(BIN, "pkill"), NOTIFY_BIN: path.join(BIN, "notify"), SCP_BIN: path.join(BIN, "scp"), SSH_BIN: path.join(BIN, "ssh"), SITE_HOST: "sharepot@site.invalid",
  SITE_KEY: path.join(S, "no-key"), ROOT_SECRETS: ROOTSEC, ROOT_RPC_FILE: path.join(ROOTSEC, "none"), FAKE_REMOTE: REMOTE, SHAREPOT_OPS_ENV: path.join(S, "no-ops.env"), ...extra } });
const remote = (v, f) => path.join(REMOTE, "data/perp/base-sepolia", v, f);
const logText = () => fs.readFileSync(path.join(S, "wrapper.log"), "utf8");

test("the Base keeper runs as its own user (vaultkeeper-base, its own home), never the Solana keeper's", () => {
  const src = fs.readFileSync(path.join(REPO, "scripts/base-vault-keeper-cron.sh"), "utf8");
  assert.match(src, /U=\$\{KEEPER_USER:-vaultkeeper-base\} H=\$\{KEEPER_HOME:-\$\{SHAREPOT_BASE_KEEPER_HOME:-\}\}/);
  assert.ok(!/SOLANA_KEEPER_HOME/.test(src), "the Solana keeper's home is not the Base wrapper's business");
  assert.ok(!/vaultkeeper-user\.lock/.test(src), "no lock shared with the Solana wrapper: its own user, its own clean-up");
  const setup = fs.readFileSync(path.join(REPO, "scripts/base-vault-keeper-setup.sh"), "utf8");
  assert.match(setup, /U=vaultkeeper-base H=\$SHAREPOT_BASE_KEEPER_HOME /); assert.match(setup, /SOL_U=vaultkeeper SOL_H=\$SHAREPOT_SOLANA_KEEPER_HOME\n/);
  assert.match(setup, /\$SOL_U can read/); assert.match(setup, /\$U can read \$f/);
});

test("the Base keeper gets nothing of root's: its own keys and spool, no lock fd, no seed key, no RPC URL in its environment", () => {
  const r = run();
  assert.equal(r.status, 0, logText());
  const seen = JSON.parse(fs.readFileSync(path.join(S, "keeper-seen.json"), "utf8"));
  assert.ok(!seen.fds.some((l) => /wrapper\.lock/.test(l)), seen.fds.join(" "));
  assert.ok(!("SECRET_PARENT" in seen.env) && !("RESTOCK_KEY_FILE" in seen.env) && !("SITE_KEY" in seen.env), Object.keys(seen.env).join(","));
  assert.equal(seen.env.EVM_CHAIN, "base-sepolia"); assert.equal(seen.env.CLUSTER, "base-sepolia");
  assert.equal(seen.env.VAULT_KEEPER_KEY_FILE, `${H}/keys/base-vault-keeper.key`); assert.equal(seen.env.VAULT_DESK_KEY_FILE, `${H}/keys/base-vault-desk.key`);
  assert.equal(seen.env.NOTIFY_SPOOL, `${H}/spool/alerts.jsonl`); assert.equal(seen.env.TELEGRAM_CONFIG, "/nonexistent");
  assert.ok(!Object.values(seen.env).some((v) => String(v).includes("very-secret")));
  assert.match(logText(), /talking to <rpc>/); assert.ok(!logText().includes("very-secret"));
  const sysrun = fs.readFileSync(path.join(S, "sysrun-args"), "utf8").split("\n");
  assert.ok(sysrun.includes("--scope") && sysrun.includes("--uid=nobody") && sysrun.includes("MemoryMax=768M"));
});

test("Base Sepolia's thresholds reach the keeper under the wrapper's empty environment: from network-settings.json in its own app copy, not from cron or a shell (blind review of proposal 3, trap 1)", () => {
  // exactly what the wrapper gave the keeper (`env -i` + its own list), the real keeper, `plan` (sends and writes
  // nothing); an RPC that answers nothing: only its settings line is looked at
  const seen = JSON.parse(fs.readFileSync(path.join(S, "keeper-seen.json"), "utf8")).env;
  assert.ok(!Object.keys(seen).some((k) => /^VAULT_(ENTER|EXIT)_BPS$|^VAULT_STREAK$/.test(k)), "the wrapper sets no threshold");
  const rpcFile = path.join(S, "dead-rpc"); fs.writeFileSync(rpcFile, "http://127.0.0.1:1\n");
  const r = spawnSync(process.execPath, [path.join(REPO, "server/evm-vault/keeper.mjs"), "plan"], { cwd: S, encoding: "utf8", timeout: 90_000,
    env: { ...seen, PATH: process.env.PATH, EVM_RPC_FILE: rpcFile, DATA_DIR: path.join(S, "plan-data"), NOTIFY_SPOOL: path.join(S, "plan-spool.jsonl"), NOTIFY_STATE: path.join(S, "plan-ns.json"), VAULT_RUN_DEADLINE_SECS: "10" } });
  assert.match(r.stdout, /settings: a vault enters once its side is 3% ahead for 1 close in a row and leaves below 1% \(VAULT_ENTER_BPS, VAULT_EXIT_BPS, VAULT_STREAK from network-settings\.json base-sepolia\)/, r.stdout + r.stderr);
  // a variable set by hand still wins (and a typo in one still stops it)
  const r2 = spawnSync(process.execPath, [path.join(REPO, "server/evm-vault/keeper.mjs"), "plan"], { cwd: S, encoding: "utf8", timeout: 90_000,
    env: { ...seen, PATH: process.env.PATH, EVM_RPC_FILE: rpcFile, DATA_DIR: path.join(S, "plan-data"), NOTIFY_SPOOL: path.join(S, "plan-spool.jsonl"), NOTIFY_STATE: path.join(S, "plan-ns.json"), VAULT_RUN_DEADLINE_SECS: "10", VAULT_ENTER_BPS: "2000", VAULT_EXIT_BPS: "500", VAULT_STREAK: "3" } });
  assert.match(r2.stdout, /settings: a vault enters once its side is 20% ahead for 3 closes in a row and leaves below 5%\n/, r2.stdout + r2.stderr);
});

test("root restocks the desk with the seed key the keeper never sees", () => {
  const env = JSON.parse(fs.readFileSync(path.join(S, "restock-env.json"), "utf8"));
  assert.equal(env.RESTOCK_KEY_FILE, `${ROOTSEC}/base-vault-seed.key`); assert.equal(env.VAULT_DESK_KEY_FILE, `${ROOTSEC}/base-vault-desk.key`);
  assert.equal(env.EVM_CHAIN, "base-sepolia"); assert.ok(!("SECRET_PARENT" in env) && !("EVM_RPC_FILE" in env));
});

test("publish (EVM): only the configured stable vault's checked files go to the site; a link and a vault the keeper made up do not", () => {
  for (const f of ["vault-plan.json", "vault-history.json"]) assert.equal(fs.readFileSync(remote(STABLE, f), "utf8"), fs.readFileSync(`${H}/data/perp/base-sepolia/${STABLE}/${f}`, "utf8"));
  assert.ok(!fs.existsSync(remote(STABLE, "vault-status.json")), "a link to root's file was published");
  assert.deepEqual(fs.readdirSync(path.dirname(remote(OTHER, "x"))), [], "a vault not in the config went somewhere");
  assert.ok(!fs.existsSync(path.join(OUT, OTHER)));
  assert.match(logText(), /refused/);
});

test("its alerts come from its own spool, with root's keys by kind", () => {
  const a = alerts().filter((x) => !/held back/.test(x.title));
  assert.equal(a.length, 2, JSON.stringify(a));
  assert.equal(a[0].key, "vaultkeeper:base-sepolia-TSLA-missed"); assert.match(a[0].body, /https\[:\]\/\/evil/);
  assert.equal(a[1].key, "vaultkeeper:base-sepolia-all-keeper-eth");
  assert.equal(fs.statSync(`${H}/spool/alerts.jsonl`).size, 0);
});

test("a keeper that dies before recording anything is still heard (killed, another exit code, an exit 1 it did not record); an exit 1 it recorded is never a second alert (fix review K5)", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.writeFileSync(path.join(S, "fake-exit"), "124");
  run();
  assert.ok(alerts().some((x) => /killed by its timeout/.test(x.title) && x.key === "vaultkeeper:base-sepolia-wrapper-killed"), JSON.stringify(alerts().map((x) => x.title)));
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.writeFileSync(path.join(S, "fake-exit"), "1");
  run();
  assert.ok(alerts().some((x) => /failed without recording it/.test(x.title) && x.key === "vaultkeeper:base-sepolia-wrapper-unrecorded"), "an exit 1 with nothing written: at once");
  // the keeper records its failure itself (its failing file): its own streak alerts, the wrapper stays quiet
  fs.writeFileSync(path.join(S, "fake-record"), "1");
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  for (let i = 0; i < 3; i++) run();
  assert.deepEqual(alerts().filter((x) => /wrapper-(rc|unrecorded|killed)$/.test(x.key)), [], JSON.stringify(alerts().map((x) => x.title)));
  assert.match(logText(), /keeper exit 1, recorded by the keeper itself/);
  fs.writeFileSync(path.join(S, "fake-exit"), "3");
  run();
  assert.ok(alerts().some((x) => /the keeper exited 3/.test(x.title) && x.key === "vaultkeeper:base-sepolia-wrapper-rc"), "an exit the keeper never gives itself: at once");
  fs.rmSync(path.join(S, "fake-exit")); fs.rmSync(path.join(S, "fake-record"));
  run();
  assert.equal(fs.readFileSync(path.join(OUT, "keeper-fails"), "utf8").trim(), "0", "a good run resets the count");
});

test("a wrapper that cannot run the keeper says so (exit 2): a missing key, the seed key or a Solana key in the keeper's reach", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.renameSync(`${H}/keys/base-vault-desk.key`, `${H}/keys/base-vault-desk.key.off`);
  let r = run();
  fs.renameSync(`${H}/keys/base-vault-desk.key.off`, `${H}/keys/base-vault-desk.key`);
  assert.equal(r.status, 2);
  assert.ok(alerts().some((x) => /the keeper cannot run/.test(x.title) && /base-vault-desk\.key is missing/.test(x.body)));
  fs.writeFileSync(`${H}/keys/base-vault-seed.key`, "x");
  r = run();
  fs.rmSync(`${H}/keys/base-vault-seed.key`);
  assert.equal(r.status, 2); assert.match(logText(), /base-vault-seed\.key must not be there/);
  fs.writeFileSync(`${H}/keys/vault-desk.json`, "x");
  r = run();
  fs.rmSync(`${H}/keys/vault-desk.json`);
  assert.equal(r.status, 2); assert.match(logText(), /vault-desk\.json must not be there/);
});

test("this host's paths come from the operator's env file, none from the repo: the keeper's home, node, secrets folder, the site's login and key, the operator folder; without them it refuses and alerts", () => {
  const OPS = path.join(S, "ops"), SEC = path.join(S, "secrets"), NODE_DIR = path.join(S, "node"), envFile = path.join(S, "ops.env");
  for (const d of [OPS, `${SEC}/evm`, `${NODE_DIR}/bin`]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, `${NODE_DIR}/bin/node`);
  fs.copyFileSync(path.join(BIN, "notify"), path.join(OPS, "tg-notify.sh")); fs.chmodSync(path.join(OPS, "tg-notify.sh"), 0o755);
  for (const k of ["base-vault-seed.key", "base-vault-desk.key"]) fs.writeFileSync(`${SEC}/evm/${k}`, "not a real key", { mode: 0o600 });
  fs.writeFileSync(envFile, [`SHAREPOT_OPS_DIR=${OPS}`, `SHAREPOT_SECRETS_DIR=${SEC}`, "SHAREPOT_SITE_HOST=sharepot@192.0.2.10", `SHAREPOT_SITE_KEY=${S}/ops-ssh-key`,
    `SHAREPOT_KEEPER_NODE_DIR=${NODE_DIR}`, `SHAREPOT_BASE_KEEPER_HOME=${H}`, `SHAREPOT_SOLANA_KEEPER_HOME=${S}/not-this-one`, ""].join("\n"), { mode: 0o600 });
  for (const f of ["alerts.bin", "remote-args", "restock-env.json"]) fs.rmSync(path.join(S, f), { force: true });
  const host = { KEEPER_HOME: "", KEEPER_NODE: "", SITE_HOST: "", SITE_KEY: "", ROOT_SECRETS: "", ROOT_RPC_FILE: "" };
  const r = run({ SHAREPOT_OPS_ENV: envFile, ...host, KEEPER_LOG: "", KEEPER_LOCK: "", PUBLISH_DIR: "", NOTIFY_BIN: "" });
  const log = path.join(OPS, "logs/vault-keeper-base-sepolia.log");
  assert.equal(r.status, 0, fs.existsSync(log) ? fs.readFileSync(log, "utf8") : r.stderr);
  assert.match(fs.readFileSync(log, "utf8"), /\[vault wrapper\] keeper exit 0/);
  assert.ok(fs.existsSync(path.join(OPS, "locks/vault-keeper-base-sepolia.lock")) && fs.existsSync(path.join(OPS, "vault-publish-base/keeper-fails")));
  const seen = JSON.parse(fs.readFileSync(path.join(S, "keeper-seen.json"), "utf8"));
  assert.equal(seen.env.HOME, H); assert.equal(seen.env.VAULT_KEEPER_KEY_FILE, `${H}/keys/base-vault-keeper.key`);
  const env = JSON.parse(fs.readFileSync(path.join(S, "restock-env.json"), "utf8"));
  assert.equal(env.RESTOCK_KEY_FILE, `${SEC}/evm/base-vault-seed.key`); assert.equal(env.VAULT_DESK_KEY_FILE, `${SEC}/evm/base-vault-desk.key`);
  assert.ok(!("EVM_RPC_FILE" in env), "no private RPC file in the secrets folder: the public one");
  const remoteArgs = fs.readFileSync(path.join(S, "remote-args"), "utf8");
  assert.match(remoteArgs, /sharepot@192\.0\.2\.10:data\/perp\/base-sepolia\//); assert.ok(remoteArgs.includes(`-i ${S}/ops-ssh-key`), remoteArgs);
  assert.ok(alerts().length > 0, "the keeper's alerts went through the notifier in the operator folder");
  // no env file: nothing of this host is known, so it refuses (exit 2), names the first missing value and alerts
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  let r2 = run({ ...host, SHAREPOT_OPS_ENV: path.join(S, "no-such.env") });
  assert.equal(r2.status, 2); assert.match(logText(), /SHAREPOT_BASE_KEEPER_HOME is not set .*deploy\/ops-env\.md\); not running/);
  assert.ok(alerts().some((x) => /the keeper cannot run/.test(x.title) && /SHAREPOT_BASE_KEEPER_HOME is not set/.test(x.body)));
  // a file that someone else could write is never read (root sources it)
  fs.chmodSync(envFile, 0o620);
  r2 = run({ SHAREPOT_OPS_ENV: envFile });
  assert.equal(r2.status, 2); assert.match(logText(), /ops\.env is not a file of root's own that only root can write: not read; not running/);
});
