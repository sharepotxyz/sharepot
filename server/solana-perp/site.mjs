// The SharePot Perp site on Solana (solana.sharepot.xyz): its pages from web/dist-solana-perp and a small API, in one
// process on 127.0.0.1 (Caddy fronts it, only for Cloudflare's edge). The same API as the Base site
// (server/evm/perp-site.mjs) so the same pages work on both:
//   /, /history, /me, /faucet, /docs   the pages (sperp.html, sperp-history.html, sperp-me.html, sperp-faucet.html, sperp-docs.html)
//   /api/health               network, program, the pools, faucet on/off, our wallets (bots, treasury), index freshness;
//                             with vaults on, the keeper's last run and gaps (vault-status.json) — `ok` is false when
//                             the keeper is stale (no run for VAULT_KEEPER_STALE_SECS) or has failed for 30 min
//   /api/days?s=SYM|pool=…    every scheduled day of a pool: its close, the value proposed and settled, what moved, the
//                             funding, the transactions, a summary of the price evidence (the previous close, the
//                             close, the dividend, the move, the confirming sources: evidenceSummary)
//   /api/evidence/<pool>/:day the evidence file byte for byte: its sha256 is the hash recorded on-chain; by the pool's
//                             address (the history page asks this way) or its symbol (server/evidence-route.mjs)
//   /api/activity/:address    one wallet's entries, cancels, exits, bookings and withdrawals in every pool
//   /api/vault-plan?s=SYM|pool=…  the vault keeper's plan for the current day (server/solana-vault/keeper.mjs writes
//                             DATA_DIR/perp/<chain>/<pool>/vault-plan.json), as written; null when missing or older than
//                             15 min (the keeper has stopped). Contract: server/solana-vault/INTERFACE.md
//   /api/vault-history?s=SYM|pool=…  per close, what it earned each vault: price move, funding and fees (the keeper's
//                             vault-history.json, newest first)
//   /api/vault-events?s=SYM&kind=0|1  a vault's own events (closes, trades, its perp requests, …), newest first
//   /api/vault-activity/:address?limit=&offset=  one wallet's vault deposits, withdrawals, bookings and claims in every
//                             pool, newest first, a page at a time (≤ 200)
//   /api/faucet (POST)        {address}: devnet SOL for fees and test stock tokens; {address, token: "usdc"}: SOL and
//                             test USDC (minted: the faucet key is the mock USDC's mint authority). Test networks only.
//   /api/feedback (POST)      free-text feedback
//   /api/replay-file?s=SYM|pool=…  a demo replay pool's recorded sessions (replay.mjs), byte for byte; /api/health
//                             `replayPools` lists those pools (they are indexed and served like the others, never in
//                             `pools`, the faucet or the vaults)
//   /actions.json, /api/actions/enter[/<tier>] (GET, POST)   the Solana Action ("blink") that enters a tier from a post:
//                             actions.mjs. CORS for any origin on these routes only; the POST returns an unsigned
//                             transaction for the caller's own wallet (no key here). /enter/<tier> (the link a post
//                             carries) sends a browser without a blink client to the pool page.
// Every page is served with a Content-Security-Policy (black-box 12-03 #07: the browser test wallet's key sits in
// localStorage, so an injected script must not run): scripts only from this site (plus the sha256 of any inline
// script the page itself has: none today), no plugins, no <base>, requests only to this site and the Solana RPC the
// pages are built for (the entry's public `rpc`, SITE_CONNECT_SRC adds origins), no framing. API answers and assets get
// "default-src 'none'". The 404 page allows only its own inline style, by its hash.
// The event index (DATA_DIR/perp/solana-<net>/<pool>/events.jsonl) is kept by this process: every 30 s it reads the
// pool's new transactions (getSignaturesForAddress on the pool account, which every instruction touches) and parses
// the program's events from their logs — also those the perp emits inside the vault program's CPIs (the vaults' own
// entries and exits). With vaults on, each vault account is indexed the same way into vault-events.jsonl (the vault
// program's events: members' requests and claims, closes, trades, its perp actions), bounded (audit 2026-12-02 清單外
// C, reliability I12, fix review FR-6): a MemberSynced that booked nothing is not kept; the vaults' own events keep
// their newest VAULT_EVENTS_MAX per vault in a bucket of their own; members' rows keep their newest
// VAULT_ROWS_PER_ADDRESS per address, and past VAULT_MEMBER_ROWS_MAX for the pool the longest histories shrink first,
// never below VAULT_ROWS_FLOOR rows an address (the least active addresses go whole below it, a one-row flood first:
// server/vault-index.mjs)
// (the file is rewritten in one rename when anything is dropped); one round reads at most VAULT_SYNC_MAX_TX of a
// vault's new transactions (the rest next round). The keeper's files
// (vault-plan.json, vault-history.json, vault-status.json) are copied into DATA_DIR by the keeper from its own host
// (server/solana-vault/push.mjs). No US block: this site has no such rule (the Base contest had one); the countries in
// SITE_BLOCKED_COUNTRIES (empty by default) would be blocked on the pages (/api/health `blocked`) and in the action alike.
//   env: PORT (5045), SOLANA_PERP_NET (devnet), CLUSTER_RPC, STATIC_DIR, DATA_DIR, FAUCET_KEYPAIR, FAUCET_RPC,
//        FAUCET_SOL (0.05), FAUCET_TOKENS (5), FAUCET_USDC (5000), FAUCET_DAILY (300, per token),
//        VAULT_EVENTS_MAX (5000 per vault), VAULT_ROWS_PER_ADDRESS (200), VAULT_MEMBER_ROWS_MAX (50000), VAULT_SYNC_MAX_TX (500 a round),
//        VAULT_KEEPER_STALE_SECS (600), SITE_CONNECT_SRC (more origins the pages may call, space separated),
//        SITE_ORIGIN (https://solana.sharepot.xyz: the action's links and icon), SITE_BLOCKED_COUNTRIES (none),
//        ACTION_POSTS_PER_ACCOUNT (10 a minute), ACTION_POSTS_PER_MINUTE (300, the whole site)
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createMintToInstruction } from "@solana/spl-token";
import { CHAIN_KEY, NET, POOLS, REPLAY_POOLS, RPC, cfg, chainNow, conn, currentDay, dataDir, decodeEvents, eventRows, eventsOfLogs, programId, readDays, readPool, tokenProgramOf } from "./chain.mjs";
import { ACTION_TIERS, Refusal, actionHeaders, actionsJson, buildEntry, getAction, parseAmount, postResponse } from "./actions.mjs";
import { USDC_MINT, VAULT_PROGRAM_ID, vaultList, vprogram } from "../solana-vault/vchain.mjs";
import { sourcesFor } from "./sources.mjs";
import { loadFixture } from "./replay.mjs";
import { clientNet } from "./client-net.mjs";
import { cancelGross } from "./cancel-fee.mjs";
import { sendSigned } from "../tx.mjs";
import { memberRowsToDrop } from "../vault-index.mjs";
import { notify } from "../notify.mjs";
import { evidenceTarget } from "../evidence-route.mjs";

