// The SharePot Perp site (Base): its pages from web/dist-base and a small API, in one process on 127.0.0.1 (Caddy fronts
// it as base.sharepot.xyz, and only for Cloudflare's edge, so the CF-* headers below are Cloudflare's). One live pool per
// stock (chains.json `perps`: NVDA, TSLA, META …); `?s=<SYMBOL>` picks one where it matters, the first is the default.
// Retired pools (an older pool of the same stock, `retired: true`) stay indexed so their holders can see and leave
// them: `?pool=<address>` reaches any pool, live or retired.
//   /, /history, /me, /faucet, /docs   the pages (perp.html, perp-history.html, perp-me.html, perp-faucet.html, perp-docs.html), the same
//                             bytes for everyone so Cloudflare can cache them; each page asks /api/health whether this
//                             visitor is in the United States (readable, nothing can be sent) and sends nothing until told
//   /api/health               chain, the pools, faucet on/off, the caller's country as Cloudflare reports it
//   /api/days?s=SYM|pool=0x…  every scheduled day of that pool: its close, the token value proposed and settled, what
//                             moved, the funding paid, the transactions, and a summary of the price evidence
//   /api/evidence/0x…/:day    the evidence file itself, byte for byte: its sha256 is the hash recorded on-chain; by the
//                             pool's address (any pool, retired too: each pool numbers its own days from 1), or
//                             /api/evidence/SYM/:day for the live pool of SYM, /api/evidence/:day for the first live
//                             pool (server/evidence-route.mjs)
//   /api/activity/:address    one wallet's entries, cancels, exits, bookings and withdrawals in every pool (from the event index)
//   /vault                    the vaults' page (bvault.html, or perp-vault.html; served only once the build has it)
//   /api/vault-plan           the vault keeper's plan for every pool's current day (server/evm-vault/run.mjs writes
//                             DATA_DIR/perp/<chain>/<stable vault>/vault-plan.json), as written; null when missing or older
//                             than 15 min (the keeper has stopped). Contract: server/evm/VAULT-INTERFACE.md
//   /api/vault-history?s=SYM | ?v=stable  per close, what the stock vault of SYM / the stable vault earned: price move,
//                             funding, fees, NAV (the keeper's vault-history.json, newest first)
//   /api/vault-events?v=stable|SYM  a vault's own events (closes, trades, its perp actions, members' requests), newest first
//   /api/vault-activity/:address?limit=&offset=  one wallet's vault deposits, withdrawals, bookings and claims, newest first
// With vaults on (chains.json `usdc` + `stableVault`), /api/health also lists them, the USDC, the user lead, the retired
// pools apart from the live ones, and the keeper's last run and gaps (vault-status.json, which the keeper publishes from
// its own host: scripts/base-vault-keeper-cron.sh) — `ok` is false when the keeper is stale or failing.
// Every page is served with a Content-Security-Policy, as the Solana site's (server/solana-perp/site.mjs): scripts only
// from this site (and Cloudflare's Web Analytics beacon), no plugins, no <base>, requests only to this site, the chain's
// public RPC and the beacon's endpoint (SITE_CONNECT_SRC adds origins), no framing; API answers and assets get
// "default-src 'none'".
// The vaults' events are indexed like the pools' (one file per vault, DATA_DIR/perp/<chain>/<vault>/vault-events.jsonl),
// bounded as on Solana (audit 2026-12-02 清單外 C, fix review FR-6): a MemberSynced that booked nothing is not kept; a
// vault's own events keep their newest VAULT_EVENTS_MAX in a bucket members' requests never count against; members'
// rows keep their newest VAULT_ROWS_PER_ADDRESS per address, and past VAULT_MEMBER_ROWS_MAX for the vault the longest
// histories lose their oldest rows first (a flood from many addresses cannot push out a member with a few rows).
//   /api/replay-file?pool=0x…|s=SYM  a demo replay pool's recorded sessions (server/evm/replay.mjs), byte for byte;
//                             /api/health `replayPools` lists those pools (indexed and served like the others, each on
//                             its own: never in `pools`, the vaults, the keeper's health or anything summed across pools)
//   /api/gas (POST)           {address}: a little test ETH for fees (test networks only)
//   /api/feedback (POST)      free-text feedback
// The event index (DATA_DIR/perp/<chain>/<pool>/events.jsonl, one per pool) is kept by this process: every 30 s it reads
// the new blocks of each pool, re-reading the newest ones (a public RPC node behind the head answers eth_getLogs with an
// empty list). Separate from the Solana and Robinhood processes on purpose: nothing here can take those sites down.
//   env: PORT (5043), EVM_CHAIN (base-sepolia), STATIC_DIR, DATA_DIR, EVM_FAUCET_KEY_FILE, GAS_FAUCET_ETH (0.0003),
//        GAS_FAUCET_DAILY (300), VAULT_EVENTS_MAX (5000 per vault), VAULT_ROWS_PER_ADDRESS (200), VAULT_MEMBER_ROWS_MAX
//        (50000 per vault), VAULT_KEEPER_STALE_SECS (600), SITE_CONNECT_SRC (more origins the pages may call), SYNC_SECS (30)
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, http as viemHttp } from "viem";
import { CHAIN_KEY, chainCfg, publicClient, walletFor } from "./chain.mjs";
import { perpAbi, readEpoch, readState, POOLS, PLACEHOLDERS, REPLAY_POOLS, assertReplayConfig, poolDir, CAL, State } from "./perp.mjs";
import { loadFixture } from "../solana-perp/replay.mjs";
import { STABLE_VAULT, USDC, VAULTS_ON, VAULTS_DEPLOY_BLOCK, vaultList, stableVaultAbi, stockVaultAbi } from "../evm-vault/vchain.mjs";
import { notify } from "../notify.mjs";
import { memberRowsToDrop } from "../vault-index.mjs";
import { publicGap } from "../evm-vault/status.mjs";
import { evidenceTarget } from "../evidence-route.mjs";

const PORT = Number(process.env.PORT ?? 5043);
const STATIC = path.resolve(process.env.STATIC_DIR ?? new URL("../../web/dist-base", import.meta.url).pathname);
const DATA = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
if (!POOLS.length) throw new Error(`chains.json ${CHAIN_KEY}: no perp pools`);
assertReplayConfig();   // a demo replay pool's entry that is wrong: fix it rather than serve without it
// Wallets that are ours, shown as such on the site: the demo bots and the vaults' platform seed (chains.json
// perpDemoWallets) and the treasury (read from the first live pool; every live pool has the same: the platform's fee
// account since 2026-12-04; the vaults are fee-free as listed vaults). The contest's rules disqualify presenting them as users.
const DEMO = (chainCfg.perpDemoWallets ?? []).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a));
/** Our own throwaway wallets (browser checks, audits, the demo video), labelled as ours like the demo bots. */
const TEST_WALLETS = (chainCfg.perpTestWallets ?? []).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a));
let TREASURY = null, USER_LEAD = null;
const FIRST_LIVE = POOLS.find((p) => !p.retired) ?? POOLS[0];
// the treasury and the user lead can change (setTreasury, setUserLead): re-read every minute
const readFirstPool = () => Promise.all([publicClient.readContract({ address: FIRST_LIVE.address, abi: perpAbi, functionName: "treasury" }), publicClient.readContract({ address: FIRST_LIVE.address, abi: perpAbi, functionName: "userLeadSecs" }).catch(() => 0n)])
  .then(([t, l]) => { TREASURY = t; USER_LEAD = Number(l); }).catch(() => {});
