// The exits waiting in the version 2 pools' queue, for the keeper's "others" (server/evm/VAULT-INTERFACE.md, Keeper
// rules). The Solana pool keeps a day's queued exits in its Day account; the EVM pool keeps them in an internal mapping
// with no view, so the keeper keeps its own small index of the pools' RedeemRequested events (user, day, tier) and reads
// each still-pending request from the pool's public `requests(user, day, tier)` (its shares and generation as the pool
// counts them: a request is only ever added to or deleted at its claim). Only requests of days that no settlement has
// filled yet are kept (day > the pool's last Settled day — a skipped day rolls its exits forward); the index starts at
// the block of that day's cutoff (estimated from the block rate, with an hour's margin) and moves on by a cursor,
// re-reading the newest `perpLogsConfirm` blocks (a node behind the head answers getLogs with an empty list). Logs come
// from chains.json `perpLogsRpcs` (nodes that take wide block ranges; the next one when one refuses), or from the chain
// RPC itself on a local test chain. Kept on disk next to the keeper's other files (vault-exit-index.json).
import fs from "node:fs";
import { createPublicClient, http, parseAbiItem } from "viem";
import { chainCfg, publicClient, RPC } from "../evm/chain.mjs";
import { withRetry } from "../retry.mjs";

const EVENT = parseAbiItem("event RedeemRequested(address indexed user, uint256 indexed day, uint8 indexed tier, uint256 shares)");
const LOCAL = chainCfg.chainId === 31337;
const SOURCES = (LOCAL ? [{ url: RPC, window: 1_000_000 }] : (chainCfg.perpLogsRpcs ?? []).filter((x) => /^https:\/\//.test(x.url ?? "")))
  .map((x) => ({ url: x.url, window: Number(x.window) || 9_000, client: createPublicClient({ transport: http(x.url, { retryCount: 2, retryDelay: 800 }) }) }));
const CONFIRM = LOCAL ? 0 : Number(chainCfg.perpLogsConfirm ?? 600);
let src = 0;
async function withLogs(fn) {
  let last;
  for (let k = 0; k < SOURCES.length; k++) {
    const i = (src + k) % SOURCES.length;
    try { const r = await fn(SOURCES[i]); src = i; return r; } catch (e) { last = e; }
  }
  throw last ?? new Error("no log source configured (chains.json perpLogsRpcs)");
}

/** The first block at or after unix time `ts` (estimated from the block rate over the last 10,000 blocks, an hour early). */
async function blockNear(ts, head) {
  const b1 = await withRetry(() => publicClient.getBlock({ blockNumber: BigInt(head) }), 4, "head block");
  const back = Math.min(head, 10_000);
  if (!back) return 0;
  const b0 = await withRetry(() => publicClient.getBlock({ blockNumber: BigInt(head - back) }), 4, "older block");
  const rate = back / Math.max(1, Number(b1.timestamp - b0.timestamp));   // blocks a second
  return Math.max(0, head - Math.ceil((Number(b1.timestamp) - ts + 3600) * rate));
}

export function loadIndex(file) {
  try { const x = JSON.parse(fs.readFileSync(file, "utf8")); if (x && typeof x.pools === "object") return x; } catch {}
  return { pools: {} };
}
const saveIndex = (file, x) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(x)); fs.renameSync(tmp, file); };

/**
 * Brings the index of `pools` ([{ address, deployBlock, lastReal (the last Settled day), lastRealCutoff }]) up to the
 * head and drops what no longer waits. Returns Map(pool lower-case → [[user, day, tier], …]). Throws when the logs
 * cannot be read (the caller decides whether a plan can do with the last index).
 */
export async function updateIndex(file, pools) {
  const idx = loadIndex(file);
  const head = Number(await withLogs((s) => s.client.getBlockNumber()));
  const out = new Map();
  for (const p of pools) {
    const k = p.address.toLowerCase();
    let e = idx.pools[k];
    if (!e || e.lastReal > p.lastReal) e = null;   // a fresh start (or a pool that was redeployed under the same address: never)
    let from = e ? Math.max(p.deployBlock, e.cursor - CONFIRM) : p.lastReal > 0 ? Math.max(p.deployBlock, await blockNear(p.lastRealCutoff, head)) : p.deployBlock;
    const keys = new Map((e?.keys ?? []).filter(([, d]) => d > p.lastReal).map((x) => [x.join(":"), x]));
    while (from <= head) {
      let to = from;
      // a node is never asked past its own head: one that lags answers an empty list, and the cursor would move past
      // exits it has not seen (audit 2026-12-03 R17); a node behind `from` is skipped, and if all are, the run fails and
      // the cursor stays at the last block read (the next run reads on from there)
      const logs = await withLogs(async (s) => {
        const own = Number(await s.client.getBlockNumber());
        if (own < from) throw new Error(`log node behind (${own} < ${from})`);
        to = Math.min(head, own, from + s.window - 1);
        return s.client.getLogs({ address: p.address, event: EVENT, fromBlock: BigInt(from), toBlock: BigInt(to) });
      });
      for (const l of logs) {
        const x = [String(l.args.user).toLowerCase(), Number(l.args.day), Number(l.args.tier)];
        if (x[1] > p.lastReal) keys.set(x.join(":"), x);
      }
      from = to + 1;
    }
    idx.pools[k] = { cursor: from, lastReal: p.lastReal, keys: [...keys.values()] };
    out.set(k, [...keys.values()]);
  }
  saveIndex(file, idx);
  return out;
}
/** The index as it is on disk (when the logs cannot be read): Map(pool → keys of days after `lastReal`). */
export function lastIndex(file, pools) {
  const idx = loadIndex(file), out = new Map();
  for (const p of pools) out.set(p.address.toLowerCase(), (idx.pools[p.address.toLowerCase()]?.keys ?? []).filter(([, d]) => d > p.lastReal));
  return out;
}