const PORT = Number(process.env.PORT ?? 5045);
const STATIC = path.resolve(process.env.STATIC_DIR ?? new URL("../../web/dist-solana-perp", import.meta.url).pathname);
const DATA = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
if (!POOLS.length) throw new Error(`solana-perps ${NET}: no pools`);
const src = sourcesFor();
const isB58 = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const DEMO = (cfg.demoWallets ?? []).filter(isB58);
/** Our own throwaway wallets (browser checks, audits, the demo video), labelled as ours like the demo bots. */
const TEST_WALLETS = (cfg.testWallets ?? []).filter(isB58);
let TREASURY = null, USER_LEAD = null, POOL_VAULTS = [];
// the treasury and the user lead can change (perp configure): re-read every minute
const readFirstPool = () => readPool(POOLS[0]).then((p) => { TREASURY = p.treasury; USER_LEAD = p.userLeadSecs; POOL_VAULTS = (p.vaults ?? []).filter((v) => v && v !== "11111111111111111111111111111111"); }).catch(() => {});
readFirstPool(); setInterval(readFirstPool, 60_000).unref();
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".mp4": "video/mp4" };
const country = (req) => String(req.headers["cf-ipcountry"] ?? "").toUpperCase().slice(0, 2);
// the site's one country rule, for the pages (/api/health `blocked`) and the action: none unless configured
const BLOCKED_COUNTRIES = new Set(String(process.env.SITE_BLOCKED_COUNTRIES ?? "").split(/[\s,]+/).filter(Boolean).map((c) => c.toUpperCase()));
const isBlocked = (req) => BLOCKED_COUNTRIES.has(country(req));
const clientIp = (req) => String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "?").trim();
const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SharePot Perp · Page not found</title><link rel="icon" href="/favicon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;color:#111827;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{text-align:center;padding:24px}h1{font-size:28px;margin:0 0 8px}a{color:#5b4bdb;font-weight:600}</style></head>
<body><main><h1>Page not found</h1><p>This address is not a page of SharePot Perp.</p><p><a href="/">Go to the pool</a> · <a href="/docs">How it works</a></p></main></body></html>`;
const SEC = { "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" };
const sha256 = (s) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;
const NOT_FOUND_SEC = { ...SEC, "content-security-policy": `default-src 'none'; style-src ${sha256(NOT_FOUND_HTML.match(/<style>([\s\S]*?)<\/style>/)[1])}; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` };
const originOf = (u) => { try { const x = new URL(String(u)); return /^(https?|wss?):$/.test(x.protocol) ? x.origin : null; } catch { return null; } };
/** Where the pages send requests: this site, the RPC they are built for (the public one in solana-perps.json; the
 *  web3.js client polls it over HTTP, no websocket), and SITE_CONNECT_SRC. */
// Cloudflare Web Analytics: Cloudflare's edge injects its beacon script into every page and the beacon reports to
// cloudflareinsights.com; the owner keeps it (visitor counts). Cloudflare already serves these pages, so this adds no
// party the pages did not trust already.
const CF_BEACON_SCRIPT = "https://static.cloudflareinsights.com", CF_BEACON_CONNECT = "https://cloudflareinsights.com";
const CONNECT_SRC = [...new Set(["'self'", originOf(cfg.rpc), CF_BEACON_CONNECT, ...String(process.env.SITE_CONNECT_SRC ?? "").split(/\s+/).filter(Boolean).map(originOf)].filter(Boolean))];
/** A page's policy; `html` is the page, whose inline scripts (none in a Vite build today) are allowed by their hashes.
 *  Styles: files from this site only (style-src-elem); style="…" attributes stay allowed (style-src-attr): the charts
 *  set their bars' widths that way, and with images and requests limited to this site a style cannot send anything out. */
function pageCsp(html) {
  const inline = [...new Set([...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((x) => x.trim()).map(sha256))];
  return ["default-src 'none'", `script-src 'self' ${CF_BEACON_SCRIPT}${inline.map((h) => " " + h).join("")}`, "style-src 'self' 'unsafe-inline'", "style-src-elem 'self'", "style-src-attr 'unsafe-inline'",
    "img-src 'self'", "media-src 'self'", "manifest-src 'self'", `connect-src ${CONNECT_SRC.join(" ")}`, "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join("; ");
}
const json = (res, code, body, extra = {}) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...SEC, ...extra }); res.end(JSON.stringify(body)); };
const readBody = (req, max = 2048) => new Promise((ok, err) => { let b = ""; req.on("data", (c) => { b += c; if (b.length > max) { err(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } }); req.on("end", () => ok(b)); req.on("error", err); });
const log = (...a) => console.log(new Date().toISOString(), ...a);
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
const rowKey = (r) => `${r.tx}:${r.li}`;
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
// the live pools, then the demo replay pools (chain.mjs REPLAY_POOLS: indexed and shown, each on its own; no vaults)
const SITES = [...POOLS, ...REPLAY_POOLS].map((pool) => {
  const dir = dataDir(pool, DATA), eventsFile = path.join(dir, "events.jsonl"), events = readJsonl(eventsFile);
  const vEventsFile = path.join(dir, "vault-events.jsonl"), vEvents = readJsonl(vEventsFile);
  const vaults = (pool.replay ? [] : vaultList(pool)).map((v) => ({ ...v, cursorFile: path.join(dir, `vault-${v.kind}-events.cursor`) }));
  return { pool, dir, eventsFile, cursorFile: path.join(dir, "events.cursor"), events, seenKeys: new Set(events.map(rowKey)), lastSyncAt: 0, syncError: "", daysCache: null, daysAt: 0, daysInFlight: null,
    vaults, vEventsFile, vEvents, vSeen: new Set(vEvents.map(rowKey)) };
});
const BY_SYMBOL = new Map(SITES.map((s) => [s.pool.symbol, s]));
const BY_ADDRESS = new Map(SITES.map((s) => [s.pool.address.toLowerCase(), s]));
// each pool's entry fee rate, for the "fee" a cancel kept (refreshed whenever the days view reads the pool)
for (const S of SITES) readPool(S.pool).then((p) => { S.feeBps = p.feeBps; }).catch(() => {});
const siteFor = (url) => {
  const a = (url.searchParams.get("pool") ?? "").toLowerCase();
  if (a) return BY_ADDRESS.get(a) ?? null;
  const s = (url.searchParams.get("s") ?? "").toUpperCase();
  return s ? BY_SYMBOL.get(s) ?? null : SITES[0];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Indexes the new transactions of `address` (oldest first, from the cursor in `cursorFile`): `parse(logs)` gives the
 *  rows of one transaction, `store(rows)` keeps those not seen yet. */
async function syncSource(address, cursorFile, parse, seen, store, maxTx = Infinity) {
  const P = new PublicKey(address);
  const until = fs.existsSync(cursorFile) ? fs.readFileSync(cursorFile, "utf8").trim() || undefined : undefined;
  // newest first, page by page back to the last one indexed. A cursor the RPC no longer knows (history pruned, or an
  // RPC with a shorter one) would stall the index for good: then it pages back to the newest transaction already in it
  const sigs = []; let before;
  let known = null;   // the transactions already indexed, once the cursor is lost
  for (let page = 0, lost = false; page < 50; page++) {
    let got;
    try { got = await conn.getSignaturesForAddress(P, { until: lost ? undefined : until, before, limit: 1000 }, "confirmed"); }
    catch (e) {
      if (!until || lost || !/not found/i.test(String(e?.message ?? e))) throw e;
      log(`index cursor of ${address.slice(0, 8)}… is gone from the RPC's history: paging back to the newest transaction already indexed`);
      lost = true; page--; known = new Set([...seen].map((k) => k.slice(0, k.lastIndexOf(":")))); continue;
    }
    if (lost) { const i = got.findIndex((x) => known.has(x.signature)); if (i >= 0) { sigs.push(...got.slice(0, i)); break; } }
    sigs.push(...got);
    if (got.length < 1000) break;
    before = got[got.length - 1].signature;
  }
  const fresh = sigs.filter((s) => !s.err).reverse().slice(0, maxTx);   // oldest first; the rest next round
  for (let i = 0; i < fresh.length; i += 20) {
    const chunk = fresh.slice(i, i + 20);
    const txs = await conn.getTransactions(chunk.map((s) => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    const rows = [];
    txs.forEach((t, k) => {
      if (!t || t.meta?.err) return;
      for (const e of parse(t.meta?.logMessages)) {
        const r = { ev: e.ev, slot: t.slot, ts: t.blockTime ?? null, tx: chunk[k].signature, li: e.li, ...(e.kind != null ? { kind: e.kind } : {}), a: e.a };
        if (!seen.has(rowKey(r))) rows.push(r);
      }
    });
    if (txs.some((x) => !x)) throw new Error("a transaction was not returned yet; retrying next round");   // never skip past one
    if (rows.length) store(rows);
    fs.writeFileSync(cursorFile, chunk[chunk.length - 1].signature);
    if (fresh.length > 20) await sleep(300);
  }
  // failed transactions are skipped, but the cursor still moves past them
  if (!fresh.length && sigs.length) fs.writeFileSync(cursorFile, sigs[0].signature);
}
const appendRows = (file, rows, seen, list) => { fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); for (const r of rows) { seen.add(rowKey(r)); list.push(r); } };
// a MemberSynced that booked nothing (no shares, no USDC owed): anyone may send those for a fee, for anyone's membership
const emptySync = (r) => r.ev === "MemberSynced" && String(r.a?.shares ?? "0") === "0" && String(r.a?.owed ?? "0") === "0";
const vaultEventsOf = (logs) => (vprogram ? eventRows(decodeEvents(VAULT_PROGRAM_ID.toBase58(), vprogram.coder.events, logs)).filter((r) => !emptySync(r)) : []);
const VAULT_EVENTS_MAX = Number(process.env.VAULT_EVENTS_MAX ?? 5000), ROWS_PER_ADDRESS = Number(process.env.VAULT_ROWS_PER_ADDRESS ?? 200), VAULT_SYNC_MAX_TX = Number(process.env.VAULT_SYNC_MAX_TX ?? 500);
const MEMBER_ROWS_MAX = Number(process.env.VAULT_MEMBER_ROWS_MAX ?? 50_000), ROWS_FLOOR = Number(process.env.VAULT_ROWS_FLOOR ?? 20);
const MEMBER_EVENTS = new Set(["Deposited", "WithdrawRequested", "Claimed", "MemberSynced"]);
/** Keeps a pool's vault index bounded without letting anyone push out other people's history (audit fix review FR-6):
 *  - the vault's own events (closes, trades, its perp actions, sweeps …) are a bucket of their own per vault: the
 *    newest VAULT_EVENTS_MAX each; members' requests never count against it;
 *  - members' rows: the newest ROWS_PER_ADDRESS per address; and when all members' rows of the pool are over
 *    VAULT_MEMBER_ROWS_MAX, the allowance per address shrinks until they fit, so the longest histories (a flood from
 *    many addresses) lose their oldest rows first and a member with a few rows keeps them;
 *  - no MemberSynced that booked nothing.
 *  When anything is dropped the file is rewritten (tmp + rename). */
