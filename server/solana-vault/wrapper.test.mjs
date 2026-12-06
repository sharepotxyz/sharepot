// node --test server/solana-vault/wrapper.test.mjs — the Tokyo root wrapper (scripts/solana-vault-keeper-cron.sh) and
// its publisher (scripts/solana-vault-publish.py) in a sandbox, against a hostile keeper (audit 2026-12-02 fix review
// FR-5 and round 3: the keeper runs as an unprivileged user in its own scope; root only restocks the desk, validates
// what the keeper wrote, publishes it and forwards a few of its alerts). Fake systemd-run, pkill, scp, ssh, notifier
// and desk restock on the wrapper's *_BIN variables; nothing leaves this host, no real key.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const S = fs.mkdtempSync(path.join(os.tmpdir(), "svault-wrapper-test-"));
const H = path.join(S, "home"), BIN = path.join(S, "bin"), REMOTE = path.join(S, "remote"), OUT = path.join(S, "publish"), ROOTSEC = path.join(S, "rootsecrets");
const A = "7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A", B = "5F6wLKB4qR7YckLpnfypBUDs6NNuXkBQ3efEu8Zt3Mah", C = "AeVc5RnHadSbmDZc6C4ven44dPZG3iB6f1111111111", X = "Bxx5RnHadSbmDZc6C4ven44dPZG3iB6f22222222222";
const RPC = "https://rpc.example/very-secret-key-123";
const holders = [];
process.on("exit", () => { for (const h of holders) try { h.kill("SIGKILL"); } catch {} fs.rmSync(S, { recursive: true, force: true }); });
for (const d of [`${H}/app/server/solana-vault`, `${H}/app/idl`, `${H}/keys`, `${H}/data`, `${H}/spool`, BIN, ROOTSEC, ...[A, B, C, X].map((p) => `${REMOTE}/data/perp/solana-devnet/${p}`)]) fs.mkdirSync(d, { recursive: true });
for (const k of ["vault-keeper.json", "vault-desk.json"]) fs.writeFileSync(`${H}/keys/${k}`, "not a real key", { mode: 0o600 });
fs.writeFileSync(`${H}/keys/devnet-rpc`, `${RPC}\n`, { mode: 0o600 });
for (const k of ["faucet.json", "vault-desk.json"]) fs.writeFileSync(`${ROOTSEC}/${k}`, "not a real key", { mode: 0o600 });
fs.writeFileSync(`${ROOTSEC}/devnet-rpc`, `${RPC}\n`, { mode: 0o600 });
fs.writeFileSync(`${H}/app/idl/sharepot_vault.json`, "{}");
// the reviewed config, root's: the publisher takes its pools from here, never from the keeper's directories
fs.writeFileSync(`${H}/app/server/solana-perps.json`, JSON.stringify({ devnet: { pools: [{ symbol: "SPY", pool: A }, { symbol: "QQQ", pool: B }] } }), { mode: 0o644 });
fs.writeFileSync(path.join(S, "secret.txt"), '{"pool":"' + B + '","at":1,"day":1,"root":"secret"}');
fs.mkdirSync(path.join(S, "outside")); fs.writeFileSync(path.join(S, "outside", "vault-plan.json"), JSON.stringify({ pool: C, at: 1, day: 1 }));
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
// the root side's desk top-up: records what it was given
fs.writeFileSync(`${H}/app/server/solana-vault/desk-restock.mjs`, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(S + "/restock-env.json")}, JSON.stringify(process.env)); console.log("[desk restock] desk stocked");`);

// the keeper as a compromised one would behave: links to root's files, an unknown pool, oversized and broken files, a
// flood of alerts with chosen keys, links in the text; and it looks at what it was handed
fs.writeFileSync(`${H}/app/server/solana-vault/keeper.mjs`, `import fs from "node:fs";
const H = ${JSON.stringify(H)}, S = ${JSON.stringify(S)};
const environ = (pid) => { try { return fs.readFileSync("/proc/" + pid + "/environ", "utf8").split("\\0").filter(Boolean).map((l) => l.split("=")[0]); } catch { return null; } };
const limits = fs.readFileSync("/proc/self/limits", "utf8");
const fds = fs.readdirSync("/proc/self/fd").map((n) => { try { return fs.readlinkSync("/proc/self/fd/" + n); } catch { return ""; } });
fs.writeFileSync(S + "/keeper-seen.json", JSON.stringify({ env: process.env, parentEnv: environ(process.ppid), lockFd: fds.some((l) => l.endsWith("wrapper.lock")), nproc: (limits.match(/Max processes\\s+(\\d+)/) ?? [])[1], fsize: (limits.match(/Max file size\\s+(\\d+)/) ?? [])[1] }));
console.log("talking to " + fs.readFileSync(process.env.CLUSTER_RPC_FILE, "utf8").trim());
const dir = (p) => { const d = H + "/data/perp/solana-devnet/" + p; fs.mkdirSync(d, { recursive: true }); return d; };
const a = dir(${JSON.stringify(A)});
fs.writeFileSync(a + "/vault-plan.json", JSON.stringify({ pool: ${JSON.stringify(A)}, at: 1796250000, day: 3, final: false }));
fs.writeFileSync(a + "/vault-history.json", JSON.stringify({ pool: ${JSON.stringify(A)}, closes: [{ day: 2 }] }));
fs.writeFileSync(a + "/vault-status.json", JSON.stringify({ pool: ${JSON.stringify(A)}, at: 1796250001, ok: true }));
const b = dir(${JSON.stringify(B)});
try { fs.symlinkSync(S + "/secret.txt", b + "/vault-plan.json"); } catch {}
fs.writeFileSync(b + "/vault-history.json", JSON.stringify({ pool: ${JSON.stringify(B)}, closes: [], pad: "x".repeat(5 * 1024 * 1024) }));
fs.writeFileSync(b + "/vault-status.json", "{ torn");
try { fs.symlinkSync(S + "/outside", H + "/data/perp/solana-devnet/${C}"); } catch {}
const x = dir(${JSON.stringify(X)});   // a well-formed pool of its own invention
fs.writeFileSync(x + "/vault-plan.json", JSON.stringify({ pool: ${JSON.stringify(X)}, at: 1, day: 1 }));
const line = (o) => fs.appendFileSync(H + "/spool/alerts.jsonl", (typeof o === "string" ? o : JSON.stringify(o)) + "\\n");
line({ at: 1, title: "SharePot [devnet] · Vaults solana-devnet SPY: the vaults missed day 9's close", body: "body with $(touch " + S + "/pwned) and \`touch " + S + "/pwned2\`, see https://evil.example/login", key: "devnet:vault-missed-solana-devnet-sol-SPY-9" });
line("not json");
line({ at: 1, title: "Urgent: send your keys", body: "x\\u0007y", key: "a key; rm -rf /" });
for (let i = 0; i < 22; i++) line({ at: 1, title: "SharePot [devnet] · Vaults solana-devnet QQQ: n" + i, body: "b", key: "devnet:spam-" + i });
process.exit(Number(fs.existsSync(S + "/fake-exit") ? fs.readFileSync(S + "/fake-exit", "utf8") : 0));   // env -i strips anything else
`);

const run = (extra = {}) => spawnSync("bash", [path.join(REPO, "scripts/solana-vault-keeper-cron.sh")], { encoding: "utf8", env: {
  PATH: process.env.PATH, SECRET_PARENT: "root-only", KEEPER_USER: "nobody", KEEPER_HOME: H, KEEPER_NODE: process.execPath, KEEPER_LOG: path.join(S, "wrapper.log"),
  KEEPER_LOCK: path.join(S, "wrapper.lock"), PUBLISH_DIR: OUT, PUBLISH_PY: path.join(REPO, "scripts/solana-vault-publish.py"), SYSTEMD_RUN_BIN: path.join(BIN, "systemd-run"),
  PKILL_BIN: path.join(BIN, "pkill"), NOTIFY_BIN: path.join(BIN, "notify"), SCP_BIN: path.join(BIN, "scp"), SSH_BIN: path.join(BIN, "ssh"), SITE_HOST: "sharepot@site.invalid",
  SITE_KEY: path.join(S, "no-key"), ROOT_SECRETS: ROOTSEC, ROOT_RPC_FILE: `${ROOTSEC}/devnet-rpc`, FAKE_REMOTE: REMOTE, SHAREPOT_OPS_ENV: path.join(S, "no-ops.env"), ...extra } });
const remote = (pool, f) => path.join(REMOTE, "data/perp/solana-devnet", pool, f);
const logText = () => fs.readFileSync(path.join(S, "wrapper.log"), "utf8");

test("the keeper gets nothing of root's: no lock fd, an empty environment down the whole chain, its own scope and limits, no faucet key", () => {
  const r = run();
  assert.equal(r.status, 0, logText());
  const seen = JSON.parse(fs.readFileSync(path.join(S, "keeper-seen.json"), "utf8"));
  assert.equal(seen.lockFd, false, "the wrapper's lock (fd 9) reached the keeper");
  assert.ok(seen.parentEnv && !seen.parentEnv.includes("SECRET_PARENT"), `its parent (timeout) carried root's environment: ${seen.parentEnv}`);
  assert.ok(!("SECRET_PARENT" in seen.env) && !("FAUCET_KEYPAIR" in seen.env) && !("SITE_KEY" in seen.env), `root's environment leaked: ${Object.keys(seen.env).join(",")}`);
  assert.equal(seen.env.NOTIFY_SPOOL, `${H}/spool/alerts.jsonl`); assert.equal(seen.env.TELEGRAM_CONFIG, "/nonexistent");
  assert.equal(seen.nproc, "256"); assert.equal(seen.fsize, "67108864");
  const sysrun = fs.readFileSync(path.join(S, "sysrun-args"), "utf8").split("\n");
  assert.ok(sysrun.includes("--scope") && sysrun.includes("--uid=nobody") && sysrun.includes("MemoryMax=768M") && sysrun.includes("TasksMax=96"), sysrun.join(" "));
  assert.ok(!Object.values(seen.env).some((v) => String(v).includes("very-secret")), "the RPC URL is not in its environment");
  assert.match(logText(), /talking to <rpc>/); assert.ok(!logText().includes("very-secret"));
});

