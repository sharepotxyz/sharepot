// node --test server/solana-perp/site.test.mjs — the site's per-client daily limits (audit 2026-12-01, F009): an IPv6
// client counts as its /64, so rotating addresses inside one /64 buys no more faucet or feedback quota; IPv4 and the
// faucet's daily total are as before. The second part runs the real site.mjs on 127.0.0.1 against an RPC that never
// answers (a faucet request then stays in flight and keeps its place in the counts); no key with any funds, no
// network beyond this host, no Telegram. The vault additions (2026-12-03, server/solana-vault/INTERFACE.md): the USDC
// faucet's own limits, /api/vault-plan (as written, null when missing or stale) and the health fields.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Keypair, PublicKey } from "@solana/web3.js";
import { clientNet } from "./client-net.mjs";

test("clientNet: IPv6 by its /64, IPv4 (also IPv4-mapped) as it is", () => {
  assert.equal(clientNet("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(clientNet("2001:0DB8:0001:0002:ffff:eeee:dddd:cccc"), "2001:db8:1:2::/64");
  assert.equal(clientNet("2001:db8:1:2:abcd::6"), clientNet("2001:db8:1:2::1"));
  assert.notEqual(clientNet("2001:db8:1:3::1"), clientNet("2001:db8:1:2::1"));
  assert.equal(clientNet("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientNet("::1"), "0:0:0:0::/64");
  assert.equal(clientNet("64:ff9b::203.0.113.7"), "64:ff9b:0:0::/64");
  assert.equal(clientNet("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(clientNet(" 203.0.113.7 "), "203.0.113.7");
  assert.equal(clientNet("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(clientNet("?"), "?");
  assert.equal(clientNet("not an address"), "not an address");
});

// ---------------------------------------------------------------- the running site
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-site-test-"));
const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", VAULT_PROGRAM = "6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd";
const usdcMint = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey, id = Buffer.alloc(8); id.writeBigUInt64LE(1n);
const poolAddr = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id], new PublicKey(PROGRAM))[0];
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let site, hang, base;
const inFlight = new AbortController();

test.before(async () => {
  hang = http.createServer(() => {});   // the RPC: accepts every request, answers none
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const rpc = `http://127.0.0.1:${hang.address().port}`, port = await freePort();
  fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc, programId: PROGRAM, test: true, pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: poolAddr.toBase58() }],
    vaultProgramId: VAULT_PROGRAM, usdcMint: usdcMint.toBase58() } }));
  fs.writeFileSync(path.join(tmp, "faucet.json"), JSON.stringify([...Keypair.generate().secretKey]));
  fs.mkdirSync(path.join(tmp, "static"));
  site = spawn(process.execPath, [new URL("./site.mjs", import.meta.url).pathname], { env: { ...process.env, SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", CLUSTER_RPC: rpc, PORT: String(port),
    DATA_DIR: path.join(tmp, "data"), STATIC_DIR: path.join(tmp, "static"), FAUCET_KEYPAIR: path.join(tmp, "faucet.json"), FAUCET_DAILY: "12", SYNC_SECS: "3600",
    TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(tmp, "notify.json") }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; site.stderr.on("data", (b) => { out += b; });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`site did not start:\n${out}`)), 30_000);
    site.stdout.on("data", (b) => { out += b; if (/solana perp site/.test(out)) { clearTimeout(t); ok(); } });
    site.on("exit", (c) => { clearTimeout(t); fail(new Error(`site exited ${c}:\n${out}`)); });
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => { inFlight.abort(); site?.kill("SIGKILL"); hang?.closeAllConnections(); hang?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

/** POST from `ip`: the status, or "in flight" when the site has not answered within `ms` (a faucet send under way). */
const post = (p, ip, body, ms = 1500) => Promise.race([
  fetch(base + p, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body), signal: inFlight.signal }).then(async (r) => ({ status: r.status, error: (await r.json()).error })).catch(() => ({ status: "aborted" })),
  new Promise((r) => setTimeout(() => r({ status: "in flight" }), ms)),
]);
const claim = (ip) => post("/api/faucet", ip, { address: Keypair.generate().publicKey.toBase58() });