function boundVaultIndex(S) {
  const rows = S.vEvents, keep = rows.map(() => true), perKind = new Map();
  const userOf = (r) => (MEMBER_EVENTS.has(r.ev) && typeof r.a?.user === "string" && !emptySync(r) ? r.a.user : null);
  for (let i = rows.length - 1; i >= 0; i--) {   // newest last
    const r = rows[i];
    if (emptySync(r)) { keep[i] = false; continue; }
    if (userOf(r)) continue;
    const n = (perKind.get(r.kind) ?? 0) + 1; perKind.set(r.kind, n); if (n > VAULT_EVENTS_MAX) keep[i] = false;
  }
  // members' rows: the newest ROWS_PER_ADDRESS each; past MEMBER_ROWS_MAX the longest histories shrink first, never
  // below VAULT_ROWS_FLOOR rows an address — below it the least active addresses go whole (audit 2026-12-03 whitebox-app #4:
  // more distinct addresses than MEMBER_ROWS_MAX used to cut every member to 0 rows)
  for (const i of memberRowsToDrop(rows, userOf, { perAddress: ROWS_PER_ADDRESS, total: MEMBER_ROWS_MAX, floor: ROWS_FLOOR })) keep[i] = false;
  if (keep.every(Boolean)) return false;
  S.vEvents = rows.filter((_, i) => keep[i]);
  S.vSeen.clear(); for (const r of S.vEvents) S.vSeen.add(rowKey(r));   // the same Set: a sync in progress holds it
  const tmp = `${S.vEventsFile}.tmp${process.pid}`;
  fs.writeFileSync(tmp, S.vEvents.map((r) => JSON.stringify(r) + "\n").join(""));
  fs.renameSync(tmp, S.vEventsFile);
  return true;
}
for (const S of SITES) boundVaultIndex(S);   // an index written before the bounds (or with other ones) is trimmed once
async function syncPool(S) {
  await syncSource(S.pool.address, S.cursorFile, (logs) => eventsOfLogs(logs).filter((e) => !e.a.pool || e.a.pool === S.pool.address), S.seenKeys,
    (rows) => { appendRows(S.eventsFile, rows, S.seenKeys, S.events); S.daysCache = null; });
  for (const v of S.vaults) {
    await syncSource(v.vault, v.cursorFile, (logs) => vaultEventsOf(logs).filter((e) => e.a.vault === v.vault).map((e) => ({ ...e, kind: v.kind })), S.vSeen,
      (rows) => { appendRows(S.vEventsFile, rows, S.vSeen, S.vEvents); boundVaultIndex(S); }, VAULT_SYNC_MAX_TX);
  }
}
let syncing = false;
async function syncEvents() {
  if (syncing) return;
  syncing = true;
  try {
    for (const S of SITES) {
      try { await syncPool(S); S.lastSyncAt = Date.now(); S.syncError = ""; }
      catch (e) { S.syncError = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160); log(`event sync ${S.pool.symbol} failed:`, S.syncError); }
    }
  } finally { syncing = false; }
}
syncEvents(); setInterval(syncEvents, Number(process.env.SYNC_SECS ?? 30) * 1000);
const indexedAt = () => (SITES.every((S) => S.lastSyncAt) ? Math.floor(Math.min(...SITES.map((S) => S.lastSyncAt)) / 1000) : null);

