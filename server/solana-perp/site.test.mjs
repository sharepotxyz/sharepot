// node --test server/solana-perp/site.test.mjs — the site's per-client daily limits (audit 2026-12-01, F009): an IPv6
// client counts as its /64, so rotating addresses inside one /64 buys no more faucet or feedback quota; IPv4 and the
// faucet's daily total are as before. The second part runs the real site.mjs on 127.0.0.1 against an RPC that never
// answers (a faucet request then stays in flight and keeps its place in the counts); no key with any funds, no
// network beyond this host, no Telegram.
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
const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X";
const mint = Keypair.generate().publicKey, id = Buffer.alloc(8); id.writeBigUInt64LE(1n);
const poolAddr = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id], new PublicKey(PROGRAM))[0];
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let site, hang, base;
const inFlight = new AbortController();

test.before(async () => {
  hang = http.createServer(() => {});   // the RPC: accepts every request, answers none
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const rpc = `http://127.0.0.1:${hang.address().port}`, port = await freePort();
  fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc, programId: PROGRAM, test: true, pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool: poolAddr.toBase58() }] } }));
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
