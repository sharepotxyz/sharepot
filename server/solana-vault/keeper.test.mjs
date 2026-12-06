// node --test server/solana-vault/keeper.test.mjs — the keeper's run (run.mjs) and entry (keeper.mjs) against the
// pre-launch audit of 2026-12-02 (/root/ops/audit/sharepot-solana/20261202-2137): stray accounts cannot stall it
// (清單外 A), one vault's failure in the gap does not stop the other (reliability 清單外-4), a run stopped at its
// deadline counts as a failure and bad settings alert (R7, 清單外-6/7), a gap that ends with a request unsent alerts,
// every transaction has a compute-unit price (F028), and the public files reach the site's host through scp/ssh (here
// fake ones on PATH). No network beyond 127.0.0.1, no real key, no Telegram (alerts go to a stub NOTIFY_EXEC).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { parseConfig } from "./config.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "svault-keeper-test-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", VAULT_PROGRAM = "6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd";
const mint = Keypair.generate().publicKey, usdcMint = Keypair.generate().publicKey, id = Buffer.alloc(8); id.writeBigUInt64LE(1n);
const poolAddr = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id], new PublicKey(PROGRAM))[0];
const perps = path.join(tmp, "perps.json");
fs.writeFileSync(perps, JSON.stringify({ localnet: { rpc: "http://127.0.0.1:9", programId: PROGRAM, test: true, pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: poolAddr.toBase58() }],
  vaultProgramId: VAULT_PROGRAM, usdcMint: usdcMint.toBase58() } }));
// alerts: NOTIFY_EXEC gets (title, body, key); the stub keeps them NUL-separated
const alertsFile = path.join(tmp, "alerts.bin"), notifyStub = path.join(tmp, "notify.sh");
fs.writeFileSync(notifyStub, `#!/bin/sh\nprintf '%s\\0' "$1" "$2" "$3" >> '${alertsFile}'\n`, { mode: 0o755 });
const alerts = () => { try { const p = fs.readFileSync(alertsFile, "utf8").split("\0"); const out = []; for (let i = 0; i + 2 < p.length; i += 3) out.push({ title: p[i], body: p[i + 1], key: p[i + 2] }); return out; } catch { return []; } };
const ENV = { SOLANA_PERPS_FILE: perps, SOLANA_PERP_NET: "localnet", CLUSTER_RPC: "http://127.0.0.1:9", NOTIFY_EXEC: notifyStub, NOTIFY_STATE: path.join(tmp, "notify-state.json"), TELEGRAM_CONFIG: "/nonexistent/telegram.json", RPC_TIMEOUT_MS: "3000" };
Object.assign(process.env, ENV);
delete process.env.CLUSTER;
for (const k of Object.keys(process.env)) if (/^(VAULT|DESK)_/.test(k)) delete process.env[k];

const R = await import("./run.mjs");
const C = await import("../solana-perp/chain.mjs");
const VC = await import("./vchain.mjs");
const { notifyFlush } = await import("../notify.mjs");
const pool = C.POOLS[0];
const T8 = 100_000_000n, tok = (x) => BigInt(Math.round(x * 1e8)), usd6 = (x) => BigInt(Math.round(x * 1e6));
// the two mints are classic SPL for vaultIxs (it asks which token program owns each)
C.conn.getAccountInfo = async (pk) => ({ owner: TOKEN_PROGRAM_ID, data: Buffer.alloc(0), executable: false, lamports: 1 });
const sent = [];
R.io.send = async (ixs) => { sent.push(ixs); return `sig${sent.length}`; };
const has = (ixs, key) => ixs.some((x) => x.keys.some((k) => k.pubkey.toBase58() === String(key)));
const vaultOf = (kind) => {
  const address = VC.vaultAddr(pool.address, kind).toBase58();
  return { address, kind, tier: kind === 0 ? 2 : 1, stockMint: mint.toBase58(), usdcMint: usdcMint.toBase58(), usdcAccount: VC.usdcAccAddr(address).toBase58(), stockAccount: VC.stockAccAddr(address).toBase58(),
    stockLedger: 0n, pexits: [], pendingStock: 0n, pendingUsdc: 0n, owedUsdc: 0n, usdcDecimals: 6, stockDecimals: 8, valueScale: T8, tradeBoundBps: 300, openDays: [],
    usdcLedger: 0n, lastNav: 0n, turnoverBps: 10_000, lastPricedDay: 0, lastFlowUsd: 0n, turnoverDay: 0, turnoverUsed: 0n, desk: "" };
};
const withBooks = (V) => ({ ...V, b: VC.booksOf(V.v, V.usdc, V.stock) });
const keeper = Keypair.generate();

