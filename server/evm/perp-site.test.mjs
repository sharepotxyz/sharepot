// node --test server/evm/perp-site.test.mjs — the Base site's evidence route (judge review 2026-12-06): every pool
// numbers its own days from 1, so a retired pool's evidence must be asked for by its address; the history page does,
// and a symbol still reaches the live pool. Runs the real perp-site.mjs on 127.0.0.1 against a chain RPC that never
// answers (nothing here needs the chain: the files are on disk), with a chains file of its own; no key, no network
// beyond this host, no Telegram.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perp-site-test-"));
const LIVE = "0xa5f0cf6adce0d99ae716c108f5df2bfeb85f4e45", OLD = "0x834412789E5D585f4835670909f64Aaf6dacAC5F", TSLA = "0xa75b457a5b12e4482a165a07594a146bdcb95dc0";
const DEMO = "0x2222222222222222222222222222222222222222";   // the demo replay pool (replayPools)
const TOKEN = "0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915", TTOKEN = "0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6";
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const dir = (a) => path.join(tmp, "data", "perp", "sitetest", a.toLowerCase());
let site, hang, base;

test.before(async () => {
  hang = http.createServer(() => {});   // the chain: accepts every request, answers none
  await new Promise((r) => hang.listen(0, "127.0.0.1", r));
  const rpc = `http://127.0.0.1:${hang.address().port}`, port = await freePort();
  fs.writeFileSync(path.join(tmp, "chains.json"), JSON.stringify({ sitetest: { name: "site test", chainId: 31337, rpc, explorer: "https://example.invalid", test: true, perps: [
    { symbol: "NVDA", tokenSymbol: "NVDAc", pool: LIVE, token: TOKEN, deployBlock: 1 },
    { symbol: "TSLA", tokenSymbol: "TSLAc", pool: TSLA, token: TTOKEN, deployBlock: 1 },
    { symbol: "NVDA", tokenSymbol: "NVDAc", pool: OLD, token: TOKEN, deployBlock: 1, retired: true },
  ], replayPools: [{ symbol: "REPLAY", name: "NVDA replay (demo)", tokenSymbol: "NVDAc", pool: DEMO, token: TOKEN, deployBlock: 1, replay: { fixture: "server/fixtures/nvda-replay.json", daySecs: 300, idleSecs: 86400 } }] } }));
  fs.mkdirSync(path.join(tmp, "static"));
  // day 3 of each NVDA pool: different files (the retired pool's 20 Nov, the live pool's own day 3)
  for (const [a, body] of [[LIVE, '{"symbol":"NVDA","date":"2026-12-08"}'], [OLD, '{"symbol":"NVDA","date":"2026-11-20","close":125.53}'], [TSLA, '{"symbol":"TSLA","date":"2026-12-08"}'], [DEMO, '{"symbol":"NVDA","date":"2026-09-15","replay":{"day":3}}']]) {
    fs.mkdirSync(dir(a), { recursive: true }); fs.writeFileSync(path.join(dir(a), "evidence-3.json"), body);
  }
  site = spawn(process.execPath, [new URL("./perp-site.mjs", import.meta.url).pathname], { env: { ...process.env, EVM_CHAINS: path.join(tmp, "chains.json"), EVM_CHAIN: "sitetest", EVM_RPC: rpc, PORT: String(port),
    DATA_DIR: path.join(tmp, "data"), STATIC_DIR: path.join(tmp, "static"), SYNC_SECS: "3600", EVM_FAUCET_KEY_FILE: "",
    TELEGRAM_CONFIG: "/nonexistent/telegram.json", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(tmp, "notify.json") }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; site.stderr.on("data", (b) => { out += b; });
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`site did not start:\n${out}`)), 30_000);
    site.stdout.on("data", (b) => { out += b; if (/perp site \(sitetest\)/.test(out)) { clearTimeout(t); ok(); } });
    site.on("exit", (c) => { clearTimeout(t); fail(new Error(`site exited ${c}:\n${out}`)); });
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => { site?.kill("SIGKILL"); hang?.closeAllConnections(); hang?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.text(), type: r.headers.get("content-type") }; };

test("evidence by address: the retired pool's own day 3, not the live pool's", async () => {
  const old = await get(`/api/evidence/${OLD}/3`);
  assert.equal(old.status, 200); assert.equal(old.body, fs.readFileSync(path.join(dir(OLD), "evidence-3.json"), "utf8")); assert.match(old.type, /application\/json/);
  assert.equal((await get(`/api/evidence/${OLD.toLowerCase()}/3`)).body, old.body, "the address in lower case names the same pool");
  assert.equal((await get(`/api/evidence/${LIVE}/3`)).body, '{"symbol":"NVDA","date":"2026-12-08"}');
  assert.equal((await get(`/api/evidence/${TSLA}/3`)).body, '{"symbol":"TSLA","date":"2026-12-08"}');
});

test("evidence by symbol and by bare day: still the live pool (links made before the address form keep working)", async () => {
  assert.equal((await get("/api/evidence/NVDA/3")).body, '{"symbol":"NVDA","date":"2026-12-08"}');
  assert.equal((await get("/api/evidence/tsla/3")).body, '{"symbol":"TSLA","date":"2026-12-08"}');
  assert.equal((await get("/api/evidence/3")).body, '{"symbol":"NVDA","date":"2026-12-08"}');
});

test("evidence: an address that is not one of the pools, a missing day, an unknown symbol: 404, never another pool's file", async () => {
  assert.equal((await get("/api/evidence/0x0000000000000000000000000000000000000001/3")).status, 404);
  assert.equal((await get(`/api/evidence/${OLD}/4`)).status, 404);
  assert.equal((await get("/api/evidence/AAPL/3")).status, 404);
});

test("the demo replay pool: listed apart in /api/health (never in pools), its recorded file served byte for byte, its own evidence by address and symbol", async () => {
  const h = JSON.parse((await get("/api/health")).body);
  assert.deepEqual(h.pools.map((p) => p.symbol), ["NVDA", "TSLA"], "live pools only");
  assert.ok(!h.retiredPools.some((p) => p.pool.toLowerCase() === DEMO));
  assert.equal(h.replayPools.length, 1);
  const r = h.replayPools[0];
  assert.deepEqual([r.symbol, r.name, r.pool, r.token, r.stock, r.daySecs, r.idleSecs, r.sessions, r.from, r.to, r.file], ["REPLAY", "NVDA replay (demo)", DEMO, TOKEN, "NVDA", 300, 86400, 60, "2026-09-11", "2026-12-04", "server/fixtures/nvda-replay.json"]);
  assert.ok(!h.vaultKeeper.some((k) => k.pool === DEMO), "no vault keeper health for it");
  const file = await get(`/api/replay-file?pool=${DEMO}`);
  assert.equal(file.status, 200); assert.equal(file.body, fs.readFileSync(new URL("../fixtures/nvda-replay.json", import.meta.url), "utf8"));
  assert.equal((await get("/api/replay-file?s=REPLAY")).body, file.body);
  assert.equal((await get("/api/replay-file?s=NVDA")).status, 404, "a live pool has no replay file");
  assert.equal((await get("/api/replay-file")).status, 404);
  assert.equal((await get(`/api/evidence/${DEMO}/3`)).body, '{"symbol":"NVDA","date":"2026-09-15","replay":{"day":3}}');
  assert.equal((await get("/api/evidence/REPLAY/3")).body, '{"symbol":"NVDA","date":"2026-09-15","replay":{"day":3}}');
  assert.equal((await get("/api/evidence/3")).body, '{"symbol":"NVDA","date":"2026-12-08"}', "the bare day is still the first live pool's");
});
