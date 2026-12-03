// node --test server/solana-perp/site-sync.test.mjs — the site's event index when its cursor (the last transaction it
// indexed) is gone from the RPC's history (pruned, or a node with a shorter history): getSignaturesForAddress with that
// `until` fails for good, which used to stall the index forever. It now pages back to the newest transaction already
// indexed and goes on from there. A fake JSON-RPC server on 127.0.0.1; no key with funds, no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Keypair, PublicKey } from "@solana/web3.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sperp-sync-test-"));
const PROGRAM = "HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X", VAULT_PROGRAM = "6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd";
const mint = Keypair.generate().publicKey, id = Buffer.alloc(8); id.writeBigUInt64LE(1n);
const pool = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer(), id], new PublicKey(PROGRAM))[0].toBase58();
const stableVault = PublicKey.findProgramAddressSync([Buffer.from("vault"), new PublicKey(pool).toBuffer(), Buffer.from([0])], new PublicKey(VAULT_PROGRAM))[0].toBase58();
const sig = (c) => c.repeat(88).slice(0, 88);
const GONE = sig("G"), OLD = sig("O"), NEW1 = sig("N"), NEW2 = sig("M");
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const asked = [];
let rpc, site;

test.before(async () => {
  rpc = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
      const body = JSON.parse(b), one = (q) => {
        if (q.method === "getSignaturesForAddress") {
          const [addr, cfg = {}] = q.params; asked.push({ addr, until: cfg.until ?? null });
          if (cfg.until === GONE) return { jsonrpc: "2.0", id: q.id, error: { code: -32009, message: `Transaction ${GONE} not found` } };
          // newest first: two new transactions, then the one the index already has, then older history
          const list = addr === stableVault ? [NEW2, NEW1, OLD, sig("A"), sig("B")] : [];
          return { jsonrpc: "2.0", id: q.id, result: list.map((s, i) => ({ signature: s, slot: 100 - i, err: null, memo: null, blockTime: 1_800_000_000 - i, confirmationStatus: "finalized" })) };
        }
        if (q.method === "getTransaction") return { jsonrpc: "2.0", id: q.id, result: { slot: 99, blockTime: 1_800_000_000, meta: { err: null, logMessages: [], fee: 5000, preBalances: [], postBalances: [] }, transaction: { signatures: [q.params[0]], message: { accountKeys: [], header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 }, instructions: [], recentBlockhash: PublicKey.default.toBase58() } }, version: "legacy" } };
        return { jsonrpc: "2.0", id: q.id, result: q.method === "getAccountInfo" ? { context: { slot: 1 }, value: null } : null };
      };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${rpc.address().port}`, port = await freePort();
  fs.writeFileSync(path.join(tmp, "perps.json"), JSON.stringify({ localnet: { rpc: url, programId: PROGRAM, test: true, pools: [{ symbol: "SPY", tokenSymbol: "SPYx", id: 1, mint: mint.toBase58(), pool }], vaultProgramId: VAULT_PROGRAM, usdcMint: Keypair.generate().publicKey.toBase58() } }));
  // the index as a run long ago left it: one row of the transaction OLD, and a cursor the RPC has forgotten
  const dir = path.join(tmp, "data", "perp", "solana-localnet", pool); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "vault-events.jsonl"), JSON.stringify({ ev: "DayClosed", slot: 1, ts: 1, tx: OLD, li: 0, kind: 0, a: { vault: stableVault } }) + "\n");
  fs.writeFileSync(path.join(dir, "vault-0-events.cursor"), GONE);
  fs.mkdirSync(path.join(tmp, "static"));
  site = spawn(process.execPath, [new URL("./site.mjs", import.meta.url).pathname], { env: { ...process.env, SOLANA_PERPS_FILE: path.join(tmp, "perps.json"), SOLANA_PERP_NET: "localnet", CLUSTER_RPC: url, PORT: String(port),
    DATA_DIR: path.join(tmp, "data"), STATIC_DIR: path.join(tmp, "static"), SYNC_SECS: "1", TELEGRAM_CONFIG: "/nonexistent", NOTIFY_EXEC: "", NOTIFY_STATE: path.join(tmp, "n.json") }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; site.stdout.on("data", (c) => { out += c; }); site.stderr.on("data", (c) => { out += c; });
  site.out = () => out;
});
test.after(() => { site?.kill("SIGKILL"); rpc?.closeAllConnections(); rpc?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("a cursor the RPC no longer knows: the index pages back to its newest known transaction and moves on, instead of stalling", async () => {
  const cursor = path.join(tmp, "data", "perp", "solana-localnet", pool, "vault-0-events.cursor");
  for (let i = 0; i < 60 && fs.readFileSync(cursor, "utf8").trim() !== NEW2; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(fs.readFileSync(cursor, "utf8").trim(), NEW2, site.out());
  assert.match(site.out(), /index cursor of .* is gone from the RPC's history/);
  assert.ok(asked.some((q) => q.addr === stableVault && q.until === GONE) && asked.some((q) => q.addr === stableVault && q.until === null), "it asked with the old cursor, then without");
  assert.ok(!/event sync SPY failed/.test(site.out()), "the sync did not fail");
});