test("settings: a wrong number, a misspelt name or another network's alert label is an error, not a silent default", () => {
  assert.deepEqual(parseConfig({}).errors, []);
  assert.equal(parseConfig({}).cfg.enterBps, 2000n);
  const bad = (env) => parseConfig(env).errors.join(" | ");
  assert.match(bad({ VAULT_ENTER_BPS: "20.5" }), /VAULT_ENTER_BPS="20.5" is not a whole number/);
  assert.match(bad({ VAULT_GAP_MARGIN_SECS: "2m" }), /VAULT_GAP_MARGIN_SECS/);
  assert.match(bad({ VAULT_ENTRY_BPS: "2000" }), /VAULT_ENTRY_BPS is not a setting anyone reads/);
  assert.match(bad({ VAULT_EXIT_BPS: "3000" }), /must be below VAULT_ENTER_BPS/);
  assert.match(bad({ DESK_MIN_USDC: "lots" }), /DESK_MIN_USDC/);
  assert.match(bad({ SOLANA_PERP_NET: "mainnet", CLUSTER: "devnet" }), /wrong network/);
  assert.match(bad({ VAULT_PUSH_HOST: "sharepot@207.180.222.242" }), /without VAULT_PUSH_KEY/);
  assert.match(bad({ VAULT_PUSH_HOST: "x@h", VAULT_PUSH_KEY: "/k", VAULT_PUSH_DIR: "../etc" }), /VAULT_PUSH_DIR/);
  assert.deepEqual(parseConfig({ VAULT_P: "0.1", VAULT_KEEPER_STALE_SECS: "600", SOLANA_PERP_NET: "mainnet", CLUSTER: "mainnet" }).errors, [], "other processes' names and a matching CLUSTER are fine");
});