test("faucet: five claims per IPv6 /64 a day, however the low 64 bits rotate; another /64 is another network", async () => {
  const first = await Promise.all([1, 2, 3, 4, 5].map((i) => claim(`2001:db8:1:2::${i}`)));
  assert.deepEqual(first.map((r) => r.status), Array(5).fill("in flight"));
  const sixth = await claim("2001:db8:1:2:abcd:ef01:2345:6789");
  assert.equal(sixth.status, 429, "a sixth address of the same /64 got through: IPv6 is counted per address");
  assert.match(sixth.error, /from this network/);
  assert.equal((await claim("2001:db8:1:3::1")).status, "in flight");
});

test("faucet: IPv4 is counted per address as before, and the daily total still caps everyone", async () => {
  const v4 = await Promise.all([1, 2, 3, 4, 5].map(() => claim("198.51.100.7")));
  assert.deepEqual(v4.map((r) => r.status), Array(5).fill("in flight"));
  assert.equal((await claim("198.51.100.7")).status, 429);
  assert.equal((await claim("198.51.100.8")).status, "in flight");   // 12 of FAUCET_DAILY=12 in flight now
  const empty = await claim("2001:db8:7:7::1");
  assert.equal(empty.status, 429); assert.match(empty.error, /empty for today/);
});

test("feedback: five a day per IPv6 /64 (and per IPv4 address)", async () => {
  const say = (ip) => post("/api/feedback", ip, { message: "hello from the limits test" });
  for (let i = 0; i < 5; i++) assert.equal((await say(`2001:db8:9:9::${i + 10}`)).status, 200);
  assert.equal((await say("2001:db8:9:9:ffff::1")).status, 429, "a sixth address of the same /64 got through");
  assert.equal((await say("2001:db8:9:a::1")).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await say("203.0.113.9")).status, 200);
  assert.equal((await say("203.0.113.9")).status, 429);
  assert.equal((await say("203.0.113.10")).status, 200);
});

test("faucet and feedback refuse a cross-site simple POST (text/plain) and a foreign Origin, before any limit counts", async () => {
  const raw = (p, headers, body) => fetch(base + p, { method: "POST", headers: { "cf-connecting-ip": "198.51.100.77", ...headers }, body, signal: inFlight.signal }).then((r) => r.status);
  const addr = JSON.stringify({ address: Keypair.generate().publicKey.toBase58() });
  assert.equal(await raw("/api/faucet", { "content-type": "text/plain" }, addr), 403, "text/plain body was taken as JSON");
  assert.equal(await raw("/api/faucet", { "content-type": "application/x-www-form-urlencoded" }, addr), 403);
  assert.equal(await raw("/api/faucet", { "content-type": "application/json", origin: "https://evil.example" }, addr), 403, "a foreign Origin was accepted");
  assert.equal(await raw("/api/feedback", { "content-type": "text/plain" }, JSON.stringify({ message: "cross-site note" })), 403);
  assert.equal(await raw("/api/feedback", { "content-type": "application/json", origin: "https://evil.example" }, JSON.stringify({ message: "cross-site note" })), 403);
  // this site's own Origin and no Origin (scripts) still reach the normal checks
  assert.equal(await raw("/api/feedback", { "content-type": "application/json", origin: "https://solana.sharepot.xyz" }, JSON.stringify({ message: "same-site note" })), 200);
  assert.equal(await raw("/api/feedback", { "content-type": "application/json" }, JSON.stringify({ message: "script note" })), 200);
});

// ---------------------------------------------------------------- vaults (INTERFACE.md)
const get = (p) => fetch(base + p, { signal: inFlight.signal }).then(async (r) => ({ status: r.status, cache: r.headers.get("cache-control"), text: await r.text() }));