readFirstPool(); setInterval(readFirstPool, 60_000).unref();
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".mp4": "video/mp4" };
// The United States and its territories (Cloudflare country codes). The contest's rules and the stock tokens' issuer
// both exclude US persons; the page still loads (anyone may read it) but cannot send anything.
const BLOCKED = new Set(["US", "PR", "GU", "VI", "AS", "MP", "UM"]);
const country = (req) => String(req.headers["cf-ipcountry"] ?? "").toUpperCase().slice(0, 2);
const isBlocked = (req) => BLOCKED.has(country(req));
// Caddy overwrites CF-Connecting-IP with the client IP it trusts (only Cloudflare's ranges reach this site)
const clientIp = (req) => String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "?").trim();
const isAddr = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SharePot Perp · Page not found</title><link rel="icon" href="/favicon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;color:#111827;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{text-align:center;padding:24px}h1{font-size:28px;margin:0 0 8px}a{color:#5b4bdb;font-weight:600}</style></head>
<body><main><h1>Page not found</h1><p>This address is not a page of SharePot Perp.</p><p><a href="/">Go to the pools</a> · <a href="/docs">How it works</a></p></main></body></html>`;
const SEC = { "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" };
const sha256 = (s) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;
const NOT_FOUND_SEC = { ...SEC, "content-security-policy": `default-src 'none'; style-src ${sha256(NOT_FOUND_HTML.match(/<style>([\s\S]*?)<\/style>/)[1])}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` };
const originOf = (u) => { try { const x = new URL(String(u)); return /^(https?|wss?):$/.test(x.protocol) ? x.origin : null; } catch { return null; } };
// Cloudflare Web Analytics, as on the Solana site: Cloudflare's edge injects its beacon script into every page and the
// beacon reports to cloudflareinsights.com; the owner keeps it (visitor counts). Cloudflare already serves these pages,
// so this adds no party the pages did not trust already. Nothing else is allowed beyond this site and the RPC.
const CF_BEACON_SCRIPT = "https://static.cloudflareinsights.com", CF_BEACON_CONNECT = "https://cloudflareinsights.com";
/** Where the pages send requests: this site, the chain's public RPC they are built for (chains.json `rpc`: the pages'
 *  reads and a browser wallet's sends both go there; an extension wallet talks to its own provider, not from the page),
 *  Cloudflare's beacon, and SITE_CONNECT_SRC. */
const CONNECT_SRC = [...new Set(["'self'", originOf(chainCfg.rpc), CF_BEACON_CONNECT, ...String(process.env.SITE_CONNECT_SRC ?? "").split(/\s+/).filter(Boolean).map(originOf)].filter(Boolean))];
/** A page's policy, the Solana site's (black-box 12-03 #07): inline scripts only by their hashes (none in a Vite build). */
function pageCsp(html) {
  const inline = [...new Set([...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((x) => x.trim()).map(sha256))];
  return ["default-src 'none'", `script-src 'self' ${CF_BEACON_SCRIPT}${inline.map((h) => " " + h).join("")}`, "style-src 'self' 'unsafe-inline'", "style-src-elem 'self'", "style-src-attr 'unsafe-inline'",
    "img-src 'self'", "media-src 'self'", "manifest-src 'self'", `connect-src ${CONNECT_SRC.join(" ")}`, "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join("; ");
}
const json = (res, code, body, extra = {}) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...SEC, ...extra }); res.end(JSON.stringify(body)); };
const readBody = (req, max = 2048) => new Promise((ok, err) => { let b = ""; req.on("data", (c) => { b += c; if (b.length > max) { err(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } }); req.on("end", () => ok(b)); req.on("error", err); });
const log = (...a) => console.log(new Date().toISOString(), ...a);
// Read budgets, per minute: per address, and for the whole site. Counters reset only when the minute turns — a flood
// of fresh addresses fills the table and is refused, it cannot clear anyone's count. A request refused by its own
// address's budget is not counted against the site's: one address hammering /api/days used to use up the site budget
// and lock everyone else out for the rest of the minute (weekly audit 2026-11-17).
const READS_PER_MINUTE = 120, SITE_READS_PER_MINUTE = 3_000; const seenReads = new Map(); let readMinute = 0, siteReads = 0;
function chargeRead(req) {
  const m = Math.floor(Date.now() / 60_000); if (m !== readMinute) { readMinute = m; seenReads.clear(); siteReads = 0; }
  const ip = clientIp(req);
  if (!seenReads.has(ip) && seenReads.size >= 50_000) throw Object.assign(new Error("the site is busy; try again in a minute"), { status: 429 });
  const n = (seenReads.get(ip) ?? 0) + 1; seenReads.set(ip, n);
  if (n > READS_PER_MINUTE) throw Object.assign(new Error("too many requests; try again in a minute"), { status: 429 });
  if (++siteReads > SITE_READS_PER_MINUTE) throw Object.assign(new Error("the site is busy; try again in a minute"), { status: 429 });
}

// ---------- event index (one per pool) ----------
// Base Sepolia makes a block about every 0.2 s (≈430k a day) and its own public RPC answers eth_getLogs for 200 blocks
// at most, so the index reads logs from a node that takes wide ranges (chains.json perpLogsRpcs), and re-reads the
// newest perpLogsConfirm blocks every time (a node behind the head returns an empty list, not an error).
// Several such nodes, in order (chains.json perpLogsRpcs: [{url, window}]): a free gateway may rate-limit this host's
// IP (Tenderly does the VPS's), so each window falls back to the next node instead of the index stopping.
// A local test chain (chain id 31337) reads its own RPC (EVM_RPC) in one window.
const LOG_SOURCES = (chainCfg.chainId === 31337 ? [{ url: process.env.EVM_RPC ?? chainCfg.rpc, window: 1_000_000 }] : chainCfg.perpLogsRpcs ?? [{ url: chainCfg.perpLogsRpc ?? chainCfg.rpc, window: chainCfg.perpLogsWindow ?? 9_000 }])
  .filter((x) => /^https:\/\//.test(x.url ?? "") || (chainCfg.chainId === 31337 && /^http:\/\/127\.0\.0\.1:\d+/.test(x.url ?? "")))
  .map((x) => ({ url: x.url, window: Number(x.window) || 9_000, client: createPublicClient({ transport: viemHttp(x.url, { retryCount: 2, retryDelay: 800 }) }) }));
const CONFIRM = chainCfg.chainId === 31337 ? 0 : Number(chainCfg.perpLogsConfirm ?? 600);
let logSrc = 0;   // the node that answered last; a run starts with it
async function withLogs(fn) {
  let lastErr;
  for (let k = 0; k < LOG_SOURCES.length; k++) {
    const i = (logSrc + k) % LOG_SOURCES.length;
    try { const r = await fn(LOG_SOURCES[i]); logSrc = i; return r; } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error("no log source configured");
}
/** The last block a log node is asked for: never past its own head (a node behind answers an empty list, and the
 *  cursor would move past events it has not seen: audit 2026-12-03 R17); a node behind `from` is skipped. */
async function windowEnd(src, from, head) {
  const own = Number(await src.client.getBlockNumber());
  if (own < from) throw new Error(`log node behind (${own} < ${from})`);
  return Math.min(head, own, from + src.window - 1);
}
const plain = (v) => (typeof v === "bigint" ? v.toString() : typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v);
const rowKey = (r) => `${r.tx}:${r.li}`;
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);

/** Everything the site keeps per pool: the live and retired pools, then the demo replay pools (perp.mjs REPLAY_POOLS). */
const SITES = [...POOLS, ...REPLAY_POOLS].map((pool) => {
  const dir = poolDir(pool, DATA), eventsFile = path.join(dir, "events.jsonl");
  const events = readJsonl(eventsFile);
  return { pool, dir, eventsFile, cursorFile: path.join(dir, "events.cursor"), events, seenKeys: new Set(events.map(rowKey)), lastSyncAt: 0, syncError: "", daysCache: null, daysAt: 0, daysInFlight: null };
});
const LIVE = SITES.filter((S) => !S.pool.retired && !S.pool.replay);
const REPLAYS = SITES.filter((S) => S.pool.replay);
if (!LIVE.length) throw new Error(`chains.json ${CHAIN_KEY}: every deployed perp pool is retired${PLACEHOLDERS.length ? ` and the new pools (${PLACEHOLDERS.join(", ")}) are placeholders: fill in their addresses first (deploy/base-vault.md)` : ""}`);
const BY_SYMBOL = new Map([...LIVE, ...REPLAYS].map((s) => [s.pool.symbol, s]));
const BY_ADDRESS = new Map(SITES.map((s) => [s.pool.address.toLowerCase(), s]));
/** The pool a request names: ?pool=<address> (any, retired too), else ?s=<SYMBOL> (a live one), else the first live
 *  one; null when the name is not one of ours. */
const siteFor = (url) => {
  const a = (url.searchParams.get("pool") ?? "").toLowerCase();
  if (a) return BY_ADDRESS.get(a) ?? null;
  const s = (url.searchParams.get("s") ?? "").toUpperCase();
  return s ? BY_SYMBOL.get(s) ?? null : LIVE[0];
};

async function syncPool(S) {
  const { pool } = S;
  const head = Number(await withLogs((src) => src.client.getBlockNumber()));
  const saved = fs.existsSync(S.cursorFile) ? Number(fs.readFileSync(S.cursorFile, "utf8").trim()) : NaN;
  const cursor = Number.isFinite(saved) && saved > 0 ? saved : pool.deployBlock || head;   // a garbled cursor re-reads from the deploy block, never stops
  for (let from = Math.max(pool.deployBlock, cursor - CONFIRM); from <= head; ) {
    let to = from;
    const logs = await withLogs(async (src) => { to = await windowEnd(src, from, head); return src.client.getContractEvents({ address: pool.address, abi: perpAbi, fromBlock: BigInt(from), toBlock: BigInt(to) }); });
    const fresh = logs.filter((l) => !S.seenKeys.has(`${l.transactionHash}:${l.logIndex}`));
    if (fresh.length) {
      const blocks = [...new Set(fresh.map((l) => l.blockNumber))];
      const ts = new Map(await Promise.all(blocks.map(async (b) => [b, Number((await publicClient.getBlock({ blockNumber: b })).timestamp)])));
      const rows = fresh.map((l) => ({ ev: l.eventName, block: Number(l.blockNumber), ts: ts.get(l.blockNumber), tx: l.transactionHash, li: l.logIndex, a: Object.fromEntries(Object.entries(l.args ?? {}).map(([k, v]) => [k, plain(v)])) }));
      fs.appendFileSync(S.eventsFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      for (const r of rows) { S.seenKeys.add(rowKey(r)); S.events.push(r); }
      S.daysCache = null;
    }
    fs.writeFileSync(S.cursorFile, String(to + 1));
    from = to + 1;
  }
}
// ---------- the vaults' event index (one per vault, bounded) ----------
const emptySync = (r) => r.ev === "MemberSynced" && String(r.a?.shares ?? "0") === "0" && String(r.a?.owed ?? "0") === "0";
const VAULT_EVENTS_MAX = Number(process.env.VAULT_EVENTS_MAX ?? 5000), ROWS_PER_ADDRESS = Number(process.env.VAULT_ROWS_PER_ADDRESS ?? 200);
const MEMBER_ROWS_MAX = Number(process.env.VAULT_MEMBER_ROWS_MAX ?? 50_000), ROWS_FLOOR = Number(process.env.VAULT_ROWS_FLOOR ?? 20);
const MEMBER_EVENTS = new Set(["Deposited", "WithdrawRequested", "Claimed", "MemberSynced"]);
const VSTORES = vaultList().map((v) => {
  const dir = path.join(DATA, "perp", CHAIN_KEY, v.vault.toLowerCase()); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "vault-events.jsonl"), rows = readJsonl(file);
  return { ...v, abi: v.kind === "stable" ? stableVaultAbi : stockVaultAbi, dir, file, cursorFile: path.join(dir, "vault-events.cursor"), rows, seen: new Set(rows.map(rowKey)), lastSyncAt: 0, syncError: "" };
});
const STABLE_DIR = VAULTS_ON ? path.join(DATA, "perp", CHAIN_KEY, STABLE_VAULT.toLowerCase()) : null;
// the vaults' index starts at their deployment: without it a lost cursor would restart at the head and lose their history
if (VAULTS_ON && !VAULTS_DEPLOY_BLOCK) throw new Error(`chains.json ${CHAIN_KEY}: vaults are on but vaultsDeployBlock is missing (scripts/base-vault-init.mjs config writes it)`);
/** Keeps one vault's index bounded without letting anyone push out other people's history (as the Solana site's
 *  boundVaultIndex): the vault's own events a bucket of their own (newest VAULT_EVENTS_MAX); members' rows the newest
 *  ROWS_PER_ADDRESS per address, and past MEMBER_ROWS_MAX the allowance per address shrinks until they fit (the longest
 *  histories lose their oldest rows first), never below VAULT_ROWS_FLOOR (the least active addresses go whole below
 *  it, a one-row flood first: server/vault-index.mjs); no MemberSynced that booked nothing. Rewritten in one rename
 *  when anything is dropped. */
function boundVaultIndex(V) {
  const rows = V.rows, keep = rows.map(() => true);
  const userOf = (r) => (MEMBER_EVENTS.has(r.ev) && typeof r.a?.user === "string" && !emptySync(r) ? r.a.user : null);
  let own = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (emptySync(r)) { keep[i] = false; continue; }
    if (userOf(r)) continue;
    if (++own > VAULT_EVENTS_MAX) keep[i] = false;
  }
  for (const i of memberRowsToDrop(rows, userOf, { perAddress: ROWS_PER_ADDRESS, total: MEMBER_ROWS_MAX, floor: ROWS_FLOOR })) keep[i] = false;
  if (keep.every(Boolean)) return false;
  V.rows = rows.filter((_, i) => keep[i]);
  V.seen.clear(); for (const r of V.rows) V.seen.add(rowKey(r));
  const tmp = `${V.file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, V.rows.map((r) => JSON.stringify(r) + "\n").join(""));
  fs.renameSync(tmp, V.file);
  return true;
}
for (const V of VSTORES) boundVaultIndex(V);
async function syncVault(V) {
  const head = Number(await withLogs((src) => src.client.getBlockNumber()));
  const saved = fs.existsSync(V.cursorFile) ? Number(fs.readFileSync(V.cursorFile, "utf8").trim()) : NaN;
  const start = VAULTS_DEPLOY_BLOCK || head;
  const cursor = Number.isFinite(saved) && saved > 0 ? saved : start;
  for (let from = Math.max(start, cursor - CONFIRM); from <= head; ) {
    let to = from;
    const logs = await withLogs(async (src) => { to = await windowEnd(src, from, head); return src.client.getContractEvents({ address: V.vault, abi: V.abi, fromBlock: BigInt(from), toBlock: BigInt(to) }); });
    const fresh = logs.filter((l) => !V.seen.has(`${l.transactionHash}:${l.logIndex}`));
    if (fresh.length) {
      const blocks = [...new Set(fresh.map((l) => l.blockNumber))];
      const ts = new Map(await Promise.all(blocks.map(async (b) => [b, Number((await publicClient.getBlock({ blockNumber: b })).timestamp)])));
      const rows = fresh.map((l) => ({ ev: l.eventName, block: Number(l.blockNumber), ts: ts.get(l.blockNumber), tx: l.transactionHash, li: l.logIndex, a: Object.fromEntries(Object.entries(l.args ?? {}).map(([k, v]) => [k, plain(v)])) })).filter((r) => !emptySync(r));
      if (rows.length) {
        fs.appendFileSync(V.file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        for (const r of rows) { V.seen.add(rowKey(r)); V.rows.push(r); }
        boundVaultIndex(V);
      }
    }
    fs.writeFileSync(V.cursorFile, String(to + 1));
    from = to + 1;
  }
}

let syncing = false;
async function syncEvents() {
  if (syncing) return;
  syncing = true;
  try {
    for (const S of SITES) {   // one pool after the other: the free log nodes count calls per second
      try { await syncPool(S); S.lastSyncAt = Date.now(); S.syncError = ""; }
      catch (e) { S.syncError = String(e?.shortMessage ?? e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160); log(`event sync ${S.pool.symbol} failed:`, S.syncError); }
    }
    for (const V of VSTORES) {
      try { await syncVault(V); V.lastSyncAt = Date.now(); V.syncError = ""; }
      catch (e) { V.syncError = String(e?.shortMessage ?? e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160); log(`event sync ${V.kind} vault ${V.symbol ?? ""} failed:`, V.syncError); }
    }
  } finally { syncing = false; }
}
syncEvents(); setInterval(syncEvents, Number(process.env.SYNC_SECS ?? 30) * 1000);
/** The oldest of the pools' (and vaults') last index reads (the index is as fresh as its stalest part), in seconds. */
const indexedAt = () => { const all = [...SITES, ...VSTORES]; return all.every((S) => S.lastSyncAt) ? Math.floor(Math.min(...all.map((S) => S.lastSyncAt)) / 1000) : null; };

// ---------- days ----------
const evidenceFile = (S, day) => path.join(S.dir, `evidence-${day}.json`);
function evidenceSummary(S, day) {
  const f = evidenceFile(S, day); if (!fs.existsSync(f)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(f, "utf8")), last = d.sessions?.[d.sessions.length - 1] ?? {};
    return { sessions: (d.sessions ?? []).map((s) => ({ date: s.date, close: s.close, prevClose: s.prevClose, prevDate: s.prevDate, dividend: s.dividend, movePpm: s.movePpm ?? null, nasdaq: s.crossCheck?.agreed ?? null, nasdaqClose: s.crossCheck?.close ?? null, nasdaqNote: s.crossCheck?.note ?? null,
      // how the close was made official (from 2026-12-03: Yahoo and Alpaca's SIP close on one cent), as on Solana
      official: s.official?.rule ?? null, alpacaClose: s.official?.alpaca?.agreed === true ? s.official.alpaca.close ?? null : null })),
      close: last.close ?? null, chainlink: d.chainlink?.diffBps != null ? { diffBps: d.chainlink.diffBps, price: Number(d.chainlink.price) / 1e8, updatedAt: d.chainlink.updatedAt, feed: d.chainlink.feed } : null,
      sources: (d.evidence ?? []).map((e) => String(e.source ?? "").split("?")[0]).filter((u) => /^https:\/\//.test(u)) };
  } catch { return null; }
}
const DAYS_SHOWN = 120;   // the newest days; older ones stay on-chain and in the evidence files
// One reading at a time per pool: concurrent requests on a cold cache share it instead of each reading every epoch.
async function days(S) {
  // a retired pool (exits only) changes once a day at most: 10 minutes; the others 20 s
  if (S.daysCache && Date.now() - S.daysAt < (S.pool.retired ? 600_000 : 20_000)) return S.daysCache;
  if (!S.daysInFlight) S.daysInFlight = readDays(S).finally(() => { S.daysInFlight = null; });
  return S.daysInFlight;
}
async function readDays(S) {
  const { pool, events } = S;
  const st = await readState(pool), now = Date.now() / 1000;
  const first = Math.max(1, st.lastScheduled - DAYS_SHOWN + 1);
  // a settled or skipped day never changes: read once, kept for the life of the process (2026-12-09: re-reading every
  // day of nine pools on each page load took /me to 21 s and drew the public node's rate limit)
  S.finalEpochs ??= new Map();
  const eps = await Promise.all([...Array(Math.max(0, st.lastScheduled - first + 1)).keys()].map(async (i) => {
    const day = first + i, kept = S.finalEpochs.get(day);
    if (kept) return kept;
    const e = await readEpoch(pool, day);
    if (e.state === State.Settled || e.state === State.Skipped) S.finalEpochs.set(day, e);
    return e;
  }));
  const byDay = (name) => { const m = new Map(); for (const r of events) if (r.ev === name) m.set(Number(r.a.day), r); return m; };
  const proposed = byDay("Proposed"), settled = byDay("Settled"), skipped = byDay("Skipped");
  const rejected = new Map(); for (const r of events) if (r.ev === "Rejected") rejected.set(Number(r.a.day), (rejected.get(Number(r.a.day)) ?? 0) + 1);
  let nextShown = false;
  const out = [];
  for (const e of eps) {
    if (e.cutoff > now) { if (nextShown) continue; nextShown = true; }
    const s = settled.get(e.day), p = proposed.get(e.day), k = skipped.get(e.day);
    out.push({ day: e.day, date: CAL.dateOf(e.cutoff), cutoff: e.cutoff, state: e.state, value: e.value.toString(), proposedAt: e.proposedAt, evidenceHash: e.evidence,
      disputeEnds: e.proposedAt ? e.proposedAt + st.disputeWindowSecs : null, rejected: rejected.get(e.day) ?? 0, rolledTo: e.rolledTo || null,
      proposeTx: p?.tx ?? null, settleTx: s?.tx ?? k?.tx ?? null, settledAt: s?.ts ?? k?.ts ?? null,
      prevValue: s?.a.prevValue ?? null, longExp: s?.a.longExp ?? null, shortExp: s?.a.shortExp ?? null, moved: s?.a.moved ?? null, funding: s?.a.funding ?? null,
      evidence: evidenceSummary(S, e.day) });
  }
  S.daysCache = { at: Math.floor(now), symbol: pool.symbol, tokenSymbol: pool.tokenSymbol, pool: pool.address, retired: pool.retired, explorer: chainCfg.explorer, feed: pool.feed, disputeWindowSecs: st.disputeWindowSecs,
    replay: pool.replay ? REPLAY_LIST.find((r) => r.pool === pool.address) ?? null : null,
    indexedAt: S.lastSyncAt ? Math.floor(S.lastSyncAt / 1000) : null, days: out.reverse() };
  S.daysAt = Date.now();
  return S.daysCache;
}

// ---------- the vault keeper's files and the vaults' indexes ----------
const PLAN_MAX_AGE = 15 * 60;
/** The keeper's plan as written, or null when there is none or it is older than 15 min (its `at`, the chain time of the
 *  run that wrote it; the file's mtime if it has none). */
function vaultPlan() {
  if (!STABLE_DIR) return null;
  const f = path.join(STABLE_DIR, "vault-plan.json");
  let raw; try { raw = fs.readFileSync(f); } catch { return null; }
  let at; try { at = Number(JSON.parse(raw).at); } catch { return null; }
  if (!Number.isFinite(at) || at <= 0) at = Math.floor(fs.statSync(f).mtimeMs / 1000);
  return Date.now() / 1000 - at > PLAN_MAX_AGE ? null : raw;
}
const KEEPER_STALE_SECS = Number(process.env.VAULT_KEEPER_STALE_SECS ?? 600);
/** /api/health's view of the keeper, one entry per live pool (the Solana site's shape): its last run (stale past
 *  VAULT_KEEPER_STALE_SECS, or with no status at all), failing (for 30 min), its and the desk's ETH, and that pool's gaps:
 *  the current one and the last that ended (done / missed / none). */
const KINDS = new Set(["settings", "keys", "code", "timeout", "config", "insolvent", "transaction", "rpc", "gap-action", "error"]);
function keeperHealth() {
  let s = null; try { s = JSON.parse(fs.readFileSync(path.join(STABLE_DIR, "vault-status.json"), "utf8")); } catch {}
  const now = Math.floor(Date.now() / 1000), at = Number(s?.at) || null;
  const gap = publicGap;   // never the keeper's notes (its error text: fix review S2)
  const eth = (x) => (typeof x?.eth === "number" ? x.eth : null);
  // error KINDS only (a few fixed words: whitebox-app S6): never a message, which could name the keeper host's paths
  const kind = typeof s?.error === "string" ? (KINDS.has(s.error) ? s.error : "error") : null;
  const insolvent = Array.isArray(s?.insolvent) ? s.insolvent.filter((x) => typeof x === "string" && /^(stable|stock [A-Z]{1,6})$/.test(x)) : [];
  const sessionsBlocked = s?.sessions?.blocked === true, stuckTx = Array.isArray(s?.stuckTx) ? s.stuckTx.length : 0;
  // closes the vaults' guard holds (evm/VAULT-SPEC.md §3b), the stable vault's waiting sessions, a removed pool's recovery
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  const held = (Array.isArray(s?.held) ? s.held : []).filter((h) => h && /^(stable|stock)$/.test(h.vault) && /^[A-Za-z0-9 .x-]{1,20}$/.test(String(h.symbol ?? ""))).slice(0, 20)
    .map((h) => ({ vault: h.vault, symbol: String(h.symbol), day: num(h.day), reason: ["too soon", "moved", "rejected", "window"].includes(h.reason) ? h.reason : "held", until: num(h.until) }));
  const w = s?.sessions && typeof s.sessions === "object" ? s.sessions : null;
  const waiting = w ? { open: num(w.open), pool: /^0x[0-9a-fA-F]{40}$/.test(w.pool ?? "") ? w.pool : null, symbol: typeof w.symbol === "string" ? w.symbol.slice(0, 20) : null, why: num(w.why), oldestKey: num(w.oldestKey), lateSecs: num(w.lateSecs) } : null;
  const recoveryPending = s?.recovery?.pending === true;
  return LIVE.filter((S) => S.pool.stockVault).map((S) => {
    const p = s?.pools?.[S.pool.address.toLowerCase()], last = gap(p?.lastGap);
    const missed = last?.result === "missed" && Number(last.cutoff) > now - 86_400;
    const h = { symbol: S.pool.symbol, pool: S.pool.address, at, ageSecs: at ? now - at : null, stale: !at || now - at > KEEPER_STALE_SECS, ok: s?.ok === true,
      failingSince: Number(s?.failingSince) || null, failing: !!s?.failingSince && now - Number(s.failingSince) >= 1800, error: kind,
      keeperEth: eth(s?.keeper), keeperEthLow: !!s?.keeper?.low, keeperEthUnknown: !s?.keeper || s.keeper.unknown === true || eth(s?.keeper) == null,
      deskEth: eth(s?.desk), deskEthLow: !!s?.desk?.low, deskEthUnknown: !s?.desk || s.desk.unknown === true || eth(s?.desk) == null,
      missed, insolvent, sessionsBlocked, stuckTx, heldCloses: held, waiting, recoveryPending, gap: gap(p?.gap), lastGap: last };
    // what makes the site's `ok` false (audit 2026-12-03 R11): stale, failing, a gap missed in the last day, the keeper's or
    // the desk's ETH low or unknown, an insolvent vault, the stable vault's sessions blocked by a late pool, a stuck transaction
    h.bad = h.stale || h.failing || missed || h.keeperEthLow || h.deskEthLow || h.keeperEthUnknown || h.deskEthUnknown || insolvent.length > 0 || sessionsBlocked || stuckTx > 0 || held.length > 0;
    return h;
  });
}
/** The keeper's per-close record: the stable vault's sessions (?v=stable) or one stock vault's closes (?s=SYM), newest first. */
function vaultHistory(which) {
  let h = null; try { h = JSON.parse(fs.readFileSync(path.join(STABLE_DIR, "vault-history.json"), "utf8")); } catch {}
  const newest = (xs) => (Array.isArray(xs) ? xs.slice(-120).reverse() : []);
  if (which === "stable") return { vault: STABLE_VAULT, kind: "stable", closes: newest(h?.closes) };
  const S = BY_SYMBOL.get(which);
  return { vault: S.pool.stockVault, kind: "stock", symbol: which, pool: S.pool.address, closes: newest(h?.stock?.[which]?.closes) };
}
/** The vault a request names: ?v=stable, or a live pool's symbol (?v=SYM or ?s=SYM) for its stock vault; null if none. */
const vstoreFor = (url) => {
  const v = String(url.searchParams.get("v") ?? url.searchParams.get("s") ?? "").trim();
  if (/^stable$/i.test(v)) return VSTORES.find((x) => x.kind === "stable") ?? null;
  return VSTORES.find((x) => x.kind === "stock" && x.symbol === v.toUpperCase()) ?? null;
};
function vaultEvents(V) {
  return { vault: V.vault, kind: V.kind, symbol: V.symbol, pool: V.pool, indexedAt: V.lastSyncAt ? Math.floor(V.lastSyncAt / 1000) : null,
    rows: V.rows.slice(-300).reverse().map((r) => ({ ev: r.ev, ts: r.ts, tx: r.tx, a: r.a })) };
}
/** One wallet's vault rows in every vault (deposits, withdrawal requests, bookings, claims), newest first, a page at a
 *  time (`limit` ≤ 200, default 100, from `offset`); `next` = the offset of the next page, null on the last. */
function vaultActivity(addr, url) {
  const a = addr.toLowerCase(), rows = [];
  for (const V of VSTORES) for (const r of V.rows) {
    if (!MEMBER_EVENTS.has(r.ev) || r.a.user !== a) continue;
    rows.push({ kind: V.kind, sym: V.symbol, vault: V.vault, ev: r.ev, ts: r.ts, tx: r.tx, key: r.a.key != null ? Number(r.a.key) : null,
      usdc: r.a.usdc ?? r.a.owed ?? null, stock: r.a.stock ?? null, shares: r.a.shares ?? null });
  }
  const int = (k, d, lo, hi) => { const n = Number(url.searchParams.get(k) ?? d); return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const limit = int("limit", 100, 1, 200), offset = int("offset", 0, 0, 1e6);
  rows.sort((x, y) => (y.ts ?? 0) - (x.ts ?? 0));
  return { address: a, indexedAt: indexedAt(), total: rows.length, next: offset + limit < rows.length ? offset + limit : null, rows: rows.slice(offset, offset + limit) };
}

// ---------- activity ----------
const USER_EVENTS = new Set(["DepositRequested", "DepositCancelled", "RedeemRequested", "EntryBooked", "Claimed"]);
/** One wallet's rows in every pool, retired ones included (each row names its pool: `sym`, `pool` = its address), and
 *  per pool (keyed by address) what it put in and took out — an entry taken back before its close counts as taken out:
 *  what came back (`refund`), the kept fee being the difference. Amounts are in each pool's own stock token, so they
 *  are never added across pools here. */
function activity(addr) {
  const a = addr.toLowerCase(), pools = {}, rows = [];
  for (const S of SITES) {
    const pool = S.pool.address.toLowerCase();
    const mine = S.events.filter((r) => USER_EVENTS.has(r.ev) && r.a.user === a).map((r) => ({ sym: S.pool.symbol, pool, ev: r.ev, ts: r.ts, tx: r.tx, day: Number(r.a.day), tier: Number(r.a.tier),
      amount: r.a.amount ?? null, shares: r.a.shares ?? null, tokens: r.ev === "DepositCancelled" ? r.a.refund ?? null : r.a.tokens ?? null }));
    const sum = (ev, f) => mine.filter((r) => r.ev === ev).reduce((s, r) => s + BigInt(r[f] ?? 0), 0n);
    pools[pool] = { symbol: S.pool.symbol, retired: S.pool.retired, ...(S.pool.replay ? { replay: true, name: S.pool.name } : {}), deposited: sum("DepositRequested", "amount").toString(), withdrawn: (sum("Claimed", "tokens") + sum("DepositCancelled", "tokens")).toString() };
    rows.push(...mine);
  }
  return { address: a, indexedAt: indexedAt(), pools, rows: rows.sort((x, y) => y.ts - x.ts || y.day - x.day) };
}

// ---------- gas faucet ----------
const GAS_WEI = BigInt(Math.round(Number(process.env.GAS_FAUCET_ETH ?? 0.0003) * 1e18)), GAS_LOW_WEI = GAS_WEI * 20n, GAS_DAILY = Number(process.env.GAS_FAUCET_DAILY ?? 300);
const faucet = chainCfg.test && process.env.EVM_FAUCET_KEY_FILE && fs.existsSync(process.env.EVM_FAUCET_KEY_FILE) ? walletFor(process.env.EVM_FAUCET_KEY_FILE) : null;
let gasDay = "", gasToday = 0; const gasAddr = new Set(), gasIp = new Map();
let sending = Promise.resolve();   // one transfer at a time: concurrent sends from one key would race for the nonce
async function gas(req, res) {
  if (!faucet) return json(res, 403, { error: `no faucet on ${chainCfg.name}` });
  if (isBlocked(req)) return json(res, 403, { error: "not available in your country" });
  const day = new Date().toISOString().slice(0, 10); if (day !== gasDay) { gasDay = day; gasToday = 0; gasAddr.clear(); gasIp.clear(); }
  let address; try { address = String(JSON.parse(await readBody(req)).address); } catch { return json(res, 400, { error: "body must be {\"address\": \"0x…\"}" }); }
  if (!isAddr(address)) return json(res, 400, { error: "address must be 0x + 40 hex" });
  const k = address.toLowerCase(), ip = clientIp(req);
  if (gasAddr.has(k)) return json(res, 429, { error: "this address already received test ETH today" });
  if ((gasIp.get(ip) ?? 0) >= 5) return json(res, 429, { error: "too many faucet requests from this network today" });
  if (gasToday >= GAS_DAILY) return json(res, 429, { error: "the faucet is empty for today, try tomorrow" });
  gasAddr.add(k); gasIp.set(ip, (gasIp.get(ip) ?? 0) + 1); gasToday++;
  const undo = () => { gasAddr.delete(k); gasIp.set(ip, Math.max(0, (gasIp.get(ip) ?? 1) - 1)); gasToday--; };
  const run = sending.then(async () => {
    const have = await publicClient.getBalance({ address });
    if (have >= GAS_WEI) { gasToday--; return { ok: true, sent: null, note: "this wallet already has enough ETH for fees" }; }   // the address stays marked for the day: asking again is a 429, not another RPC call
    const tx = await faucet.client.sendTransaction({ account: faucet.account, to: address, value: GAS_WEI });
    const rc = await publicClient.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
    if (rc.status !== "success") throw new Error("transfer reverted");
    publicClient.getBalance({ address: faucet.account.address }).then((b) => { if (b < GAS_LOW_WEI) notify("⛽ Base gas 水龍頭快沒 ETH", `剩 ${(Number(b) / 1e18).toFixed(5)} ETH(${faucet.account.address}),每次送 ${Number(GAS_WEI) / 1e18}`, "base-gas-faucet-low", 360); }).catch(() => {});
    return { ok: true, sent: `${Number(GAS_WEI) / 1e18} ETH`, tx };
  });
  sending = run.catch(() => {});
  try { return json(res, 200, await run); }
  catch (e) { undo(); log("gas faucet failed", String(e?.shortMessage ?? e?.message ?? e).slice(0, 160)); return json(res, 503, { error: "faucet transaction failed, try again in a minute" }); }
}

// ---------- feedback ----------
// one file for the chain (until 2026-11-18 it lived in the first pool's directory: moved over once)
const FEEDBACK = path.join(DATA, "perp", CHAIN_KEY, "feedback.jsonl");
if (!fs.existsSync(FEEDBACK)) { const old = SITES.map((S) => path.join(S.dir, "feedback.jsonl")).find((f) => fs.existsSync(f)); if (old) fs.renameSync(old, FEEDBACK); }
let fbDay = "", fbToday = 0; const fbIp = new Map();
async function feedback(req, res) {
  const day = new Date().toISOString().slice(0, 10); if (day !== fbDay) { fbDay = day; fbToday = 0; fbIp.clear(); }
  const ip = clientIp(req); fbIp.set(ip, (fbIp.get(ip) ?? 0) + 1);
  if (fbIp.get(ip) > 5 || fbToday >= 200) return json(res, 429, { error: "too much feedback from this network today; email hello@sharepot.xyz instead" });
  let b; try { b = JSON.parse(await readBody(req, 16 * 1024)); } catch { return json(res, 400, { error: "bad body" }); }
  const clean = (v, n) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, n);
  const message = clean(b.message, 4000), contact = clean(b.contact, 200), page = clean(b.page, 300), wallet = isAddr(b.wallet) ? String(b.wallet) : null;
  if (message.length < 5) return json(res, 400, { error: "please write a few words first" });
  if (b.website) return json(res, 200, { ok: true });   // the hidden field only bots fill in
  fbToday++;
  const rec = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), chain: CHAIN_KEY, message, contact, page, wallet, country: country(req) || null, ua: clean(req.headers["user-agent"], 200) };
  fs.appendFileSync(FEEDBACK, JSON.stringify(rec) + "\n");
  const oneLine = (t) => t.replace(/\s*[\r\n]+\s*/g, " ⏎ ");   // a message cannot forge extra lines in the alert
  notify("💬 網站收到回饋(Base 永續池)", `${oneLine(message).slice(0, 600)}\n— ${oneLine(contact) || "沒留聯絡方式"}${wallet ? ` · ${wallet.slice(0, 8)}…` : ""} · ${oneLine(page) || "?"}`, "base-feedback", 10);
  return json(res, 200, { ok: true, id: rec.id });
}