const runKeeper = (env, secs = 60) => new Promise((ok) => {
  const c = spawn(process.execPath, [new URL("./keeper.mjs", import.meta.url).pathname], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; c.stdout.on("data", (b) => { out += b; }); c.stderr.on("data", (b) => { out += b; });
  const t = setTimeout(() => c.kill("SIGKILL"), secs * 1000);
  c.on("exit", (code) => { clearTimeout(t); ok({ code, out }); });
});

test("a bad setting stops the keeper with a log line and an alert (it used to throw at import, before anyone could hear)", async () => {
  fs.rmSync(alertsFile, { force: true });
  const r = await runKeeper({ VAULT_ENTER_BPS: "20.5", VAULT_KEEPER_KEY_FILE: "/nonexistent" });
  assert.equal(r.code, 1);
  assert.match(r.out, /FAILED: bad settings: VAULT_ENTER_BPS="20.5" is not a whole number/);
  const a = alerts().find((x) => /cannot start/.test(x.title));
  assert.ok(a, `no alert: ${JSON.stringify(alerts())}`);
  assert.match(a.title, /Vaults solana-localnet/); assert.match(a.body, /VAULT_ENTER_BPS/);
  const typo = await runKeeper({ VAULT_ENTRY_BPS: "2000", VAULT_KEEPER_KEY_FILE: "/nonexistent" });
  assert.equal(typo.code, 1); assert.match(typo.out, /VAULT_ENTRY_BPS is not a setting/);
  const net = await runKeeper({ SOLANA_PERP_NET: "nosuchnet", VAULT_KEEPER_KEY_FILE: "/nonexistent" });
  assert.equal(net.code, 1); assert.match(net.out, /cannot load: .*no "nosuchnet" entry/, "a config that fails while loading is caught too");
  assert.ok(alerts().some((x) => /solana-nosuchnet: the keeper cannot start/.test(x.title)));
});

test("an RPC that never answers: every read has a budget, so the run ends itself before its deadline, as a failure (failing-vault.json)", async () => {
  const hang = http.createServer(() => {});   // an RPC that accepts and never answers
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const keyFile = path.join(tmp, "keeper.json"); fs.writeFileSync(keyFile, JSON.stringify([...keeper.secretKey]), { mode: 0o600 });
  const data = path.join(tmp, "deadline-data");
  try {
    const t0 = Date.now();
    const r = await runKeeper({ CLUSTER_RPC: `http://127.0.0.1:${hang.address().port}`, RPC_TIMEOUT_MS: "120000", VAULT_RUN_DEADLINE_SECS: "20", VAULT_KEEPER_KEY_FILE: keyFile, DATA_DIR: data }, 60);
    assert.equal(r.code, 1, r.out); assert.ok(Date.now() - t0 < 20_000, "ended before its deadline");
    const f = JSON.parse(fs.readFileSync(path.join(data, "perp", "solana-localnet", pool.address, "failing-vault.json"), "utf8"));
    assert.match(f.last, /snapshot: over its \d+ s budget/); assert.ok(f.since > 0);
  } finally { hang.closeAllConnections(); hang.close(); }
});

test("a run stopped at its deadline counts as a failure (failing-vault.json), says where it was, exits 3", async () => {
  const data = path.join(tmp, "deadline-data2"), script = path.join(tmp, "deadline.mjs");
  fs.writeFileSync(script, `const R = await import(${JSON.stringify(new URL("./run.mjs", import.meta.url).href)});
const C = await import(${JSON.stringify(new URL("../solana-perp/chain.mjs", import.meta.url).href)});
R.runState.pools = C.POOLS; R.runState.dataRoot = ${JSON.stringify(data)}; R.runState.step = "stable gap action";
R.armDeadline(1); setInterval(() => {}, 1000);`);
  fs.rmSync(alertsFile, { force: true });
  const r = await new Promise((ok) => { const c = spawn(process.execPath, [script], { env: process.env, stdio: ["ignore", "pipe", "pipe"] }); let out = ""; c.stdout.on("data", (b) => { out += b; }); c.stderr.on("data", (b) => { out += b; }); c.on("exit", (code) => ok({ code, out })); });
  assert.equal(r.code, 3, r.out); assert.match(r.out, /deadline .*at "stable gap action"/);
  const f = JSON.parse(fs.readFileSync(path.join(data, "perp", "solana-localnet", pool.address, "failing-vault.json"), "utf8"));
  assert.match(f.last, /deadline/);
  assert.ok(alerts().some((a) => /stopped at its 1 s deadline/.test(a.title) && /at "stable gap action"/.test(a.body)), JSON.stringify(alerts()));
});

test("stray accounts: 400 empty token accounts of the Authority cost one listing, no balance calls; the claimed exit is swept and resolved", async () => {
  const v = { ...vaultOf(0), pexits: [{ day: 5, red: 1000n, redGen: 0, exempt: true }] };
  const auth = VC.authAddr(v.address), claimed = Keypair.generate().publicKey.toBase58();
  let listings = 0, balances = 0;
  C.conn.getParsedTokenAccountsByOwner = async (owner, { mint: m }) => {
    listings++;
    assert.equal(owner.toBase58(), auth.toBase58()); assert.equal(m.toBase58(), mint.toBase58());
    const acc = (pubkey, amount) => ({ pubkey: new PublicKey(pubkey), account: { data: { parsed: { info: { tokenAmount: { amount } } } } } });
    return { value: [...Array.from({ length: 400 }, () => acc(Keypair.generate().publicKey, "0")), acc(v.stockAccount, "777"), acc(claimed, "500000000")] };
  };
  C.conn.getTokenAccountBalance = async () => { balances++; await new Promise((r) => setTimeout(r, 25)); return { value: { amount: "0" } }; };
  const day5 = { day: 5, batches: [0, 1, 2, 3, 4].map(() => [{ redIn: 0n, tokensOut: 0n, gen: 0 }, { redIn: 1000n, tokensOut: 500_000_000n, gen: 0 }]) };
  const V = { kind: 0, v, auth, pos: { entries: [], exits: [] }, stock: 0n, usdc: 0n };
  sent.length = 0;
  const t0 = Date.now();
  const did = await R.housekeep(pool, { st: { lastSettled: 6 } }, V, keeper, async (d) => (d === 5 ? day5 : null), null);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.equal(listings, 1); assert.equal(balances, 0, "no account is asked for its balance one by one");
  assert.equal(sent.length, 2, did.join(" | "));
  assert.ok(has(sent[0], claimed) && has(sent[0], v.stockAccount), "the sweep moves the claimed account into the vault's own");
  assert.match(did.join(" | "), /swept .* back into the vault .* resolved its exit\(s\) of day 5/);
  for (const ixs of sent) assert.ok(ixs[0].programId.equals(ComputeBudgetProgram.programId), "every keeper transaction carries a compute-unit price");
  // tokens claimed straight into its stock account: nothing to list or sweep, only the books
  listings = 0; sent.length = 0;
  await R.housekeep(pool, { st: { lastSettled: 6 } }, { ...V, stock: 500_000_000n }, keeper, async (d) => (d === 5 ? day5 : null), null);
  assert.equal(listings, 0); assert.equal(sent.length, 1);
  // only dust around and not enough: at most VAULT_SWEEP_MAX accounts a run (two transactions of four), no resolve yet
  C.conn.getParsedTokenAccountsByOwner = async () => ({ value: Array.from({ length: 300 }, (_, i) => ({ pubkey: Keypair.generate().publicKey, account: { data: { parsed: { info: { tokenAmount: { amount: String(i + 1) } } } } } })) });
  sent.length = 0;
  const dust = await R.housekeep(pool, { st: { lastSettled: 6 } }, V, keeper, async (d) => (d === 5 ? day5 : null), null);
  assert.equal(sent.length, 2); assert.equal(sent.flat().filter((x) => !x.programId.equals(ComputeBudgetProgram.programId)).length, 8);
  assert.match(dust.join(" | "), /not back yet/);
});

test("in the gap one vault's failure does not stop the other; never both in when the one that should leave could not", async () => {
  const stable = vaultOf(0), stock = { ...vaultOf(1), pendingStock: 0n };
  const now = 1_900_000_000, st = { lastValue: 100n * T8, hedgeTier: 2, tiers: [0, 1, 2, 3, 4].map((i) => ({ c: 1, isLong: i < 2, gen: 0, held: tok(100), shares: tok(100) * 10n })) };
  const mk = (stockDec, floor = 0n) => ({
    st, cur: { day: 7, cutoff: now + 600 }, order: [0, 1], desk: null,
    dec: [{ action: "exit", target: 0n, amount: tok(10), reason: "" }, stockDec],
    hs: [{ base: tok(10), reqIn: 0n, reqOutShares: 0n, heldShares: tok(10) * 10n }, { base: tok(4), reqIn: 0n, reqOutShares: 0n, heldShares: tok(4) * 10n }],
    fin: [{ floor: 0n, blocked: null }, { floor, blocked: null }],
  });
  const S = () => ({ now, failed: [], vaults: [withBooks({ kind: 0, v: stable, auth: VC.authAddr(stable.address), pos: { entries: [], exits: [] }, stock: 0n, usdc: 0n }), withBooks({ kind: 1, v: { ...stock, stockLedger: tok(20) }, auth: VC.authAddr(stock.address), pos: { entries: [], exits: [] }, stock: tok(20), usdc: 0n })] });
  R.io.send = async (ixs) => { if (has(ixs, stable.address)) throw new Error("the RPC refused the stable vault's exit"); sent.push(ixs); return "ok"; };
  fs.rmSync(alertsFile, { force: true });
  // the stock vault must free its leavers' share (an exit): sent although the stable vault failed first
  sent.length = 0;
  let s = S();
  let r = await R.act(pool, s, mk({ action: "reduce", target: tok(3), amount: tok(1), reason: "" }, tok(1) * 10n), keeper, null);
  assert.ok(r.failed.has(0) && !r.failed.has(1), r.did.join(" | "));
  assert.equal(sent.length, 1); assert.ok(has(sent[0], stock.address));
  assert.match(r.did.join(" | "), /stock: asked to exit/);
  assert.match(s.failed.join(" | "), /stable gap: the RPC refused/);
  await notifyFlush();
  assert.ok(alerts().some((a) => /stable vault's action for day 7 failed/.test(a.title) && /-7-0$/.test(a.key)), "a gap failure alerts at once, keyed by day and vault");
  // the stock vault would enter while the stable one leaves: the stable exit failed, so it does not (never both in)
  sent.length = 0; s = S();
  r = await R.act(pool, s, mk({ action: "enter", target: tok(9), amount: tok(5), reason: "" }), keeper, null);
  assert.equal(sent.length, 0);
  assert.match(r.did.join(" | "), /stock: does not add to its position: the stable vault's exit failed/);
  R.io.send = async (ixs) => { sent.push(ixs); return `sig${sent.length}`; };
});

test("a gap that ends with a request not sent is a missed close: alerted once, recorded for /api/health", async () => {
  const data = path.join(tmp, "gap-data"), now = 1_900_000_000;
  fs.rmSync(alertsFile, { force: true });
  const line = (x) => ({ action: "stay-out", amount: "0", done: "0", left: false, note: null, ...x });
  const missed = R.concludeGap(pool, data, { pool: pool.address, last: null, current: { day: 9, cutoff: now + 100, concluded: false, vaults: { stable: line({ action: "enter", amount: "500000000", left: true, note: "stable: does not buy in this gap: no live price (Yahoo down)" }), stock: line() } } }, now);
  assert.equal(missed.current, null); assert.equal(missed.last.result, "missed");
  await notifyFlush();
  const a = alerts().find((x) => /missed day 9's close/.test(x.title));
  assert.ok(a); assert.match(a.body, /stable: enter 5, requested 0 — stable: does not buy in this gap: no live price/);
  const still = R.concludeGap(pool, data, { pool: pool.address, current: { day: 9, cutoff: now + 500, vaults: { stable: line({ action: "enter", left: true }) } } }, now);
  assert.equal(still.current.day, 9, "not before the gap is over");
  const done = R.concludeGap(pool, data, { pool: pool.address, current: { day: 10, cutoff: now, vaults: { stable: line({ action: "enter", amount: "5", done: "5" }), stock: line() } } }, now);
  assert.equal(done.last.result, "done");
});

test("publish: the files reach the site's data dir through scp to temporary names and one ssh rename; a failure alerts and returns", async () => {
  const bin = path.join(tmp, "bin"), remote = path.join(tmp, "remote-home"), local = path.join(tmp, "pub-data");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "scp"), `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -q) shift;; -o|-i) shift 2;; *) break;; esac; done
for a in "$@"; do last="$a"; done
dir="$FAKE_REMOTE/\${last#*:}"; [ -d "$dir" ] || { echo "scp: $dir: No such file or directory" >&2; exit 1; }
n=$#; i=1; for a in "$@"; do [ $i -lt $n ] && cp "$a" "$dir"; i=$((i+1)); done
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -o|-i) shift 2;; *) break;; esac; done
shift; cd "$FAKE_REMOTE" && sh -c "$*"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`; process.env.FAKE_REMOTE = remote;
  R.configure(parseConfig({ VAULT_PUSH_HOST: "sharepot@site.invalid", VAULT_PUSH_KEY: path.join(tmp, "nokey"), VAULT_PUSH_DIR: "data" }).cfg);
  const dir = C.dataDir(pool, local), rdir = path.join(remote, "data", "perp", "solana-localnet", pool.address);
  fs.writeFileSync(path.join(dir, "vault-plan.json"), '{"day":3}'); fs.writeFileSync(path.join(dir, "vault-status.json"), '{"ok":true}'); fs.writeFileSync(path.join(dir, "vault-history.json"), '{"closes":[]}');
  const publish = R.publisher(pool, local);
  fs.rmSync(alertsFile, { force: true });
  assert.equal(await publish(["vault-plan.json", "vault-status.json"]), false, "no remote dir yet: the copy fails");
  await notifyFlush();
  assert.ok(alerts().some((a) => /cannot publish to the site/.test(a.title)));
  fs.mkdirSync(rdir, { recursive: true });
  assert.equal(await publish(["vault-plan.json", "vault-status.json", "vault-history.json"]), true);
  assert.equal(fs.readFileSync(path.join(rdir, "vault-plan.json"), "utf8"), '{"day":3}');
  assert.equal(fs.readFileSync(path.join(rdir, "vault-history.json"), "utf8"), '{"closes":[]}');
  assert.deepEqual(fs.readdirSync(rdir).filter((f) => f.endsWith(".part")), [], "renamed into place, nothing half-written left");
  // the history goes again only when it changed
  fs.writeFileSync(path.join(rdir, "vault-history.json"), "remote copy");
  await publish(["vault-history.json"]);
  assert.equal(fs.readFileSync(path.join(rdir, "vault-history.json"), "utf8"), "remote copy");
  fs.writeFileSync(path.join(dir, "vault-history.json"), '{"closes":[1]}');
  await publish(["vault-history.json"]);
  assert.equal(fs.readFileSync(path.join(rdir, "vault-history.json"), "utf8"), '{"closes":[1]}');
  R.configure(parseConfig({}).cfg);
});

test("the stable vault's gap entry is one hedge_buy (keeper + desk), sized under the day's turnover cap; the keeper never cancels", async () => {
  const idl = JSON.parse(fs.readFileSync(new URL("../../idl/sharepot_vault.json", import.meta.url), "utf8"));
  const disc = (n) => Buffer.from(idl.instructions.find((i) => i.name === n).discriminator);
  const now = 1_900_000_000, value = 100n * T8, st = { lastValue: value, lastSettled: 6, hedgeTier: 2, tiers: [0, 1, 2, 3, 4].map((i) => ({ c: 1, isLong: i < 2, gen: 0, held: tok(100), shares: tok(100) * 10n })) };
  const deskKp = Keypair.generate(), deskObj = { kp: deskKp, publicKey: deskKp.publicKey, usdc: Keypair.generate().publicKey, stock: Keypair.generate().publicKey };
  C.conn.getTokenAccountBalance = async () => ({ value: { amount: "100000000000000000" } });   // the desk has plenty: no restock
  const stable = { ...vaultOf(0), usdcLedger: usd6(5_000), lastNav: usd6(5_000), lastPricedDay: 6, turnoverDay: 6 };
  const V = withBooks({ kind: 0, v: stable, auth: VC.authAddr(stable.address), pos: { entries: [], exits: [] }, stock: 0n, usdc: usd6(5_000) });
  const P = (dec, h = {}) => ({ st, cur: { day: 7, cutoff: now + 600 }, order: [0, 1], desk: { value, movePct: 0 }, dec: [dec, null],
    hs: [{ base: 0n, reqIn: 0n, reqOutShares: 0n, heldShares: 0n, ...h }, null], fin: [{ floor: 0n, blocked: null }, null] });
  sent.length = 0; R.io.send = async (ixs) => { sent.push(ixs); return `sig${sent.length}`; };
  let r = await R.act(pool, { now, failed: [], vaults: [V, null] }, P({ action: "enter", target: tok(20), amount: tok(20), reason: "" }), keeper, deskObj);
  assert.equal(sent.length, 1, r.did.join(" | "));
  const body = sent[0].filter((x) => !x.programId.equals(ComputeBudgetProgram.programId));
  assert.equal(body.length, 1, "one instruction: no trade + perp_enter pair");
  assert.ok(body[0].data.subarray(0, 8).equals(disc("hedge_buy")));
  assert.ok(body[0].keys.some((k) => k.pubkey.equals(deskKp.publicKey) && k.isSigner), "the desk signs");
  assert.equal(body[0].data.readBigUInt64LE(8), usd6(2_000)); assert.equal(body[0].data.readBigUInt64LE(16), tok(20));
  // the day's cap leaves $500 (used up to it already): it buys what fits and alerts once
  fs.rmSync(alertsFile, { force: true }); sent.length = 0;
  const capped = withBooks({ ...V, v: { ...stable, turnoverUsed: usd6(4_500) } });
  r = await R.act(pool, { now, failed: [], vaults: [capped, null] }, P({ action: "enter", target: tok(20), amount: tok(20), reason: "" }), keeper, deskObj);
  const hb = sent[0].find((x) => x.data.subarray(0, 8).equals(disc("hedge_buy")));
  assert.ok(hb.data.readBigUInt64LE(8) <= usd6(500), `${hb.data.readBigUInt64LE(8)}`); assert.equal(hb.data.readBigUInt64LE(16), tok(5));
  await notifyFlush();
  // in the gap no alert at once for it (R-6): the plan held it back and the gap's missed-close alert reports the reason
  assert.ok(!alerts().some((a) => /does not fit the day's limit/.test(a.title)), JSON.stringify(alerts().map((a) => a.title)));
  // an entry larger than it now wants: the keeper does not cancel (admin only); nothing is sent
  sent.length = 0;
  r = await R.act(pool, { now, failed: [], vaults: [V, null] }, P({ action: "reduce", target: tok(5), amount: tok(15), reason: "" }, { base: 0n, reqIn: tok(20) }), keeper, deskObj);
  assert.equal(sent.length, 0); assert.match(r.did.join(" | "), /only the admin can take an entry back/);
});

test("R-2: with NOTIFY_SPOOL an alert is one appended line, never a wait on Telegram (the slow NOTIFY_EXEC is not even called)", async () => {
  const spool = path.join(tmp, "spool.jsonl"), slow = path.join(tmp, "slow-notify.sh"), mark = path.join(tmp, "slow-called");
  fs.writeFileSync(slow, `#!/bin/sh\ntouch '${mark}'; sleep 20\n`, { mode: 0o755 });
  const code = `const { notify, notifyFlush } = await import(${JSON.stringify(new URL("../notify.mjs", import.meta.url).href)});
const t0 = Date.now(); notify("A", "first", "k1"); notify("B", "second \\n with $(touch /tmp/never)", "k2"); await notifyFlush(); console.log(Date.now() - t0);`;
  const r = await new Promise((ok) => { const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, NOTIFY_SPOOL: spool, NOTIFY_EXEC: slow, NOTIFY_STATE: path.join(tmp, "spool-state.json") }, stdio: ["ignore", "pipe", "pipe"] }); let out = ""; c.stdout.on("data", (b) => { out += b; }); c.stderr.on("data", (b) => { out += b; }); c.on("exit", () => ok(out)); });
  assert.ok(Number(r) < 1000, `notify took ${r} ms`);
  assert.ok(!fs.existsSync(mark), "the exec was not used");
  const lines = fs.readFileSync(spool, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.title), ["SharePot [localnet] · A", "SharePot [localnet] · B"]);
  assert.equal(lines[1].key, "localnet:k2"); assert.ok(lines[1].at > 0);
});

test("R-13: a send its step abandoned stays on record; the next run looks it up and waits while it may still land", async () => {
  const data = path.join(tmp, "inflight-data");
  // this run: the stable vault's send goes out (its signature is recorded first) and never comes back
  R.runState.inflight = null;
  await R.inflightCheck(pool, data);   // a fresh record for this pool
  R.io.send = (ixs, signers, opts) => { opts?.beforeSend?.("SigAbandoned111111111111111111111111111111111111111111111111111"); return new Promise(() => {}); };
  await assert.rejects(R.within("stable gap action", 1, (b) => R.__ksendForTest(b, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })], [keeper]), 0), /over its 1 s budget/);
  const file = path.join(data, "perp", "solana-localnet", pool.address, "vault-inflight.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].kind, 0);
  // next run: not seen yet and young → the stable vault waits; the stock vault does not
  let asked = 0;
  C.conn.getSignatureStatuses = async (sigs) => { asked++; return { value: sigs.map(() => null) }; };
  let busy = await R.inflightCheck(pool, data);
  assert.ok(busy.has(0) && !busy.has(1)); assert.equal(asked, 1);
  // landed meanwhile → done with
  C.conn.getSignatureStatuses = async (sigs) => ({ value: sigs.map(() => ({ confirmationStatus: "confirmed", err: null })) });
  busy = await R.inflightCheck(pool, data);
  assert.equal(busy.size, 0); assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), []);
  // never seen and older than a blockhash lives → void, sent again is fine
  fs.writeFileSync(file, JSON.stringify([{ sig: "SigOld", at: Math.floor(Date.now() / 1000) - 600, kind: 1 }]));
  C.conn.getSignatureStatuses = async (sigs) => ({ value: sigs.map(() => null) });
  assert.equal((await R.inflightCheck(pool, data)).size, 0);
  R.io.send = async (ixs) => { sent.push(ixs); return `sig${sent.length}`; };
  R.runState.inflight = null;
});