// ---------- days ----------
const evidenceFile = (S, day) => path.join(S.dir, `evidence-${day}.json`);
/** What /api/days shows of a day's evidence file. `rule`: "total-return" (from 2026-12-04: the last value × the move,
 *  dividends added back; the Base pools' rule) or "close-x-multiplier" (the days settled before: the close × the
 *  issuer's multiplier, kept as `multiplier`); "rescue" for a value the admin carried over. Per session: the previous
 *  close, the close, the dividend going ex and the move (ppm; null before 2026-12-04), how the close was confirmed
 *  (Alpaca's SIP close, Nasdaq's) — and per dividend, which sources confirmed it. */
function evidenceSummary(S, day) {
  const f = evidenceFile(S, day); if (!fs.existsSync(f)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(f, "utf8")), last = d.sessions?.[d.sessions.length - 1] ?? {};
    return { rule: d.kind === "rescue" ? "rescue" : d.rule ?? (d.multiplier != null ? "close-x-multiplier" : null),
      // over skipped days the dividend added back is every step's (the gap's), as the arithmetic used them (audit 12-04 L4)
      sessions: (d.sessions ?? []).map((s) => ({ date: s.date, close: s.close, prevClose: s.prevClose ?? null, prevDate: s.prevDate ?? null,
        dividend: Array.isArray(s.gapSteps) ? Math.round(s.gapSteps.reduce((a, x) => a + (Number(x?.dividend) || 0), 0) * 10_000) / 10_000 : s.dividend ?? 0, movePpm: s.movePpm ?? null,
        nasdaq: s.crossCheck?.agreed ?? null, nasdaqClose: s.crossCheck?.close ?? null, nasdaqNote: s.crossCheck?.note ?? null,
        official: s.official?.rule ?? null, alpacaClose: s.official?.alpaca?.close ?? null, gapSteps: Array.isArray(s.gapSteps) ? s.gapSteps.length : null })),
      close: last.close ?? d.close ?? null, multiplier: d.multiplier ?? null, from: d.from ?? null, lastValue: d.lastValue ?? null, chainlink: null,
      dividends: (d.dividends ?? []).map((x) => ({ date: x.date, amount: x.amount, source: x.source })),
      sources: (d.evidence ?? []).map((e) => String(e?.source ?? "").split("?")[0]).filter((u) => /^https:\/\//.test(u)) };
  } catch { return null; }
}
const DAYS_SHOWN = 120;
async function days(S) {
  if (S.daysCache && Date.now() - S.daysAt < 20_000) return S.daysCache;
  if (!S.daysInFlight) S.daysInFlight = readDaysView(S).finally(() => { S.daysInFlight = null; });
  return S.daysInFlight;
}
async function readDaysView(S) {
  const { pool, events } = S;
  const st = await readPool(pool), now = Date.now() / 1000;
  S.feeBps = st.feeBps;
  const first = Math.max(1, st.lastScheduled - DAYS_SHOWN + 1), ds = [];
  for (let d = first; d <= st.lastScheduled; d++) ds.push(d);
  const eps = (await readDays(pool, ds)).filter(Boolean);
  const byDay = (name) => { const m = new Map(); for (const r of events) if (r.ev === name) m.set(Number(r.a.day), r); return m; };
  const proposed = byDay("Proposed"), settled = byDay("Settled"), skipped = byDay("Skipped");
  const rejected = new Map(); for (const r of events) if (r.ev === "Rejected") rejected.set(Number(r.a.day), (rejected.get(Number(r.a.day)) ?? 0) + 1);
  let nextShown = false;
  const out = [];
  for (const e of eps) {
    if (e.cutoff > now) { if (nextShown) continue; nextShown = true; }
    const s = settled.get(e.day), p = proposed.get(e.day), k = skipped.get(e.day);
    out.push({ day: e.day, date: src.dateOf(e.cutoff), cutoff: e.cutoff, state: e.state, value: e.value.toString(), proposedAt: e.proposedAt, evidenceHash: e.evidence,
      disputeEnds: e.proposedAt ? e.proposedAt + st.disputeWindowSecs : null, rejected: rejected.get(e.day) ?? 0, rolledTo: e.rolledTo || null,
      proposeTx: p?.tx ?? null, settleTx: s?.tx ?? k?.tx ?? null, settledAt: s?.ts ?? k?.ts ?? null,
      prevValue: s?.a.prevValue ?? null, longExp: s?.a.longExp ?? null, shortExp: s?.a.shortExp ?? null, moved: s?.a.moved ?? null, funding: s?.a.funding ?? null,
      evidence: evidenceSummary(S, e.day) });
  }
  S.daysCache = { at: Math.floor(now), symbol: pool.symbol, tokenSymbol: pool.tokenSymbol, pool: pool.address, retired: false, explorer: "https://explorer.solana.com", feed: null, disputeWindowSecs: st.disputeWindowSecs,
    replay: pool.replay ? REPLAY_LIST.find((r) => r.pool === pool.address) ?? null : null,
    indexedAt: S.lastSyncAt ? Math.floor(S.lastSyncAt / 1000) : null, days: out.reverse() };
  S.daysAt = Date.now();
  return S.daysCache;
}

// ---------- the vault keeper's plan ----------
const PLAN_MAX_AGE = 15 * 60;
/** The plan file as the keeper wrote it, or null when there is none or it is older than 15 min (by its `at`, the chain
 *  time of the run that wrote it; by the file's mtime if it has none). */
function vaultPlan(S) {
  const f = path.join(S.dir, "vault-plan.json");
  let raw; try { raw = fs.readFileSync(f); } catch { return null; }
  let at; try { at = Number(JSON.parse(raw).at); } catch { return null; }
  if (!Number.isFinite(at) || at <= 0) at = Math.floor(fs.statSync(f).mtimeMs / 1000);
  return Date.now() / 1000 - at > PLAN_MAX_AGE ? null : raw;
}

/** What /api/health says about the vault keeper of a pool, from the vault-status.json it publishes after every run:
 *  when it last ran (stale past VAULT_KEEPER_STALE_SECS, or with no status at all), whether it is failing (for 30
 *  min = `failing`), its SOL, and the gaps: the current one and the last one that ended (done / missed / none). */
const KEEPER_STALE_SECS = Number(process.env.VAULT_KEEPER_STALE_SECS ?? 600);
function keeperHealth(S) {
  let s = null; try { s = JSON.parse(fs.readFileSync(path.join(S.dir, "vault-status.json"), "utf8")); } catch {}
  const now = Math.floor(Date.now() / 1000), at = Number(s?.at) || null;
  const gap = (g) => (g && typeof g === "object" ? { day: g.day ?? null, cutoff: g.cutoff ?? null, result: g.result ?? null, vaults: g.vaults ?? null } : null);
  return { symbol: S.pool.symbol, pool: S.pool.address, at, ageSecs: at ? now - at : null, stale: !at || now - at > KEEPER_STALE_SECS, ok: s?.ok === true,
    failingSince: Number(s?.failingSince) || null, failing: !!s?.failingSince && now - Number(s.failingSince) >= 1800, error: typeof s?.error === "string" ? s.error.slice(0, 200) : null,
    keeperSol: typeof s?.keeper?.sol === "number" ? s.keeper.sol : null, keeperSolLow: !!s?.keeper?.low, gap: gap(s?.gap), lastGap: gap(s?.lastGap) };
}

/** The keeper's per-close record of what each vault earned (price move, funding, fees), newest first. */
function vaultHistory(S) {
  let h = null; try { h = JSON.parse(fs.readFileSync(path.join(S.dir, "vault-history.json"), "utf8")); } catch {}
  const closes = Array.isArray(h?.closes) ? h.closes.slice(-120).reverse() : [];
  return { pool: S.pool.address, symbol: S.pool.symbol, closes };
}
/** One wallet's vault rows in every pool: deposits, withdrawal requests, bookings and claims, newest first, one page
 *  (`limit` ≤ 200, default 100, from `offset`); `next` = the offset of the next page, null on the last. */
function vaultActivity(addr, url) {
  const rows = [];
  for (const S of SITES) for (const r of S.vEvents) {
    if (!MEMBER_EVENTS.has(r.ev) || r.a.user !== addr) continue;
    rows.push({ sym: S.pool.symbol, pool: S.pool.address, kind: r.kind, vault: r.a.vault, ev: r.ev, ts: r.ts, tx: r.tx, day: r.a.day != null ? Number(r.a.day) : null,
      usdc: r.a.usdc ?? r.a.owed ?? null, stock: r.a.stock ?? null, shares: r.a.shares ?? null });
  }
  const int = (k, d, lo, hi) => { const n = Number(url.searchParams.get(k) ?? d); return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const limit = int("limit", 100, 1, 200), offset = int("offset", 0, 0, 1e6);
  rows.sort((x, y) => (y.ts ?? 0) - (x.ts ?? 0));
  return { address: addr, indexedAt: indexedAt(), total: rows.length, next: offset + limit < rows.length ? offset + limit : null, rows: rows.slice(offset, offset + limit) };
}
/** A vault's own events (closes, trades, its perp requests, sweeps; members' requests too), newest first. */
function vaultEvents(S, kind) {
  const v = S.vaults.find((x) => x.kind === kind);
  const rows = S.vEvents.filter((r) => r.kind === kind).slice(-300).reverse().map((r) => ({ ev: r.ev, ts: r.ts, tx: r.tx, a: r.a }));
  return { pool: S.pool.address, symbol: S.pool.symbol, kind, vault: v?.vault ?? null, indexedAt: S.lastSyncAt ? Math.floor(S.lastSyncAt / 1000) : null, rows };
}

// ---------- activity ----------
const USER_EVENTS = new Set(["DepositRequested", "DepositCancelled", "RedeemRequested", "EntryBooked", "Claimed"]);
/** One wallet's rows in every pool (each row names its pool by its base58 address as is: Solana addresses are
 *  case-sensitive, so the pages lower-case both sides when they match rows to pools), and per pool what it put in
 *  and took out. */
function activity(addr) {
  const pools = {}, rows = [];
  for (const S of SITES) {
    const pool = S.pool.address;
    const mine = S.events.filter((r) => USER_EVENTS.has(r.ev) && r.a.user === addr).map((r) => ({ sym: S.pool.symbol, pool, ev: r.ev, ts: r.ts, tx: r.tx, day: Number(r.a.day), tier: Number(r.a.tier),
      amount: r.ev === "DepositCancelled" ? cancelGross(r.a.refund, S.feeBps, addr === TREASURY || POOL_VAULTS.includes(addr)) : r.a.amount ?? null,
      shares: r.a.shares ?? null, tokens: r.ev === "DepositCancelled" ? r.a.refund ?? null : r.a.tokens ?? null }));
    const sum = (ev, f) => mine.filter((r) => r.ev === ev).reduce((s, r) => s + BigInt(r[f] ?? 0), 0n);
    pools[pool] = { symbol: S.pool.symbol, retired: false, deposited: sum("DepositRequested", "amount").toString(), withdrawn: (sum("Claimed", "tokens") + sum("DepositCancelled", "tokens")).toString() };
    rows.push(...mine);
  }
  return { address: addr, indexedAt: indexedAt(), pools, rows: rows.sort((x, y) => (y.ts ?? 0) - (x.ts ?? 0) || y.day - x.day) };
}

// ---------- faucet (test networks) ----------
const FAUCET_SOL = Number(process.env.FAUCET_SOL ?? 0.05), FAUCET_TOKENS = Number(process.env.FAUCET_TOKENS ?? 5), FAUCET_DAILY = Number(process.env.FAUCET_DAILY ?? 300);
const FAUCET_USDC = Number(process.env.FAUCET_USDC ?? 5000);
const faucetKey = process.env.FAUCET_KEYPAIR;
const faucet = cfg.test && faucetKey && fs.existsSync(faucetKey) ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(faucetKey, "utf8")))) : null;
const faucetConn = process.env.FAUCET_RPC && process.env.FAUCET_RPC !== RPC ? new Connection(process.env.FAUCET_RPC, "confirmed") : conn;
// the limits are per token: an address may take the stock tokens and USDC once a day each (5 a day per network, each)
let fDay = ""; const fToday = new Map(), fAddr = new Set(), fIp = new Map();
let fSending = Promise.resolve();
// Cross-site guard for the two POSTs (black-box 12-01): any page elsewhere could make its visitors' browsers send a
// "simple" text/plain POST here (no CORS preflight) and claim the faucet for an attacker with each visitor's IP. Only
// JSON bodies are taken (a cross-site JSON POST needs a preflight, which this server never grants), and an Origin, when
// a browser sends one, must be this site's own (or the local host for tests). Scripts without an Origin still work.
const SITE_ORIGIN = process.env.SITE_ORIGIN ?? "https://solana.sharepot.xyz";
const crossSite = (req) => {
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return true;
  const o = req.headers.origin;
  return o != null && o !== SITE_ORIGIN && o !== `http://${req.headers.host}`;
};
async function faucetClaim(req, res) {
  if (crossSite(req)) return json(res, 403, { error: "send JSON from this site" });
  if (!faucet) return json(res, 403, { error: `no faucet on ${cfg.name ?? NET}` });
  const day = new Date().toISOString().slice(0, 10); if (day !== fDay) { fDay = day; fToday.clear(); fAddr.clear(); fIp.clear(); }
  let body; try { body = JSON.parse(await readBody(req)); if (!body || typeof body !== "object") throw 0; } catch { return json(res, 400, { error: "body must be {\"address\": \"<base58>\"} (and \"token\": \"usdc\" for test USDC)" }); }
  const address = String(body.address), token = body.token == null || body.token === "" ? "stock" : String(body.token).toLowerCase();
  if (token !== "stock" && token !== "usdc") return json(res, 400, { error: "token must be \"usdc\" (or left out for the test stock tokens)" });
  let to; try { if (!isB58(address)) throw 0; to = new PublicKey(address); } catch { return json(res, 400, { error: "address must be a Solana address (base58)" }); }
  if (token === "usdc" && !USDC_MINT) return json(res, 403, { error: `no test USDC on ${cfg.name ?? NET}` });
  const ip = clientNet(clientIp(req)), aKey = `${token}:${address}`, iKey = `${token}:${ip}`;   // an IPv6 client counts as its /64
  if (fAddr.has(aKey)) return json(res, 429, { error: token === "usdc" ? "this address already received test USDC today" : "this address already received test tokens today" });
  if ((fIp.get(iKey) ?? 0) >= 5) return json(res, 429, { error: "too many faucet requests from this network today" });
  if ((fToday.get(token) ?? 0) >= FAUCET_DAILY) return json(res, 429, { error: "the faucet is empty for today, try tomorrow" });
  fAddr.add(aKey); fIp.set(iKey, (fIp.get(iKey) ?? 0) + 1); fToday.set(token, (fToday.get(token) ?? 0) + 1);
  const undo = () => { fAddr.delete(aKey); fIp.set(iKey, Math.max(0, (fIp.get(iKey) ?? 1) - 1)); fToday.set(token, (fToday.get(token) ?? 1) - 1); };
  const run = fSending.then(async () => {
    const tx = new Transaction(), sent = [];
    if ((await faucetConn.getBalance(to)) < FAUCET_SOL * LAMPORTS_PER_SOL / 2) { tx.add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports: Math.round(FAUCET_SOL * LAMPORTS_PER_SOL) })); sent.push(`${FAUCET_SOL} SOL`); }
    if (token === "usdc") {
      const tp = await tokenProgramOf(USDC_MINT.toBase58()), dst = getAssociatedTokenAddressSync(USDC_MINT, to, false, tp);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, dst, to, USDC_MINT, tp),
        createMintToInstruction(USDC_MINT, dst, faucet.publicKey, BigInt(Math.round(FAUCET_USDC * 1e6)), [], tp));
      sent.push(`${FAUCET_USDC} USDC`);
    }
    for (const p of token === "usdc" ? [] : POOLS) {
      const mint = new PublicKey(p.mint), tp = await tokenProgramOf(p.mint);
      const dst = getAssociatedTokenAddressSync(mint, to, false, tp), from = getAssociatedTokenAddressSync(mint, faucet.publicKey, false, tp);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, dst, to, mint, tp),
        createTransferCheckedInstruction(from, mint, dst, faucet.publicKey, BigInt(Math.round(FAUCET_TOKENS * 1e8)), 8, [], tp));
      sent.push(`${FAUCET_TOKENS} ${p.tokenSymbol}`);
    }
    const { sig, landed } = await sendSigned(faucetConn, tx, [faucet]);
    if (!landed) throw new Error("faucet transaction did not land");
    faucetConn.getBalance(faucet.publicKey).then((b) => { if (b < 1 * LAMPORTS_PER_SOL) notify("💧 Solana 永續池水龍頭快沒 SOL", `剩 ${(b / LAMPORTS_PER_SOL).toFixed(3)} SOL(${faucet.publicKey.toBase58()}),每次送 ${FAUCET_SOL}`, "solana-perp-faucet-low", 360); }).catch(() => {});
    return { ok: true, sent, tx: sig };
  });
  fSending = run.catch(() => {});
  try { return json(res, 200, await run); }
  catch (e) {
    undo(); log("faucet failed", String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160));
    if (/insufficient|0x1\b/i.test(String(e?.message ?? e))) notify("💧 Solana 永續池水龍頭發不出去", `餘額不足:${String(e?.message ?? e).split("\n")[0].slice(0, 160)}\n補 SOL 或測試代幣給 ${faucet.publicKey.toBase58()}`, "solana-perp-faucet-empty", 60);
    return json(res, 503, { error: "faucet transaction failed, try again in a minute" });
  }
}