test("health: both vaults (derived addresses), the USDC mint and the user lead (null until the pool is read)", async () => {
  const h = JSON.parse((await get("/api/health")).text);
  const vp = new PublicKey(VAULT_PROGRAM);
  const vault = (kind) => PublicKey.findProgramAddressSync([Buffer.from("vault"), poolAddr.toBuffer(), Buffer.from([kind])], vp)[0];
  const auth = (v) => PublicKey.findProgramAddressSync([Buffer.from("auth"), v.toBuffer()], vp)[0];
  assert.equal(h.usdcMint, usdcMint.toBase58());
  assert.equal(h.userLeadSecs, null, "the RPC never answered: unknown, not 0");
  assert.equal(h.vaults.length, 2);
  for (const kind of [0, 1]) {
    const v = h.vaults.find((x) => x.kind === kind);
    assert.equal(v.vault, vault(kind).toBase58());
    assert.equal(v.authority, auth(vault(kind)).toBase58());
    assert.equal(v.usdcMint, usdcMint.toBase58());
  }
});

test("vault plan: null when missing, the keeper's file byte for byte when fresh, null when older than 15 min; 30 s cache", async () => {
  const none = await get("/api/vault-plan");
  assert.equal(none.status, 200); assert.equal(none.text, "null"); assert.equal(none.cache, "max-age=30");
  const dir = path.join(tmp, "data", "perp", "solana-localnet", poolAddr.toBase58());
  fs.mkdirSync(dir, { recursive: true });
  const fresh = JSON.stringify({ at: Math.floor(Date.now() / 1000) - 60, pool: poolAddr.toBase58(), day: 3, final: false, vaults: { stable: { action: "wait" } } });
  fs.writeFileSync(path.join(dir, "vault-plan.json"), fresh);
  const r = await get("/api/vault-plan?s=SPY");
  assert.equal(r.text, fresh); assert.equal(r.cache, "max-age=30");
  assert.equal((await get(`/api/vault-plan?pool=${poolAddr.toBase58()}`)).text, fresh);
  fs.writeFileSync(path.join(dir, "vault-plan.json"), JSON.stringify({ at: Math.floor(Date.now() / 1000) - 16 * 60, day: 3 }));
  assert.equal((await get("/api/vault-plan")).text, "null", "a plan the keeper stopped updating is not shown");
  fs.writeFileSync(path.join(dir, "vault-plan.json"), "{ torn");
  assert.equal((await get("/api/vault-plan")).text, "null");
  assert.equal((await get("/api/vault-plan?s=QQQ")).status, 404);
});

test("faucet USDC: {token: \"usdc\"} has its own limits (an address may take both), same cross-site and IP rules", async () => {
  const usdc = (ip, address = Keypair.generate().publicKey.toBase58()) => post("/api/faucet", ip, { address, token: "usdc" });
  const first = await Promise.all([1, 2, 3, 4, 5].map((i) => usdc(`2001:db8:5:5::${i}`)));
  assert.deepEqual(first.map((r) => r.status), Array(5).fill("in flight"));
  const sixth = await usdc("2001:db8:5:5:9::9");
  assert.equal(sixth.status, 429); assert.match(sixth.error, /from this network/);
  // one address: stock tokens and USDC once each a day
  const a = Keypair.generate().publicKey.toBase58();
  assert.equal((await post("/api/faucet", "198.51.100.200", { address: a })).status, 429, "the stock tokens' daily total is spent by the earlier tests");
  assert.equal((await usdc("198.51.100.201", a)).status, "in flight");
  const again = await usdc("198.51.100.202", a);
  assert.equal(again.status, 429); assert.match(again.error, /already received test USDC today/);
  assert.equal((await post("/api/faucet", "198.51.100.203", { address: a, token: "doge" })).status, 400);
  const raw = (headers) => fetch(base + "/api/faucet", { method: "POST", headers: { "cf-connecting-ip": "198.51.100.204", ...headers }, body: JSON.stringify({ address: a, token: "usdc" }), signal: inFlight.signal }).then((r) => r.status);
  assert.equal(await raw({ "content-type": "text/plain" }), 403);
  assert.equal(await raw({ "content-type": "application/json", origin: "https://evil.example" }), 403);
});