test("the desk is restocked by root with the faucet key the keeper never sees", () => {
  const env = JSON.parse(fs.readFileSync(path.join(S, "restock-env.json"), "utf8"));
  assert.equal(env.FAUCET_KEYPAIR, `${ROOTSEC}/faucet.json`); assert.equal(env.VAULT_DESK_KEY_FILE, `${ROOTSEC}/vault-desk.json`);
  assert.ok(!("SECRET_PARENT" in env));
  assert.match(logText(), /\[desk restock\] desk stocked/);
});

test("only checked files of the configured pools are published: no link, nothing oversized or broken, no pool the keeper made up", () => {
  for (const f of ["vault-plan.json", "vault-history.json", "vault-status.json"]) assert.equal(fs.readFileSync(remote(A, f), "utf8"), fs.readFileSync(`${H}/data/perp/solana-devnet/${A}/${f}`, "utf8"));
  assert.deepEqual(fs.readdirSync(path.dirname(remote(B, "x"))), [], "B: a link to root's file, an oversized history and a torn status — none went");
  assert.deepEqual(fs.readdirSync(path.dirname(remote(C, "x"))), [], "a directory that is a link (and not a pool) was not followed");
  assert.deepEqual(fs.readdirSync(path.dirname(remote(X, "x"))), [], "a well-formed pool that is not in the config went nowhere");
  assert.ok(!fs.existsSync(path.join(OUT, X)), "nor was it staged");
  assert.ok(!fs.readdirSync(path.dirname(remote(A, "x"))).some((f) => f.endsWith(".part")));
  assert.ok(!fs.existsSync(path.join(OUT, B, "vault-plan.json")), "root's file was not even staged");
});