// ---------- feedback ----------
const FEEDBACK = path.join(DATA, "perp", CHAIN_KEY, "feedback.jsonl");
let fbDay = "", fbToday = 0; const fbIp = new Map();
async function feedback(req, res) {
  if (crossSite(req)) return json(res, 403, { error: "send JSON from this site" });
  const day = new Date().toISOString().slice(0, 10); if (day !== fbDay) { fbDay = day; fbToday = 0; fbIp.clear(); }
  const ip = clientNet(clientIp(req)); fbIp.set(ip, (fbIp.get(ip) ?? 0) + 1);   // an IPv6 client counts as its /64
  if (fbIp.get(ip) > 5 || fbToday >= 200) return json(res, 429, { error: "too much feedback from this network today; email hello@sharepot.xyz instead" });
  let b; try { b = JSON.parse(await readBody(req, 16 * 1024)); } catch { return json(res, 400, { error: "bad body" }); }
  const clean = (v, n) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, n);
  const message = clean(b.message, 4000), contact = clean(b.contact, 200), page = clean(b.page, 300), wallet = isB58(b.wallet) ? String(b.wallet) : null;
  if (message.length < 5) return json(res, 400, { error: "please write a few words first" });
  if (b.website) return json(res, 200, { ok: true });
  fbToday++;
  const rec = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), chain: CHAIN_KEY, message, contact, page, wallet, country: country(req) || null, ua: clean(req.headers["user-agent"], 200) };
  fs.mkdirSync(path.dirname(FEEDBACK), { recursive: true });
  fs.appendFileSync(FEEDBACK, JSON.stringify(rec) + "\n");
  const oneLine = (t) => t.replace(/\s*[\r\n]+\s*/g, " ⏎ ");
  notify("💬 網站收到回饋(Solana 永續池)", `${oneLine(message).slice(0, 600)}\n— ${oneLine(contact) || "沒留聯絡方式"}${wallet ? ` · ${wallet.slice(0, 8)}…` : ""} · ${oneLine(page) || "?"}`, "solana-perp-feedback", 10);
  return json(res, 200, { ok: true, id: rec.id });
}