// ---------- pages ----------
// Only this site's own pages: the same build also emits the four-range SharePot pages, which belong to the other sites.
const PAGES = { "/": "perp.html", "/history": "perp-history.html", "/me": "perp-me.html", "/faucet": "perp-faucet.html", "/docs": "perp-docs.html" };
// the vaults' page, under whichever name the build gives it
const VAULT_PAGES = ["bvault.html", "perp-vault.html"];
const HTML_OK = new Set([...Object.values(PAGES), ...VAULT_PAGES]);
const vaultPage = () => VAULT_PAGES.find((f) => fs.existsSync(path.join(STATIC, f))) ?? VAULT_PAGES[0];
function serveStatic(req, res, p) {
  let rel; try { rel = decodeURIComponent(p); } catch { res.writeHead(400, { "content-type": "text/plain" }); return res.end("bad request"); }
  if (PAGES[rel]) rel = "/" + PAGES[rel];
  else if (rel === "/vault") rel = "/" + vaultPage();
  const file = path.resolve(STATIC, "." + rel), ext = path.extname(file).toLowerCase();
  if (!rel || rel.includes("\0") || !file.startsWith(STATIC + path.sep) || (ext === ".html" && !HTML_OK.has(path.basename(file))) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    // never kept by Cloudflare (it would keep a .js 404 for minutes): a file missing for a moment stays missing that long
    // a page address gets a page with a way back; a missing file (an old asset) a bare 404
    if (!ext || ext === ".html") { res.writeHead(404, { "content-type": TYPES[".html"], "cache-control": "no-store", ...NOT_FOUND_SEC }); return res.end(NOT_FOUND_HTML); }
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store", ...SEC }); return res.end("not found");
  }
  if (ext === ".html") {
    // identical for every visitor (the US check is /api/health's): Cloudflare may keep a copy for a minute (s-maxage),
    // browsers revalidate every time (max-age=0). A deploy is visible everywhere within that minute.
    const html = fs.readFileSync(file);
    res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "public, max-age=0, s-maxage=60", ...SEC, "content-security-policy": pageCsp(html.toString("utf8")) });
    return res.end(html);
  }
  res.writeHead(200, { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache", ...SEC });
  fs.createReadStream(file).pipe(res);
}

// `pools`: the live (version 2) pools; `retiredPools`: the older ones, exit and withdrawal only (VAULT-INTERFACE.md)
const POOL_LIST = POOLS.filter((p) => !p.retired).map((p) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, pool: p.address, token: p.token, ...(p.stockVault ? { stockVault: p.stockVault } : {}) }));
const RETIRED_LIST = POOLS.filter((p) => p.retired).map((p) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, pool: p.address, token: p.token, retired: true }));
// the demo replay pools: what each replays (the recorded file's sessions) and how long its days are
const replayInfo = (p) => { let fx = null; try { fx = loadFixture(p.replay.fixture); } catch (e) { log(`replay pool ${p.symbol}: ${e.message}`); }
  return { symbol: p.symbol, name: p.name, tokenSymbol: p.tokenSymbol, pool: p.address, token: p.token, stock: fx?.doc.symbol ?? null, daySecs: p.replay.daySecs, idleSecs: p.replay.idleSecs, file: p.replay.fixture,
    fileSha256: fx?.sha256 ?? null, sessions: fx?.n ?? null, from: fx?.sessions[1]?.date ?? null, to: fx?.sessions[fx.n]?.date ?? null, verified: false }; };