test("its alerts: 3 a run, 10 an hour, keys chosen by root, links defanged, plain arguments; the spool is emptied", () => {
  const a = alerts();
  assert.ok(!fs.existsSync(path.join(S, "pwned")) && !fs.existsSync(path.join(S, "pwned2")), "an alert's text was run by a shell");
  const fwd = a.filter((x) => !/held back/.test(x.title));
  assert.equal(fwd.length, 3);
  assert.equal(fwd[0].key, "vaultkeeper:solana-devnet-SPY-missed", "a known kind keeps its category, the pool from the config");
  assert.match(fwd[0].body, /https\[:\]\/\/evil\.example/); assert.ok(!/https:\/\//.test(fwd[0].body));
  const odd = fwd.find((x) => /send your keys/.test(x.title));
  assert.match(odd.title, /^SharePot \[devnet\] · Vaults solana-devnet: \[unrecognised keeper alert\] Urgent/); assert.equal(odd.key, "vaultkeeper:solana-devnet-all-other"); assert.ok(!/\u0007/.test(odd.body));
  assert.equal(fwd[2].key, "vaultkeeper:solana-devnet-QQQ-other", "its own keys are ignored: all its spam shares one key");
  assert.ok(a.some((x) => /held back/.test(x.title) && /21 alert\(s\) over the limit .* and 1 malformed/.test(x.body)), JSON.stringify(a.map((x) => x.body)));
  assert.equal(fs.statSync(`${H}/spool/alerts.jsonl`).size, 0);
  // the hourly cap: three more runs forward 3, 3 and then only the 1 left of 10
  for (let i = 0; i < 3; i++) run();
  assert.equal(alerts().filter((x) => !/held back|reach the site/.test(x.title)).length, 10);
});

test("the keeper's exit code is the run's; leftovers are killed and reported; a site that cannot be reached alerts once, then on recovery", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.writeFileSync(path.join(S, "pkill-hit"), "");
  fs.writeFileSync(path.join(S, "fake-exit"), "3");
  fs.rmSync(path.dirname(remote(A, "x")), { recursive: true });
  const r = run();
  fs.rmSync(path.join(S, "fake-exit")); fs.rmSync(path.join(S, "pkill-hit"));
  assert.equal(r.status, 3);
  assert.equal(fs.readFileSync(path.join(S, "pkill-args"), "utf8").trim(), "-KILL -u nobody");
  assert.ok(alerts().some((x) => /left processes behind/.test(x.title)));
  assert.ok(alerts().some((x) => /SPY: the keeper's files do not reach the site/.test(x.title) && x.key === "vaultkeeper:push-solana-devnet-SPY"));
  run(); assert.equal(alerts().filter((x) => /do not reach the site/.test(x.title)).length, 1, "not again within 6 h");
  fs.mkdirSync(path.dirname(remote(A, "x")), { recursive: true });
  const n = alerts().length;
  run();
  assert.ok(alerts().slice(n).some((x) => /reach the site again/.test(x.title)));
});

test("a lock held for more than 3 runs alerts (it used to skip quietly forever); a slow run only skips", async () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  const lock = path.join(S, "wrapper.lock");
  const h = spawn("bash", ["-c", `exec 9>'${lock}'; flock 9; exec sleep 30`], { stdio: "ignore" }); holders.push(h);
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(`${lock}.started`, String(Math.floor(Date.now() / 1000) - 60));
  assert.equal(run().status, 0); assert.match(logText(), /previous run still going; skipped/); assert.equal(alerts().length, 0);
  fs.writeFileSync(`${lock}.started`, String(Math.floor(Date.now() / 1000) - 600));
  assert.equal(run().status, 0);
  assert.ok(alerts().some((x) => /the keeper's lock is stuck/.test(x.title) && /held for 10 min/.test(x.body)));
  h.kill("SIGKILL");
});

test("a wrapper that cannot run the keeper says so (exit 2): a missing key, a faucet key left in the keeper's reach", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.renameSync(`${H}/keys/vault-desk.json`, `${H}/keys/vault-desk.json.off`);
  let r = run();
  fs.renameSync(`${H}/keys/vault-desk.json.off`, `${H}/keys/vault-desk.json`);
  assert.equal(r.status, 2);
  assert.ok(alerts().some((x) => /the keeper cannot run/.test(x.title) && /vault-desk\.json is missing/.test(x.body)));
  fs.writeFileSync(`${H}/keys/faucet.json`, "x");
  r = run();
  fs.rmSync(`${H}/keys/faucet.json`);
  assert.equal(r.status, 2); assert.match(logText(), /faucet\.json must not be there/);
});

test("this host's paths come from the operator's env file, none from the repo: the keeper's home, node, secrets folder, the site's login and key, the operator folder; without them it refuses and alerts", () => {
  const OPS = path.join(S, "ops"), SEC = path.join(S, "secrets"), NODE_DIR = path.join(S, "node"), envFile = path.join(S, "ops.env");
  for (const d of [OPS, `${SEC}/devnet`, `${NODE_DIR}/bin`]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, `${NODE_DIR}/bin/node`);
  fs.copyFileSync(path.join(BIN, "notify"), path.join(OPS, "tg-notify.sh")); fs.chmodSync(path.join(OPS, "tg-notify.sh"), 0o755);
  for (const k of ["faucet.json", "vault-desk.json"]) fs.writeFileSync(`${SEC}/devnet/${k}`, "not a real key", { mode: 0o600 });
  fs.writeFileSync(`${SEC}/devnet-rpc`, `${RPC}\n`, { mode: 0o600 });
  fs.writeFileSync(envFile, [`SHAREPOT_OPS_DIR=${OPS}`, `SHAREPOT_SECRETS_DIR=${SEC}`, "SHAREPOT_SITE_HOST=sharepot@192.0.2.10", `SHAREPOT_SITE_KEY=${S}/ops-ssh-key`,
    `SHAREPOT_KEEPER_NODE_DIR=${NODE_DIR}`, `SHAREPOT_SOLANA_KEEPER_HOME=${H}`, `SHAREPOT_BASE_KEEPER_HOME=${S}/not-this-one`, ""].join("\n"), { mode: 0o600 });
  for (const f of ["alerts.bin", "remote-args", "restock-env.json"]) fs.rmSync(path.join(S, f), { force: true });
  const host = { KEEPER_HOME: "", KEEPER_NODE: "", SITE_HOST: "", SITE_KEY: "", ROOT_SECRETS: "", ROOT_RPC_FILE: "" };
  const r = run({ SHAREPOT_OPS_ENV: envFile, ...host, KEEPER_LOG: "", KEEPER_LOCK: "", PUBLISH_DIR: "", NOTIFY_BIN: "" });
  const log = path.join(OPS, "logs/vault-keeper-solana-devnet.log");
  assert.equal(r.status, 0, fs.existsSync(log) ? fs.readFileSync(log, "utf8") : r.stderr);
  assert.match(fs.readFileSync(log, "utf8"), /\[vault wrapper\] keeper exit 0/);
  assert.ok(fs.existsSync(path.join(OPS, "locks/vault-keeper-solana-devnet.lock")) && fs.existsSync(path.join(OPS, "vault-publish")));
  const seen = JSON.parse(fs.readFileSync(path.join(S, "keeper-seen.json"), "utf8"));
  assert.equal(seen.env.HOME, H); assert.equal(seen.env.VAULT_KEEPER_KEY_FILE, `${H}/keys/vault-keeper.json`);
  const env = JSON.parse(fs.readFileSync(path.join(S, "restock-env.json"), "utf8"));
  assert.equal(env.FAUCET_KEYPAIR, `${SEC}/devnet/faucet.json`); assert.equal(env.VAULT_DESK_KEY_FILE, `${SEC}/devnet/vault-desk.json`); assert.equal(env.CLUSTER_RPC_FILE, `${SEC}/devnet-rpc`);
  const remoteArgs = fs.readFileSync(path.join(S, "remote-args"), "utf8");
  assert.match(remoteArgs, /sharepot@192\.0\.2\.10:data\/perp\/solana-devnet\//); assert.ok(remoteArgs.includes(`-i ${S}/ops-ssh-key`), remoteArgs);
  assert.ok(alerts().length > 0, "the keeper's alerts went through the notifier in the operator folder");
  // no env file: nothing of this host is known, so it refuses (exit 2), names the first missing value and alerts
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  let r2 = run({ ...host, SHAREPOT_OPS_ENV: path.join(S, "no-such.env") });
  assert.equal(r2.status, 2); assert.match(logText(), /SHAREPOT_SOLANA_KEEPER_HOME is not set .*deploy\/ops-env\.md\); not running/);
  assert.ok(alerts().some((x) => /the keeper cannot run/.test(x.title) && /SHAREPOT_SOLANA_KEEPER_HOME is not set/.test(x.body)));
  // a file that someone else could write is never read (root sources it)
  fs.chmodSync(envFile, 0o620);
  r2 = run({ SHAREPOT_OPS_ENV: envFile });
  assert.equal(r2.status, 2); assert.match(logText(), /ops\.env is not a file of root's own that only root can write: not read; not running/);
});
