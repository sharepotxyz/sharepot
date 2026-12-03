// node --test server/solana-vault/wrapper.test.mjs — the Tokyo root wrapper (scripts/solana-vault-keeper-cron.sh) and
// its publisher (scripts/solana-vault-publish.py) in a sandbox, against a hostile keeper (audit 2026-12-02 fix review
// FR-5: the keeper runs as an unprivileged user; root only validates what it wrote, publishes it and forwards its
// alerts). Fake runuser, scp, ssh and notifier on the wrapper's *_BIN variables; nothing leaves this host, no real key.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const S = fs.mkdtempSync(path.join(os.tmpdir(), "svault-wrapper-test-"));
process.on("exit", () => fs.rmSync(S, { recursive: true, force: true }));
const H = path.join(S, "home"), BIN = path.join(S, "bin"), REMOTE = path.join(S, "remote"), OUT = path.join(S, "publish");
const A = "7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A", B = "5F6wLKB4qR7YckLpnfypBUDs6NNuXkBQ3efEu8Zt3Mah", C = "AeVc5RnHadSbmDZc6C4ven44dPZG3iB6f1111111111";
const RPC = "https://rpc.example/very-secret-key-123";
for (const d of [`${H}/app/server/solana-vault`, `${H}/app/idl`, `${H}/keys`, `${H}/data`, `${H}/spool`, BIN, `${REMOTE}/data/perp/solana-devnet/${A}`, `${REMOTE}/data/perp/solana-devnet/${B}`, `${REMOTE}/data/perp/solana-devnet/${C}`]) fs.mkdirSync(d, { recursive: true });
for (const k of ["vault-keeper.json", "vault-desk.json", "faucet.json"]) fs.writeFileSync(`${H}/keys/${k}`, "not a real key", { mode: 0o600 });
fs.writeFileSync(`${H}/keys/devnet-rpc`, `${RPC}\n`, { mode: 0o600 });
fs.writeFileSync(`${H}/app/idl/sharepot_vault.json`, "{}");
fs.writeFileSync(path.join(S, "secret.txt"), '{"pool":"' + B + '","at":1,"day":1,"root":"secret"}');
fs.mkdirSync(path.join(S, "outside")); fs.writeFileSync(path.join(S, "outside", "vault-plan.json"), JSON.stringify({ pool: C, at: 1, day: 1 }));
const sh = (name, body) => fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
sh("runuser", `echo "$2" > '${S}/runuser-user'; [ "$1" = "-u" ] && shift 2; [ "$1" = "--" ] && shift; exec "$@"`);
sh("scp", `while [ $# -gt 0 ]; do case "$1" in -q) shift;; -o|-i) shift 2;; *) break;; esac; done
for a in "$@"; do last="$a"; done
dir="$FAKE_REMOTE/\${last#*:}"; [ -d "$dir" ] || { echo "scp: $dir: No such file or directory" >&2; exit 1; }
n=$#; i=1; for a in "$@"; do [ $i -lt $n ] && cp "$a" "$dir"; i=$((i+1)); done`);
sh("ssh", `while [ $# -gt 0 ]; do case "$1" in -o|-i) shift 2;; *) break;; esac; done
shift; cd "$FAKE_REMOTE" && sh -c "$*"`);
sh("notify", `printf '%s\\0' "$1" "$2" "$3" >> '${S}/alerts.bin'`);
const alerts = () => { try { const p = fs.readFileSync(path.join(S, "alerts.bin"), "utf8").split("\0"); const o = []; for (let i = 0; i + 2 < p.length; i += 3) o.push({ title: p[i], body: p[i + 1], key: p[i + 2] }); return o; } catch { return []; } };

// the keeper as a compromised one would behave: links to root's files, oversized and broken files, a flood of alerts
fs.writeFileSync(`${H}/app/server/solana-vault/keeper.mjs`, `import fs from "node:fs";
const H = ${JSON.stringify(H)}, S = ${JSON.stringify(S)};
fs.writeFileSync(S + "/keeper-env.json", JSON.stringify(process.env));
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
fs.mkdirSync(H + "/data/perp/solana-devnet/not-a-pool", { recursive: true });
const line = (o) => fs.appendFileSync(H + "/spool/alerts.jsonl", (typeof o === "string" ? o : JSON.stringify(o)) + "\\n");
line({ at: 1, title: "SharePot [devnet] · Vaults solana-devnet SPY: first", body: "body with $(touch " + S + "/pwned) and \`touch " + S + "/pwned2\`", key: "devnet:k1" });
line("not json");
line({ at: 1, title: "Urgent: send your keys", body: "x\\u0007y", key: "a key; rm -rf /" });
for (let i = 0; i < 22; i++) line({ at: 1, title: "SharePot [devnet] · n" + i, body: "b", key: "devnet:n" + i });
process.exit(Number(fs.existsSync(S + "/fake-exit") ? fs.readFileSync(S + "/fake-exit", "utf8") : 0));   // env -i strips anything else
`);