// ---------- the Solana Action (blink): actions.mjs ----------
const ACTION_HEADERS = actionHeaders(cfg.cluster ?? NET);
const actionJson = (res, code, body, cache = "no-store") => { res.writeHead(code, { "content-type": "application/json", "cache-control": cache, ...SEC, ...ACTION_HEADERS }); res.end(JSON.stringify(body)); };
// the pool, the chain clock and the current day, for the GET's "fills at the close of …" and its closed state: read
// at most every 20 s, and never waited on for more than 5 s (the action is still shown without them)
const actionStates = new Map();
async function actionState(pool) {
  let c = actionStates.get(pool.address);
  if (!c || Date.now() - c.at > 20_000) {
    c = { at: Date.now(), p: (async () => { const st = await readPool(pool), now = await chainNow(); return { st, now, cur: await currentDay(pool, st, now) }; })().catch(() => null) };
    actionStates.set(pool.address, c);
  }
  const s = await Promise.race([c.p, sleep(5_000).then(() => null)]);
  return s && { ...s, now: s.now + Math.floor((Date.now() - c.at) / 1000) };
}
// the POST reads the chain (~8 calls): a budget per wallet and for the whole site, on top of the per-IP read budget
// (a blink client may relay every visitor through one proxy, so the IP alone says little)
const ACTION_POSTS_PER_ACCOUNT = Number(process.env.ACTION_POSTS_PER_ACCOUNT ?? 10), ACTION_POSTS_PER_MINUTE = Number(process.env.ACTION_POSTS_PER_MINUTE ?? 300);
let postMinute = 0, sitePosts = 0; const postsBy = new Map();
function chargePost(account) {
  const m = Math.floor(Date.now() / 60_000); if (m !== postMinute) { postMinute = m; postsBy.clear(); sitePosts = 0; }
  if (++sitePosts > ACTION_POSTS_PER_MINUTE) throw new Refusal(429, "The site is busy; try again in a minute.");
  if (postsBy.size >= 50_000 && !postsBy.has(account)) throw new Refusal(429, "The site is busy; try again in a minute.");
  const n = (postsBy.get(account) ?? 0) + 1; postsBy.set(account, n);
  if (n > ACTION_POSTS_PER_ACCOUNT) throw new Refusal(429, "Too many requests for this wallet; try again in a minute.");
}
const replayOf = (S) => (S.pool.replay ? REPLAY_LIST.find((r) => r.pool === S.pool.address) ?? null : null);
/** /actions.json and /api/actions/enter[/<tier>]: true when it answered. */
async function actionRoute(req, res, url) {
  const p = url.pathname;
  const enter = p.match(/^\/api\/actions\/enter(?:\/([a-z0-9]{1,12}))?\/?$/);
  if (p !== "/actions.json" && !enter && !p.startsWith("/api/actions/")) return false;
  if (req.method === "OPTIONS") { res.writeHead(204, { ...ACTION_HEADERS, "access-control-max-age": "86400", ...SEC }); res.end(); return true; }
  try {
    if (p === "/actions.json") { if (req.method !== "GET" && req.method !== "HEAD") throw new Refusal(405, "GET only"); return actionJson(res, 200, actionsJson(), "public, max-age=300"), true; }
    if (!enter) throw new Refusal(404, "no such action");
    const tier = (enter[1] ?? url.searchParams.get("tier") ?? "hedge").toLowerCase();
    if (!ACTION_TIERS[tier]) throw new Refusal(400, `tier must be one of ${Object.keys(ACTION_TIERS).join(", ")}`);
    const sym = (url.searchParams.get("s") ?? "").toUpperCase(), S = sym ? BY_SYMBOL.get(sym) : SITES[0];
    if (!S) throw new Refusal(404, `no such pool (${SITES.map((x) => x.pool.symbol).join(", ")})`);
    chargeRead(req);
    if (req.method === "GET" || req.method === "HEAD") {
      return actionJson(res, 200, getAction({ tier, origin: SITE_ORIGIN, pool: S.pool, state: await actionState(S.pool), blocked: isBlocked(req), faucet: !!(cfg.test && faucet), network: cfg.name ?? NET, replay: replayOf(S) }), "max-age=15"), true;
    }
    if (req.method !== "POST") throw new Refusal(405, "GET or POST");
    if (isBlocked(req)) throw new Refusal(403, "SharePot Perp is not available in your country.");
    let body; try { body = JSON.parse(await readBody(req)); } catch (e) { if (e?.status === 413) throw new Refusal(413, "body too large"); body = null; }
    if (!body || typeof body !== "object") throw new Refusal(400, "the body must be {\"account\": \"<your wallet address>\"}");
    const account = String(body.account ?? "");
    const amt = parseAmount(url.searchParams.get("amount") ?? (typeof body.data?.amount === "string" || typeof body.data?.amount === "number" ? String(body.data.amount) : ""));
    if (amt.error) throw new Refusal(400, amt.error);
    if (!isB58(account)) throw new Refusal(400, "account must be a Solana wallet address (base58)");
    chargePost(account);
    const built = await buildEntry({ pool: S.pool, account, tier, raw: amt.raw, network: cfg.name ?? NET, faucetUrl: cfg.test && faucet ? `${SITE_ORIGIN}/faucet` : null, replay: replayOf(S) });
    log(`action: ${tier} ${amt.raw} ${S.pool.symbol} for ${account.slice(0, 8)}… day ${built.day}`);
    return actionJson(res, 200, postResponse({ built, tier, raw: amt.raw, pool: S.pool, origin: SITE_ORIGIN, account })), true;
  } catch (e) {
    if (e instanceof Refusal || e?.status === 429) return actionJson(res, e.status, { message: e.message }), true;
    log(p, "action failed:", String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 200));
    return actionJson(res, 503, { message: "The Solana network did not answer; try again in a minute." }), true;
  }
}