test("vault history: the keeper's file, newest first, without its working record; empty when missing", async () => {
  const dir = path.join(tmp, "data", "perp", "solana-localnet", poolAddr.toBase58());
  const empty = JSON.parse((await get("/api/vault-history")).text);
  assert.deepEqual(empty.closes, []);
  fs.writeFileSync(path.join(dir, "vault-history.json"), JSON.stringify({ pool: poolAddr.toBase58(), record: { lastSettled: 9, tiers: [] },
    closes: [{ day: 4, value: "10100000000", vaults: { stable: { fundingTokens: "12" }, stock: null } }, { day: 5, value: "10300000000", vaults: { stable: null, stock: null }, note: "x" }] }));
  const r = await get("/api/vault-history?s=SPY"), h = JSON.parse(r.text);
  assert.deepEqual(h.closes.map((c) => c.day), [5, 4]);
  assert.equal(h.closes[1].vaults.stable.fundingTokens, "12");
  assert.ok(!("record" in h)); assert.equal(r.cache, "max-age=60");
});

test("vault events and a wallet's vault activity: shapes, and kind checked", async () => {
  assert.equal((await get("/api/vault-events?s=SPY&kind=2")).status, 400);
  const e = JSON.parse((await get("/api/vault-events?s=SPY&kind=1")).text);
  assert.equal(e.kind, 1); assert.deepEqual(e.rows, []);
  const v = PublicKey.findProgramAddressSync([Buffer.from("vault"), poolAddr.toBuffer(), Buffer.from([1])], new PublicKey(VAULT_PROGRAM))[0];
  assert.equal(e.vault, v.toBase58());
  const a = JSON.parse((await get(`/api/vault-activity/${Keypair.generate().publicKey.toBase58()}`)).text);
  assert.deepEqual(a.rows, []);
  assert.equal((await get("/api/vault-activity/not-an-address")).status, 404);
});

test("pages: /vault serves the vault page", async () => {
  fs.writeFileSync(path.join(tmp, "static", "sperp-vault.html"), "<!doctype html><title>vaults</title>");
  const r = await get("/vault");
  assert.equal(r.status, 200); assert.match(r.text, /<title>vaults<\/title>/);
});

test("event index: the perp's events inside another program's CPI are kept (the vaults' own entries and exits)", async () => {
  const C = await import("./chain.mjs");
  const anchor = (await import("@coral-xyz/anchor")).default;
  const ev = C.program.idl.events.find((x) => /depositRequested/i.test(x.name));
  const body = C.coder.types.encode(ev.name, { pool: PublicKey.default, user: PublicKey.default, day: new anchor.BN(4), tier: 2, amount: new anchor.BN(123) });
  const data = `Program data: ${Buffer.concat([Buffer.from(ev.discriminator), body]).toString("base64")}`;
  const P = C.programId.toBase58(), V = VAULT_PROGRAM, T = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const cpi = [`Program ${V} invoke [1]`, "Program log: Instruction: PerpEnter", `Program ${P} invoke [2]`, `Program ${T} invoke [3]`, `Program ${T} success`, data,
    `Program ${P} consumed 2000 of 3000 compute units`, `Program ${P} success`, data, `Program ${V} success`];
  const rows = C.eventsOfLogs(cpi);
  assert.equal(rows.length, 1, "the perp's event inside the CPI, and not the same bytes logged by the vault program");
  assert.equal(rows[0].ev, "DepositRequested"); assert.equal(rows[0].a.amount, "123");
  assert.equal(C.eventsOfLogs([`Program ${P} invoke [1]`, data, `Program ${P} success`]).length, 1, "top level as before");
  assert.equal(C.eventsOfLogs([`Program ${P} invoke [1]`, data, `Program ${P} failed: custom program error: 0x1`, `Program ${T} invoke [1]`, data, `Program ${T} success`]).length, 1);
});