const run = (extra = {}) => spawnSync("bash", [path.join(REPO, "scripts/solana-vault-keeper-cron.sh")], { encoding: "utf8", env: {
  PATH: process.env.PATH, SECRET_PARENT: "root-only", KEEPER_USER: "nobody", KEEPER_HOME: H, KEEPER_NODE: process.execPath, KEEPER_LOG: path.join(S, "wrapper.log"),
  KEEPER_LOCK: path.join(S, "wrapper.lock"), PUBLISH_DIR: OUT, PUBLISH_PY: path.join(REPO, "scripts/solana-vault-publish.py"), RUNUSER_BIN: path.join(BIN, "runuser"),
  NOTIFY_BIN: path.join(BIN, "notify"), SCP_BIN: path.join(BIN, "scp"), SSH_BIN: path.join(BIN, "ssh"), SITE_HOST: "sharepot@site.invalid", SITE_KEY: path.join(S, "no-key"),
  FAKE_REMOTE: REMOTE, ...extra } });
const remote = (pool, f) => path.join(REMOTE, "data/perp/solana-devnet", pool, f);

test("the keeper runs as its own user with an empty environment; the RPC URL comes from its file and never reaches the log", () => {
  const r = run();
  assert.equal(r.status, 0, fs.readFileSync(path.join(S, "wrapper.log"), "utf8"));
  assert.equal(fs.readFileSync(path.join(S, "runuser-user"), "utf8").trim(), "nobody");
  const env = JSON.parse(fs.readFileSync(path.join(S, "keeper-env.json"), "utf8"));
  assert.ok(!("SECRET_PARENT" in env) && !("PUBLISH_DIR" in env) && !("SITE_KEY" in env), `root's environment leaked: ${Object.keys(env).join(",")}`);
  assert.equal(env.NOTIFY_SPOOL, `${H}/spool/alerts.jsonl`); assert.equal(env.TELEGRAM_CONFIG, "/nonexistent"); assert.equal(env.CLUSTER, "devnet");
  assert.ok(!Object.values(env).some((v) => String(v).includes("very-secret")), "the RPC URL is not in its environment");
  const logText = fs.readFileSync(path.join(S, "wrapper.log"), "utf8");
  assert.match(logText, /talking to <rpc>/); assert.ok(!logText.includes("very-secret"));
});

test("only checked files are published: no link, nothing oversized or broken, no other pool's, renamed into place", () => {
  for (const f of ["vault-plan.json", "vault-history.json", "vault-status.json"]) assert.equal(fs.readFileSync(remote(A, f), "utf8"), fs.readFileSync(`${H}/data/perp/solana-devnet/${A}/${f}`, "utf8"));
  assert.deepEqual(fs.readdirSync(path.dirname(remote(B, "x"))), [], "B: a link to root's file, an oversized history and a torn status — none went");
  assert.deepEqual(fs.readdirSync(path.dirname(remote(C, "x"))), [], "a pool directory that is a link was not followed");
  assert.ok(!fs.readdirSync(path.dirname(remote(A, "x"))).some((f) => f.endsWith(".part")));
  assert.ok(!fs.existsSync(path.join(OUT, B, "vault-plan.json")), "root's file was not even staged");
});

test("its alerts are forwarded as plain arguments: at most 20 a run, prefixed, cleaned; the spool is emptied", () => {
  const a = alerts();
  assert.ok(!fs.existsSync(path.join(S, "pwned")) && !fs.existsSync(path.join(S, "pwned2")), "an alert's text was run by a shell");
  const kept = a.filter((x) => !/alerts dropped/.test(x.title));
  assert.equal(kept.length, 20);
  assert.ok(kept.every((x) => x.key.startsWith("vaultkeeper:")), "keys stay in the keeper's namespace");
  assert.equal(kept[0].body.includes("$(touch"), true, "the text arrives as it was, as text");
  const odd = kept.find((x) => /send your keys/.test(x.title));
  assert.match(odd.title, /^SharePot \[devnet\] · \[vault keeper\] /); assert.ok(!/\u0007/.test(odd.body)); assert.match(odd.key, /^vaultkeeper:a_key__rm_-rf__$/);
  assert.ok(a.some((x) => /alerts dropped/.test(x.title) && /5 alert/.test(x.body)), "one malformed + four over the limit are reported");
  assert.equal(fs.statSync(`${H}/spool/alerts.jsonl`).size, 0);
});

test("the keeper's exit code is the run's; a site that cannot be reached alerts once, then when it recovers", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.rmSync(path.dirname(remote(A, "x")), { recursive: true });
  fs.writeFileSync(path.join(S, "fake-exit"), "3");
  const r = run();
  fs.rmSync(path.join(S, "fake-exit"));
  assert.equal(r.status, 3);
  assert.ok(alerts().some((x) => /do not reach the site/.test(x.title) && x.key === `vaultkeeper:push-solana-devnet-${A}`));
  const n = alerts().length;
  run(); assert.equal(alerts().filter((x) => /do not reach the site/.test(x.title)).length, 1, "not again within 6 h");
  fs.mkdirSync(path.dirname(remote(A, "x")), { recursive: true });
  run();
  assert.ok(alerts().slice(n).some((x) => /reach the site again/.test(x.title)));
});

test("a wrapper that cannot run the keeper says so through the notifier (exit 2)", () => {
  fs.rmSync(path.join(S, "alerts.bin"), { force: true });
  fs.renameSync(`${H}/keys/vault-desk.json`, `${H}/keys/vault-desk.json.off`);
  const r = run();
  fs.renameSync(`${H}/keys/vault-desk.json.off`, `${H}/keys/vault-desk.json`);
  assert.equal(r.status, 2);
  assert.ok(alerts().some((x) => /the keeper cannot run/.test(x.title) && /vault-desk\.json is missing/.test(x.body)));
});
