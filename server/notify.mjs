// Telegram alert for events that need a human decision (disputes, held-back or failed settlements).
// Never throws: alerting must not take the caller down. Throttled per key (default 30 min). Config file
// ~/secrets/telegram.json = { "bot_token": "...", "chat_id": "..." }; without it every call is a silent no-op.
// NOTIFY_EXEC=<program> hands the alert to that program instead (args: title, body, key) — for a host that already has
// its own alerting and no Telegram config of its own. It waits for the program (up to 20 s).
// NOTIFY_SPOOL=<file> appends the alert as one JSON line ({at, title, body, key}) and returns at once: for a process
// that must never wait on Telegram and holds no Telegram config (the vault keeper, an unprivileged user on Tokyo,
// whose root wrapper validates the spool and forwards it after the run; audit 2026-12-02 fix review R-2 / FR-5).
import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import { spawnSync } from "node:child_process";
const CFG = process.env.TELEGRAM_CONFIG ?? path.join(os.homedir(), "secrets", "telegram.json");
const EXEC = process.env.NOTIFY_EXEC ?? null;
const SPOOL = process.env.NOTIFY_SPOOL || null;
// Throttle state lives on disk: the resolver is a fresh process every cron run, so an in-memory map would re-send.
const STATE = process.env.NOTIFY_STATE ?? path.join(os.homedir(), ".sharepot-notify.json");
// Both networks alert alike and may share one chat and one state file: every alert names its network, and a devnet
// alert never throttles the mainnet one of the same name. The Solana perp jobs and the vault keeper name their network
// in SOLANA_PERP_NET (CLUSTER is the older jobs'): a mainnet keeper must not alert as "devnet" (audit 2026-12-02,
// reliability 清單外-7).
const NET = process.env.CLUSTER || process.env.SOLANA_PERP_NET || "devnet";
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
// Callers fire and forget (an alert must never slow or break the step that raised it), so a cron script that ends
// with process.exit(0) has to let the sends in flight finish first: notifyFlush() below. Each send is bounded (the
// fetch aborts after 10 s, the exec after 20 s), so flushing never waits longer than that.
const inflight = new Set();
export function notify(title, body, key = title, throttleMin = 30) {
  const p = send(title, body, key, throttleMin);
  inflight.add(p); p.then(() => inflight.delete(p), () => inflight.delete(p));
  return p;
}
export const notifyFlush = () => Promise.allSettled([...inflight]);
// A key is forgotten 7 days after its last send — or after its own throttle when that is longer (a 30-day "recovered"
// alert used to come back after 7: fix review K6). The throttles longer than 7 days sit under TTL as { key: minutes };
// every other value stays a plain timestamp, as older processes sharing the file read it.
const TTL = "~throttleMin", WEEK = 7 * 864e5;
function prune(st, key, throttleMin, now) {
  const ttl = st[TTL] && typeof st[TTL] === "object" && !Array.isArray(st[TTL]) ? st[TTL] : {};
  if (throttleMin * 60_000 > WEEK) ttl[key] = throttleMin; else delete ttl[key];
  for (const k of Object.keys(st)) {
    if (k === TTL) continue;
    if (!(now - st[k] <= Math.max(WEEK, (Number(ttl[k]) || 0) * 60_000))) { delete st[k]; delete ttl[k]; }
  }
  for (const k of Object.keys(ttl)) if (!(k in st)) delete ttl[k];
  if (Object.keys(ttl).length) st[TTL] = ttl; else delete st[TTL];
}
async function send(title, body, key, throttleMin) {
  try {
    if (!SPOOL && !EXEC && !fs.existsSync(CFG)) return false;
    const now = Date.now(), st = loadState(); if (key) key = `${NET}:${key}`;
    if (key && st[key] && now - st[key] < throttleMin * 60_000) return false;
    if (key) { st[key] = now; prune(st, key, throttleMin, now); fs.writeFileSync(STATE, JSON.stringify(st)); }
    if (SPOOL) { fs.appendFileSync(SPOOL, JSON.stringify({ at: Math.floor(now / 1000), title: `SharePot [${NET}] · ${title}`.slice(0, 300), body: String(body).slice(0, 3000), key: String(key ?? title).slice(0, 200) }) + "\n", { mode: 0o600 }); return true; }
    if (EXEC) return spawnSync(EXEC, [`SharePot [${NET}] · ${title}`, String(body).slice(0, 3000), String(key ?? title)], { stdio: "ignore", timeout: 20_000 }).status === 0;
    const { bot_token, chat_id } = JSON.parse(fs.readFileSync(CFG, "utf8"));
    const text = `SharePot [${NET}] · ${title}\n${body}`.slice(0, 3900);
    const r = await fetch(`https://api.telegram.org/bot${bot_token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(10_000) });
    return r.ok;
  } catch { return false; }
}