test("round 2: the stable vault's hedge exit is signed by the desk too (the keeper alone cannot unhedge it); the stock vault's is not", async () => {
  const idl = JSON.parse(fs.readFileSync(new URL("../../idl/sharepot_vault.json", import.meta.url), "utf8"));
  const disc = Buffer.from(idl.instructions.find((i) => i.name === "perp_exit").discriminator);
  const deskKp = Keypair.generate(), deskObj = { kp: deskKp, publicKey: deskKp.publicKey, usdc: Keypair.generate().publicKey, stock: Keypair.generate().publicKey };
  const stable = vaultOf(0), stock = vaultOf(1), now = 1_900_000_000;
  const st = { lastValue: 100n * T8, lastSettled: 6, hedgeTier: 2, tiers: [0, 1, 2, 3, 4].map((i) => ({ c: 1, isLong: i < 2, gen: 0, held: tok(100), shares: tok(100) * 10n })) };
  const P = { st, cur: { day: 7, cutoff: now + 600 }, order: [0, 1], desk: null,
    dec: [{ action: "exit", target: 0n, amount: tok(10), reason: "" }, { action: "exit", target: 0n, amount: tok(4), reason: "" }],
    hs: [{ base: tok(10), reqIn: 0n, reqOutShares: 0n, heldShares: tok(10) * 10n }, { base: tok(4), reqIn: 0n, reqOutShares: 0n, heldShares: tok(4) * 10n }],
    fin: [{ floor: 0n, blocked: null }, { floor: 0n, blocked: null }] };
  const S = { now, failed: [], vaults: [withBooks({ kind: 0, v: stable, auth: VC.authAddr(stable.address), pos: { entries: [], exits: [] }, stock: 0n, usdc: 0n }), withBooks({ kind: 1, v: stock, auth: VC.authAddr(stock.address), pos: { entries: [], exits: [] }, stock: 0n, usdc: 0n })] };
  const signed = [];
  R.io.send = async (ixs, signers) => { sent.push(ixs); signed.push(signers.map((k) => k.publicKey.toBase58())); return `sig${sent.length}`; };
  sent.length = 0;
  const r = await R.act(pool, S, P, keeper, deskObj);
  assert.equal(sent.length, 2, r.did.join(" | "));
  const exitOf = (ixs) => ixs.find((x) => x.data.subarray(0, 8).equals(disc));
  const se = exitOf(sent[0]), ke = exitOf(sent[1]);
  assert.ok(se.keys.some((k) => k.pubkey.equals(deskKp.publicKey) && k.isSigner), "the stable vault's exit names the desk as a signer");
  assert.ok(signed[0].includes(deskKp.publicKey.toBase58()));
  assert.ok(!ke.keys.some((k) => k.pubkey.equals(deskKp.publicKey)), "the stock vault's exit has no desk");
  assert.deepEqual(signed[1], [keeper.publicKey.toBase58()]);
  R.io.send = async (ixs) => { sent.push(ixs); return `sig${sent.length}`; };
});