// ---------- pages ----------
const PAGES = { "/": "sperp.html", "/history": "sperp-history.html", "/me": "sperp-me.html", "/faucet": "sperp-faucet.html", "/docs": "sperp-docs.html", "/vault": "sperp-vault.html" };
const HTML_OK = new Set(Object.values(PAGES));
function serveStatic(req, res, p) {
  let rel; try { rel = decodeURIComponent(p); } catch { res.writeHead(400, { "content-type": "text/plain" }); return res.end("bad request"); }
  if (PAGES[rel]) rel = "/" + PAGES[rel];
  const file = path.resolve(STATIC, "." + rel), ext = path.extname(file).toLowerCase();
  if (!rel || rel.includes("\0") || !file.startsWith(STATIC + path.sep) || (ext === ".html" && !HTML_OK.has(path.basename(file))) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    if (!ext || ext === ".html") { res.writeHead(404, { "content-type": TYPES[".html"], "cache-control": "no-store", ...NOT_FOUND_SEC }); return res.end(NOT_FOUND_HTML); }
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store", ...SEC }); return res.end("not found");
  }
  if (ext === ".html") { const html = fs.readFileSync(file); res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "public, max-age=0, s-maxage=60", ...SEC, "content-security-policy": pageCsp(html.toString("utf8")) }); return res.end(html); }
  res.writeHead(200, { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache", ...SEC });
  fs.createReadStream(file).pipe(res);
}

const POOL_LIST = POOLS.map((p) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, pool: p.address, token: p.mint }));
// the demo replay pools: what each replays (the recorded file's sessions) and how long its days are
const replayInfo = (p) => { let fx = null; try { fx = loadFixture(p.replay.fixture); } catch (e) { log(`replay pool ${p.symbol}: ${e.message}`); }
  return { symbol: p.symbol, name: p.name, tokenSymbol: p.tokenSymbol, pool: p.address, token: p.mint, daySecs: p.replay.daySecs, idleSecs: p.replay.idleSecs, file: p.replay.fixture, fileSha256: fx?.sha256 ?? null,
    sessions: fx?.n ?? null, from: fx?.sessions[1]?.date ?? null, to: fx?.sessions[fx.n]?.date ?? null, verified: false }; };