const REPLAY_LIST = REPLAY_POOLS.map(replayInfo);
const VAULTS = VAULTS_ON ? { stable: STABLE_VAULT, stock: vaultList().filter((v) => v.kind === "stock").map((v) => ({ symbol: v.symbol, vault: v.vault, pool: v.pool })) } : null;
const server = http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, "http://x"); } catch { res.writeHead(400, { "content-type": "text/plain" }); return res.end("bad request"); }
  const p = url.pathname;
  try {
    // `country` is what Cloudflare says about the caller (null = no CF-IPCountry header arrived: the US block would be off)
    if (p === "/api/health") {
      const keeper = VAULTS ? keeperHealth() : [];
      return json(res, 200, { ok: !keeper.some((k) => k.bad), chain: CHAIN_KEY, chainId: chainCfg.chainId, perp: LIVE[0].pool.address, pools: POOL_LIST, retiredPools: RETIRED_LIST, faucet: !!faucet, demoWallets: DEMO, testWallets: TEST_WALLETS, treasury: TREASURY, country: country(req) || null, blocked: isBlocked(req), indexedAt: indexedAt(), indexBehind: [...SITES, ...VSTORES].some((S) => !!S.syncError),
        vaults: VAULTS, usdc: USDC, userLeadSecs: USER_LEAD, vaultKeeper: keeper, replayPools: REPLAY_LIST });
    }
    if (p === "/api/vault-plan") {
      chargeRead(req);
      const raw = vaultPlan();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=30", ...SEC });
      return res.end(raw ?? "null");
    }
    if (p === "/api/vault-history") {
      if (!VAULTS) return json(res, 404, { error: "no vaults on this chain" });
      const v = String(url.searchParams.get("v") ?? "").toLowerCase(), s = String(url.searchParams.get("s") ?? "").toUpperCase();
      const which = v === "stable" ? "stable" : BY_SYMBOL.get(s)?.pool.stockVault ? s : null;
      if (!which) return json(res, 404, { error: `no such vault (v=stable, or s=${LIVE.filter((x) => x.pool.stockVault).map((x) => x.pool.symbol).join("|")})` });
      chargeRead(req); return json(res, 200, vaultHistory(which), { "cache-control": "max-age=60" });
    }
    if (p === "/api/vault-events") {
      const V = vstoreFor(url); if (!V) return json(res, 404, { error: `no such vault (v=stable, or v=${VSTORES.filter((x) => x.kind === "stock").map((x) => x.symbol).join("|")})` });
      chargeRead(req); return json(res, 200, vaultEvents(V), { "cache-control": "max-age=15" });
    }
    const va = p.match(/^\/api\/vault-activity\/(0x[0-9a-fA-F]{40})$/);
    if (va) { chargeRead(req); return json(res, 200, vaultActivity(va[1], url)); }
    if (p === "/api/gas") return req.method === "POST" ? await gas(req, res) : json(res, 405, { error: "POST only" });
    if (p === "/api/feedback") return req.method === "POST" ? await feedback(req, res) : json(res, 405, { error: "POST only" });
    if (p === "/api/days") {
      const S = siteFor(url); if (!S) return json(res, 404, { error: `no such pool (${LIVE.map((x) => x.pool.symbol).join(", ")}, or ?pool=<address>)` });
      chargeRead(req); return json(res, 200, await days(S), { "cache-control": "public, max-age=15, s-maxage=15" });
    }
    const ev = evidenceTarget(p, { bySymbol: BY_SYMBOL, byAddress: BY_ADDRESS, first: LIVE[0], isAddress: isAddr });
    if (ev) {
      const S = ev.site;
      if (!S) return json(res, 404, { error: "no such pool (a live pool's symbol, or any pool's address)" });
      chargeRead(req);
      const f = evidenceFile(S, ev.day);
      if (!fs.existsSync(f)) return json(res, 404, { error: "no evidence for that day yet" });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600", ...SEC });
      return res.end(fs.readFileSync(f));   // the exact bytes that were hashed: re-encoding them would break the check
    }
    // a demo replay pool's recorded sessions, byte for byte (its sha256 is in every day's evidence: replay.fileSha256)
    if (p === "/api/replay-file") {
      const S = siteFor(url);
      if (!S?.pool.replay) return json(res, 404, { error: `no replay pool by that name (${REPLAY_POOLS.map((x) => x.symbol).join(", ") || "none"})` });
      chargeRead(req);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600", ...SEC });
      return res.end(fs.readFileSync(path.resolve(new URL("../..", import.meta.url).pathname, S.pool.replay.fixture)));
    }
    const ac = p.match(/^\/api\/activity\/(0x[0-9a-fA-F]{40})$/);
    if (ac) { chargeRead(req); return json(res, 200, activity(ac[1])); }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { "content-type": "text/plain" }); return res.end("GET only"); }
    return serveStatic(req, res, p);
  } catch (e) {
    if (e?.status === 429 || e?.status === 413) return json(res, e.status, { error: e.message });
    log(p, String(e?.message ?? e).slice(0, 200));
    if (!res.headersSent) json(res, 500, { error: "internal error" });
  }
});
server.headersTimeout = 15_000; server.requestTimeout = 60_000; server.keepAliveTimeout = 10_000;
server.listen(PORT, "127.0.0.1", () => log(`perp site (${CHAIN_KEY}) on 127.0.0.1:${PORT}, static ${STATIC}, pools ${SITES.map((S) => `${S.pool.label} ${S.dir}`).join(" · ")}, vaults ${VAULTS ? VSTORES.length : "off"}, faucet ${faucet ? faucet.account.address : "off"}`));