const REPLAY_LIST = REPLAY_POOLS.map(replayInfo);
// the vaults of every pool (derived addresses; empty until solana-perps.json has vaultProgramId and usdcMint)
const VAULTS = POOLS.flatMap((pool) => vaultList(pool).map((v) => ({ ...v, pool: pool.address })));
const server = http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, "http://x"); } catch { res.writeHead(400, { "content-type": "text/plain" }); return res.end("bad request"); }
  const p = url.pathname;
  try {
    if (await actionRoute(req, res, url)) return;
    // the link a post carries for the action (actions.json): a browser without a blink client gets the pool page
    if (/^\/enter\/[a-z0-9]{1,12}\/?$/.test(p) && (req.method === "GET" || req.method === "HEAD")) { res.writeHead(302, { location: "/", "cache-control": "no-store", ...SEC }); return res.end(); }
    if (p === "/api/health") {
      const keeper = VAULTS.length ? SITES.filter((S) => !S.pool.replay).map(keeperHealth) : [];   // a demo replay pool has no vaults
      return json(res, 200, { ok: !keeper.some((k) => k.stale || k.failing), chain: CHAIN_KEY, cluster: cfg.cluster ?? NET, programId: programId.toBase58(), perp: POOLS[0].address, pools: POOL_LIST, faucet: !!faucet, demoWallets: DEMO, testWallets: TEST_WALLETS, treasury: TREASURY, country: country(req) || null, blocked: isBlocked(req), indexedAt: indexedAt(), indexBehind: SITES.some((S) => !!S.syncError),
        vaults: VAULTS, usdcMint: USDC_MINT?.toBase58() ?? null, userLeadSecs: USER_LEAD, vaultKeeper: keeper, replayPools: REPLAY_LIST });
    }
    if (p === "/api/vault-plan") {
      const S = siteFor(url); if (!S) return json(res, 404, { error: `no such pool (${SITES.map((x) => x.pool.symbol).join(", ")}, or ?pool=<address>)` });
      chargeRead(req);
      const raw = vaultPlan(S);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=30", ...SEC });
      return res.end(raw ?? "null");
    }
    if (p === "/api/vault-history") {
      const S = siteFor(url); if (!S) return json(res, 404, { error: `no such pool (${SITES.map((x) => x.pool.symbol).join(", ")}, or ?pool=<address>)` });
      chargeRead(req); return json(res, 200, vaultHistory(S), { "cache-control": "max-age=60" });
    }
    if (p === "/api/vault-events") {
      const S = siteFor(url), kind = Number(url.searchParams.get("kind"));
      if (!S) return json(res, 404, { error: `no such pool (${SITES.map((x) => x.pool.symbol).join(", ")}, or ?pool=<address>)` });
      if (kind !== 0 && kind !== 1) return json(res, 400, { error: "kind must be 0 (stable) or 1 (stock)" });
      chargeRead(req); return json(res, 200, vaultEvents(S, kind), { "cache-control": "max-age=15" });
    }
    const va = p.match(/^\/api\/vault-activity\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (va) { chargeRead(req); return json(res, 200, vaultActivity(va[1], url)); }
    if (p === "/api/faucet") return req.method === "POST" ? await faucetClaim(req, res) : json(res, 405, { error: "POST only" });
    if (p === "/api/feedback") return req.method === "POST" ? await feedback(req, res) : json(res, 405, { error: "POST only" });
    if (p === "/api/days") {
      const S = siteFor(url); if (!S) return json(res, 404, { error: `no such pool (${SITES.map((x) => x.pool.symbol).join(", ")}, or ?pool=<address>)` });
      chargeRead(req); return json(res, 200, await days(S), { "cache-control": "public, max-age=15, s-maxage=15" });
    }
    const ev = evidenceTarget(p, { bySymbol: BY_SYMBOL, byAddress: BY_ADDRESS, first: SITES[0], isAddress: isB58 });
    if (ev) {
      const S = ev.site;
      if (!S) return json(res, 404, { error: "no such pool (a pool's symbol or address)" });
      chargeRead(req);
      const f = evidenceFile(S, ev.day);
      if (!fs.existsSync(f)) return json(res, 404, { error: "no evidence for that day yet" });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600", ...SEC });
      return res.end(fs.readFileSync(f));
    }
    // a demo replay pool's recorded sessions, byte for byte (its sha256 is in every day's evidence: replay.fileSha256)
    if (p === "/api/replay-file") {
      const S = siteFor(url);
      if (!S?.pool.replay) return json(res, 404, { error: `no replay pool by that symbol (${REPLAY_POOLS.map((x) => x.symbol).join(", ") || "none"})` });
      chargeRead(req);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=3600", ...SEC });
      return res.end(fs.readFileSync(path.resolve(new URL("../..", import.meta.url).pathname, S.pool.replay.fixture)));
    }
    const ac = p.match(/^\/api\/activity\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (ac) { chargeRead(req); return json(res, 200, activity(ac[1])); }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { "content-type": "text/plain" }); return res.end("GET only"); }
    return serveStatic(req, res, p);
  } catch (e) {
    if (e?.status === 429 || e?.status === 413) return json(res, e.status, { error: e.message });
    log(p, String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 200));
    if (!res.headersSent) json(res, 500, { error: "internal error" });
  }
});
server.headersTimeout = 15_000; server.requestTimeout = 60_000; server.keepAliveTimeout = 10_000;
server.listen(PORT, "127.0.0.1", () => log(`solana perp site (${CHAIN_KEY}) on 127.0.0.1:${PORT}, static ${STATIC}, pools ${SITES.map((S) => `${S.pool.symbol} ${S.dir}`).join(" · ")}, faucet ${faucet ? faucet.publicKey.toBase58() : "off"}`));
