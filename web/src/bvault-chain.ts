// SharePot vaults on Base: the reads and the member calls of the two vault contracts (evm/VAULT-SPEC.md: one stable
// vault for every pool, one stock vault per pool) for the vault page (bvault.ts), the pool page's vault parts
// (perp-ext.ts) and /me; and the keeper's plan (/api/vault-plan, server/evm/VAULT-INTERFACE.md). Every number a member
// is shown comes from the contracts' own views (navNow, member, day, position, …), each read batched into one
// Multicall3 call per round; the plan only says why. The vault addresses come from /api/health and are checked
// against the pools the build knows: a stock vault must be listed by its pool and be on that pool's stock, the stable
// vault must be listed by every live pool. Nothing is sent to a vault that fails that.
import type { Address } from "viem";
import { parseAbiItem } from "viem";
import stockAbiJson from "../../evm/abi/StockVault.json";
import stableAbiJson from "../../evm/abi/StableVault.json";
import { EVM } from "./config";
import { ALL_POOLS, POOLS, SETTLED, abi as perpAbi, erc20, fillDay, hex, loadState, pc, type Ep, type Pool, type St } from "./perp-core";
import { health, vaultAddr } from "./perp-shell";

export const stockAbi = stockAbiJson as any, stableAbi = stableAbiJson as any;
export type VKind = "stable" | "stock";
/** The contracts' virtual holder (VaultMath): every close prices with VS more shares and VA more USDC raw. */
const VS = 1_000_000n, VA = 1n;
const decimalsAbi = [parseAbiItem("function decimals() view returns (uint8)")];

// ---------------------------------------------------------------- money arithmetic (VaultMath, rounded down)
/** USDC raw units of `x` raw stock units at pool value `value` (VaultMath.usd: x × value × 10^usdcDec / den). */
export const usdOf = (x: bigint, value: bigint, usdcDec: number, den: bigint) => (den > 0n ? (x * value * 10n ** BigInt(usdcDec)) / den : 0n);
/** Raw shares in one shown share: the shares that were worth $1.00 at the vault's first close, so a share's price is
 *  the vault's growth since then. On Base an empty vault prices with its virtual holder too (VAULT-SPEC §2): a vault
 *  that held anything before its first deposit (the stable vault, every pool's treasury, gets fees from day one) mints
 *  fewer than 1e6 shares per raw USDC at that close, so a fixed unit would show its share price in the hundreds of
 *  thousands. From the first close (its `Closed` event: nav, totalSharesBefore): 10^dec × (total + VS) ÷ (nav + VA);
 *  1e6 per raw USDC while nothing has been priced (no shares exist then); null when it cannot be known. */
export function unitOf(usdcDec: number, first: { nav: bigint; totalSharesBefore: bigint } | null, totalShares: bigint): bigint | null {
  const one = 10n ** BigInt(usdcDec);
  if (first) { const u = (one * (first.totalSharesBefore + VS)) / (first.nav + VA); return u > 0n ? u : null; }
  return totalShares === 0n ? one * 1_000_000n : null;
}
/** USD per shown share at a NAV over `total` raw shares: what a close pays a share, (NAV + VA) ÷ (total + VS). */
export const perUnit = (unit: bigint, usdcDec: number, nav: bigint, total: bigint) => Number((unit * (nav + VA) * 1_000_000n) / (total + VS)) / 1_000_000 / 10 ** usdcDec;
/** USDC raw `shares` would be paid at a close with this NAV (rounded down); 0 while the NAV is unknown. */
export const payout = (nav: bigint | null, total: bigint, shares: bigint) => (nav != null && nav >= 0n ? (shares * (nav + VA)) / (total + VS) : 0n);
/** The shares that are paid `usdc` at a close with this NAV (the inverse of payout, rounded down). */
export const sharesFor = (nav: bigint | null, total: bigint, usdc: bigint) => (nav != null && nav >= 0n ? (usdc * (total + VS)) / (nav + VA) : 0n);
export const usdNum = (dec: number, raw: bigint) => Number(raw) / 10 ** dec;
export const sharesNum = (unit: bigint, raw: bigint) => Number(raw) / Number(unit);

// ---------------------------------------------------------------- a vault
/** A vault key's record. `notBefore`: when the open keys were full, later requests joined this key, and it is priced no
 *  earlier than that key's close (VAULT-SPEC §3); 0 otherwise. */
export type VDay = { depUsdc: bigint; depStock: bigint; redShares: bigint; priced: boolean; value: bigint; depUsd: bigint; sharesOut: bigint; usdcOut: bigint; nav: bigint; navHi: bigint; totalShares: bigint; pricedAt: number; notBefore: bigint };
/** The close a key is priced at, at the earliest: its own, or the later one requests that joined it would have had. */
export const dueKey = (key: bigint, d: VDay | null) => (d && d.notBefore > key ? d.notBefore : key);
/** At most this many keys wait for a price; a request past them joins the latest (VaultBase MAX_OPEN). */
export const MAX_OPEN = 4;
/** A close the vault will not price yet (VAULT-SPEC §3b, `CloseHeld`): 1 too soon after its proposal (or the pool's
 *  dispute window is below the vault's floor), 2 moved more than maxMoveBps and not confirmed, 3 rejected. */
export type Hold = { pool: string; reason: number; value: bigint; until: number };
export type PExit = { day: number; red: bigint; redGen: number; exempt: boolean };
/** The vault's side of one pool: its loose stock of that pool, its position in its tier, its exits on the way. */
export type Leg = {
  pool: Pool | null; perp: string; stock: string; tier: number; removed: boolean; den: bigint;
  /** The pool's state as read with the vault (null when the pool is not one this site knows). */
  st: St | null;
  /** Stock the vault's books explain (the stock vault's includes members' deposits waiting for their close). */
  stockHeld: bigint;
  /** Its tokens in its tier (rounded down / up) and its entries not filled yet. */
  tokLo: bigint; tokHi: bigint; unfilled: bigint;
  exits: PExit[];
  /** Its exits on the way, in tokens: what a settled exit pays, else at today's share value. */
  exiting: bigint;
  /** The part of its tier's side with someone across, and the net exposure of a token in it (Long 2x: 1 + f; Hedge: 1 − f). */
  matched: number; lev: number;
  /** In USDC raw at the pool's last close: its position (incl. entries not filled and exits on the way) and the
   *  exposure to the stock that money has (loose stock 1x, the position at `lev`). */
  posUsd: bigint; expUsd: number;
};
export type VaultView = {
  kind: VKind; address: Address; symbol: string | null;
  admin: string; keeper: string; desk: string; paused: boolean; capUsd: bigint; tradeBoundBps: number; exposureSlackBps: number; turnoverBps: number;
  usdc: string; usdcDecimals: number; totalShares: bigint; queuedShares: bigint; pendingUsdc: bigint; pendingStock: bigint; owedUsdc: bigint; lastNav: bigint; lastPricedKey: bigint;
  /** The contract's navNow (books + positions at the last closes − owed − pending; exits on the way left out). */
  navNow: bigint; usdcHeld: bigint; ownUsdc: bigint; turnoverRoom: bigint; openKeys: bigint[];
  /** The key a member request sent now goes into (stock vault: the perp day; stable vault: the session's cutoff time),
   *  null when none is scheduled yet (NoDayScheduled). The stable vault's member lead (the largest user lead). */
  reqKey: bigint | null; memberLead: number;
  /** The key it is recorded under: `reqKey`, or, when MAX_OPEN keys already wait, the latest of them (`joined`: it is
   *  then priced no earlier than `reqKey`'s close). */
  recKey: bigint | null; joined: boolean;
  /** The close guard's settings (bps; seconds), and a close it holds now (read by simulating the vault's close). */
  maxMoveBps: number; closeDelaySecs: number; minDisputeSecs: number; hold: Hold | null;
  /** Stable vault: how many sessions wait for a price, the pool holding them up and why (1-3 its close is held, 4 its
   *  last day is not settled, 5 it is behind the others); deposits refused while a removed pool holds vault money. */
  waiting: { sessions: number; pool: string; why: number } | null; recovering: boolean;
  legs: Leg[];
  /** navNow + the exits on the way: what the vault is worth now at the last closes. */
  nav: bigint;
  /** The share of `nav` exposed to the stocks (Σ legs; 1 = moves like the stock). */
  exposure: number;
  /** The chain's clock at the read, and the browser's then (seconds). */
  now: number; readAt: number;
  /** Why nothing may be sent to this address (not listed by its pool, another chain, another stock), or null. */
  problem: string | null;
};

const rdv = (v: Address, abi: any, functionName: string, args: unknown[] = []) => pc.readContract({ address: v, abi, functionName, args } as any) as Promise<any>;
const big = (x: any) => BigInt(x ?? 0);
/** The contract error behind a failed call (viem decodes it with the ABI it was given): its name and arguments. */
const revertOf = (e: any): { name: string; args: unknown[] } | null => {
  for (let x = e, i = 0; x && i < 10; x = x.cause, i++) if (typeof x?.data?.errorName === "string") return { name: x.data.errorName, args: Array.isArray(x.data.args) ? x.data.args : [] };
  return null;
};
const toDay = (d: any): VDay => ({ depUsdc: big(d.depUsdc), depStock: big(d.depStock), redShares: big(d.redShares), priced: !!d.priced, value: big(d.value), depUsd: big(d.depUsd), sharesOut: big(d.sharesOut),
  usdcOut: big(d.usdcOut), nav: big(d.nav), navHi: big(d.navHi), totalShares: big(d.totalShares), pricedAt: Number(d.pricedAt ?? 0), notBefore: big(d.notBefore ?? d[12]) });
const poolByAddr = (a: string) => ALL_POOLS.find((p) => p.address.toLowerCase() === a.toLowerCase()) ?? null;
/** The side fill of a tier (min(L, S) ÷ its side), from the pool's own tiers. */
const sideFill = (st: St, isLong: boolean) => {
  let L = 0, S = 0;
  for (const t of st.tiers) { const x = t.c * Number(t.held); if (t.isLong) L += x; else S += x; }
  const side = isLong ? L : S;
  return side > 0 ? Math.min(L, S) / side : 0;
};

/** The vault at `address` (stable, or the stock vault of `symbol`), with its money now. Pool states already read can be
 *  passed in (`states`, by pool address) and are reused. Three or four batched requests. */
export async function loadVault(kind: VKind, address: Address, symbol: string | null, states = new Map<string, St>()): Promise<VaultView> {
  const A = kind === "stable" ? stableAbi : stockAbi, r = (fn: string, args: unknown[] = []) => rdv(address, A, fn, args);
  const common = ["admin", "keeper", "desk", "paused", "capUsd", "tradeBoundBps", "exposureSlackBps", "turnoverBps", "usdc", "usdcDecimals", "totalShares", "queuedShares", "pendingUsdc", "pendingStock",
    "owedUsdc", "lastNav", "lastPricedKey", "navNow", "usdcHeld", "ownUsdc", "turnoverRoom", "openKeys", "maxMoveBps", "closeDelaySecs", "minDisputeSecs"];
  const own = kind === "stable" ? ["poolCount", "memberLead", "waiting", "recoveryPending"] : ["perp", "stock", "tier", "valueScale", "stockHeld", "position", "exits"];
  const readAtStart = Date.now() / 1000;
  const [blk, chainId, reqKey, ...vals] = await Promise.all([pc.getBlock({ blockTag: "latest" }), pc.getChainId(),
    r(kind === "stable" ? "requestSession" : "requestDay").then((x: any) => big(x)).catch(() => null), ...[...common, ...own].map((f) => r(f))]);
  const g: Record<string, any> = {}; [...common, ...own].forEach((f, i) => (g[f] = vals[i]));
  const now = Number(blk.timestamp), usdcDec = Number(g.usdcDecimals);
  // the legs: the stock vault's one pool, the stable vault's listed pools
  type Raw = { perp: string; stock: string; tier: number; removed: boolean; den: bigint | null; valueScale: bigint; stockHeld: bigint; pos: any; exits: any[] };
  let raws: Raw[];
  if (kind === "stock") raws = [{ perp: g.perp, stock: g.stock, tier: Number(g.tier), removed: false, den: null, valueScale: big(g.valueScale), stockHeld: big(g.stockHeld), pos: g.position, exits: g.exits }];
  else {
    const infos = await Promise.all([...Array(Number(g.poolCount)).keys()].map((i) => r("poolAt", [BigInt(i)])));
    const per = await Promise.all(infos.map(async (pi: any) => {
      const [pos, held, exits] = await Promise.all([r("position", [pi.perp]), r("stockHeld", [pi.perp]), r("exits", [pi.perp])]);
      return { perp: pi.perp, stock: pi.stock, tier: Number(pi.tier), removed: !!pi.removed, den: big(pi.den), valueScale: big(pi.valueScale), stockHeld: big(held), pos, exits } as Raw;
    }));
    raws = per;
  }
  // the pools' states (tiers, last close, funding) and, for the stock vault, its stock's decimals and whether its pool lists it
  const [states2, dec, listed] = await Promise.all([
    Promise.all(raws.map(async (x) => { const p = poolByAddr(x.perp); if (!p) return null; const k = p.address.toLowerCase(); if (!states.has(k)) states.set(k, await loadState(p)); return states.get(k)!; })),
    kind === "stock" ? (pc.readContract({ address: raws[0].stock as Address, abi: decimalsAbi, functionName: "decimals" }) as Promise<number>) : Promise.resolve(8),
    Promise.all(raws.map((x) => (x.removed ? Promise.resolve(true) : pc.readContract({ address: x.perp as Address, abi: perpAbi, functionName: "isVault", args: [address] }).then((b) => !!b).catch(() => false)))),
  ]);
  const legs: Leg[] = await Promise.all(raws.map(async (x, i) => {
    const st = states2[i], pool = st?.pool ?? poolByAddr(x.perp), t = st?.tiers[x.tier];
    const den = x.den ?? x.valueScale * 10n ** BigInt(dec);
    const exits: PExit[] = (x.exits ?? []).map((e: any) => ({ day: Number(e.day), red: big(e.red), redGen: Number(e.redGen), exempt: !!e.exempt }));
    let exiting = 0n;
    for (const e of exits) {
      if (!pool || !t) continue;
      const f = await fillDay(pool, e.day).catch(() => null);
      if (f?.filled) { const b: any = await pc.readContract({ address: pool.address as Address, abi: perpAbi, functionName: "batch", args: [BigInt(f.ep.day), x.tier, e.exempt ? 1 : 0] }).catch(() => null);
        if (b && Number(b[4]) === e.redGen && big(b[2]) > 0n) exiting += (e.red * big(b[3])) / big(b[2]); }
      else if (e.redGen === t.gen && t.shares > 0n) exiting += (e.red * t.held) / t.shares;
    }
    const matched = st && t ? sideFill(st, t.isLong) : 0, lev = t ? (t.isLong ? 1 + t.c * matched : 1 - t.c * matched) : 1;
    const V = st?.lastValue ?? 0n, tokLo = big(x.pos?.tokLo ?? x.pos?.[0]), tokHi = big(x.pos?.tokHi ?? x.pos?.[1]), unfilled = big(x.pos?.unfilled ?? x.pos?.[2]);
    // the stock vault's loose stock less members' deposits waiting (theirs until their close); the stable vault's all its own
    const loose = kind === "stock" ? (x.stockHeld > big(g.pendingStock) ? x.stockHeld - big(g.pendingStock) : 0n) : x.stockHeld;
    const usd = (tok: bigint) => usdOf(tok, V, usdcDec, den);
    const posUsd = x.removed ? 0n : usd(tokLo + unfilled + exiting);
    const expUsd = x.removed ? 0 : usdNum(usdcDec, usd(loose + unfilled + exiting)) + usdNum(usdcDec, usd(tokLo)) * lev;
    return { pool, perp: x.perp, stock: x.stock, tier: x.tier, removed: x.removed, den, st, stockHeld: x.stockHeld, tokLo, tokHi, unfilled, exits, exiting, matched, lev, posUsd, expUsd };
  }));
  // a close the guard holds: the vault's own close, simulated, says why (CloseHeld); only while something waits for one
  const openKeys: bigint[] = (g.openKeys ?? []).map(big);
  let hold: Hold | null = null;
  if (openKeys.length) {
    // (with a `from`, viem sends it as its own eth_call: in a Multicall3 batch the revert data would come back wrapped)
    try { await pc.simulateContract({ address, abi: A, functionName: kind === "stable" ? "closeSession" : "closeDay", args: [], account: "0x000000000000000000000000000000000000dEaD" } as any); }
    catch (e) {
      const r = revertOf(e);
      if (r?.name === "CloseHeld" && Array.isArray(r.args)) hold = { pool: String(r.args[0]), reason: Number(r.args[1]), value: big(r.args[2]), until: Number(r.args[3]) };
    }
  }
  const recKey = reqKey == null ? null : openKeys.includes(reqKey) || openKeys.length < MAX_OPEN ? reqKey : openKeys.reduce((a, b) => (b > a ? b : a), 0n);
  const w = g.waiting;
  const navNow = big(g.navNow), nav = navNow + legs.reduce((s, l) => s + (l.removed ? 0n : usdOf(l.exiting, l.st?.lastValue ?? 0n, usdcDec, l.den)), 0n);
  const navUsd = usdNum(usdcDec, nav), expUsd = legs.reduce((s, l) => s + l.expUsd, 0);
  // what this page may send to: our chain; a stock vault on the pool and stock this build names for `symbol`; listed by its pools
  const want = kind === "stock" ? POOLS.find((p) => p.symbol === symbol) ?? null : null;
  const problem = chainId !== EVM.chainId ? `this page expects chain ${EVM.chainId} but its RPC answers for chain ${chainId}`
    : kind === "stock" && (!want || want.address.toLowerCase() !== String(g.perp).toLowerCase() || want.token.toLowerCase() !== String(g.stock).toLowerCase()) ? "this stock vault is not on the pool this page shows"
    : health.usdc && String(g.usdc).toLowerCase() !== health.usdc.toLowerCase() ? "this vault does not take the site's USDC"
    : listed.some((b) => !b) ? "a pool does not list this vault" : null;
  return {
    kind, address, symbol, admin: g.admin, keeper: g.keeper, desk: g.desk, paused: !!g.paused, capUsd: big(g.capUsd), tradeBoundBps: Number(g.tradeBoundBps), exposureSlackBps: Number(g.exposureSlackBps),
    turnoverBps: Number(g.turnoverBps), usdc: g.usdc, usdcDecimals: usdcDec, totalShares: big(g.totalShares), queuedShares: big(g.queuedShares), pendingUsdc: big(g.pendingUsdc), pendingStock: big(g.pendingStock),
    owedUsdc: big(g.owedUsdc), lastNav: big(g.lastNav), lastPricedKey: big(g.lastPricedKey), navNow, usdcHeld: big(g.usdcHeld), ownUsdc: big(g.ownUsdc), turnoverRoom: big(g.turnoverRoom), openKeys,
    reqKey, recKey, joined: recKey != null && reqKey != null && recKey !== reqKey,
    maxMoveBps: Number(g.maxMoveBps ?? 0), closeDelaySecs: Number(g.closeDelaySecs ?? 0), minDisputeSecs: Number(g.minDisputeSecs ?? 0), hold,
    waiting: kind === "stable" && w ? { sessions: Number(w[0] ?? w.sessions ?? 0), pool: String(w[1] ?? w.pool ?? ""), why: Number(w[2] ?? w.why ?? 0) } : null, recovering: kind === "stable" && g.recoveryPending === true, memberLead: kind === "stable" ? Number(g.memberLead) : (states2[0]?.userLead ?? 0), legs, nav,
    exposure: navUsd > 0 ? expUsd / navUsd : 0, now, readAt: readAtStart, problem,
  };
}

/** Every vault /api/health names (the stable vault, then the stock vaults in the pools' order), read side by side with
 *  shared pool states. A vault that fails to read is left out (null in its place). */
export async function loadAllVaults(states = new Map<string, St>()): Promise<{ stable: VaultView | null; stock: Map<string, VaultView | null> }> {
  const S = health.vaults.stable, stocks = POOLS.map((p) => ({ p, a: vaultAddr(p.symbol) })).filter((x) => x.a);
  await Promise.all(POOLS.map(async (p) => { const k = p.address.toLowerCase(); if (!states.has(k)) states.set(k, await loadState(p)); }));
  const [stable, ...sv] = await Promise.all([S ? loadVault("stable", S as Address, null, states).catch(() => null) : null, ...stocks.map((x) => loadVault("stock", x.a as Address, x.p.symbol, states).catch(() => null))]);
  return { stable, stock: new Map(stocks.map((x, i) => [x.p.symbol, sv[i]])) };
}

// ---------------------------------------------------------------- the vault's closes, from the chain
export type FirstClose = { nav: bigint; totalSharesBefore: bigint };
/** One close of the vault: its key (stable vault: the session's cutoff; stock vault: the perp day), its NAV and shares
 *  before it (what a share was paid there), the deposits it priced (USD) and the USDC it owed to withdrawals. */
export type VClose = { key: bigint; nav: bigint; totalSharesBefore: bigint; inn: bigint; out: bigint };
/** Each key's `day` as read (keys up to the last priced key never change again: a request always goes to a later
 *  close), per vault. */
const dayCache = new Map<string, Map<bigint, VDay | null>>();
/** Every close of the vault, oldest first, from the contract's own records (no index needed): each priced key's `day`
 *  holds its close (`pricedAt`), the NAV and shares before it, and what it priced. The candidate keys are a stock vault's
 *  perp days and the stable vault's sessions (the cutoffs of its first pool's days: the pools share one calendar), up to
 *  the last priced key, 600 at most; each read once, in one batched request. */
export async function vaultCloses(v: VaultView): Promise<VClose[]> {
  if (v.lastPricedKey === 0n) return [];
  const pool = v.legs.find((l) => !l.removed && l.pool)?.pool ?? null;
  if (!pool) return [];
  const A = v.kind === "stable" ? stableAbi : stockAbi, cache = dayCache.get(v.address) ?? new Map<bigint, VDay | null>();
  dayCache.set(v.address, cache);
  let keys: bigint[];
  if (v.kind === "stock") { const n = Number(v.lastPricedKey); keys = [...Array(Math.min(600, n)).keys()].map((i) => BigInt(n - i)).reverse(); }
  else {
    const n = Number(await pc.readContract({ address: pool.address as Address, abi: perpAbi, functionName: "lastSettled" }));
    const ds = [...Array(Math.min(600, n)).keys()].map((i) => n - i).reverse();
    const eps = await Promise.all(ds.map((d) => pc.readContract({ address: pool.address as Address, abi: perpAbi, functionName: "epochs", args: [BigInt(d)] }).catch(() => null)));
    keys = [...new Set(eps.map((e: any) => (e ? BigInt(e[0]) : 0n)).filter((c) => c > 0n && c <= v.lastPricedKey))].sort((a, b) => (a < b ? -1 : 1));
  }
  const want = keys.filter((k) => !cache.has(k));
  const got = await Promise.all(want.map((k) => rdv(v.address, A, "day", [k]).then(toDay)));
  want.forEach((k, i) => cache.set(k, got[i]));
  const by = new Map<bigint, VClose>();
  for (const k of keys) {
    const d = cache.get(k); if (!d?.priced) continue;
    const at = BigInt(d.pricedAt), c = by.get(at) ?? { key: at, nav: d.nav, totalSharesBefore: d.totalShares, inn: 0n, out: 0n };
    c.inn += d.depUsd; c.out += d.redShares > 0n ? d.usdcOut : 0n; by.set(at, c);
  }
  return [...by.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
}
const firstKey = (v: VaultView) => `sharepot.vault.first.${EVM.chainId}.${v.address.toLowerCase()}`;
/** The vault's first close (a share's unit, see unitOf), from vaultCloses; kept in this browser once found (a first
 *  close never changes). null before any close. */
export async function firstClose(v: VaultView): Promise<FirstClose | null> {
  try { const c = JSON.parse(localStorage.getItem(firstKey(v)) ?? "null"); if (c && /^\d+$/.test(c.nav) && /^\d+$/.test(c.ts)) return { nav: BigInt(c.nav), totalSharesBefore: BigInt(c.ts) }; } catch {}
  const c = (await vaultCloses(v))[0];
  if (!c) return null;
  try { localStorage.setItem(firstKey(v), JSON.stringify({ nav: c.nav.toString(), ts: c.totalSharesBefore.toString() })); } catch {}
  return { nav: c.nav, totalSharesBefore: c.totalSharesBefore };
}

// ---------------------------------------------------------------- keys and their closes
/** A key's close: the stable vault's key is the session's cutoff itself; the stock vault's is a perp day of its pool,
 *  followed through skipped days (`ep`). */
export type KeyClose = { cutoff: number; ep: Ep | null };
const keyCache = new Map<string, KeyClose>();
export async function closeOfKey(v: VaultView, key: bigint): Promise<KeyClose> {
  if (v.kind === "stable") return { cutoff: Number(key), ep: null };
  const pool = v.legs[0]?.pool, ck = `${v.address}:${key}`;
  if (!pool) return { cutoff: 0, ep: null };
  const c = keyCache.get(ck); if (c && c.ep?.state === SETTLED) return c;
  const f = await fillDay(pool, Number(key));
  const r = { cutoff: f.ep.cutoff, ep: f.ep }; keyCache.set(ck, r);
  return r;
}

// ---------------------------------------------------------------- a member
export type MemberView = {
  /** Shares now, counting a deposit already priced but not booked yet (booked by the member's next call or Sync). */
  shares: bigint;
  /** USDC to claim, counting a withdrawal already priced but not booked. */
  owed: bigint;
  /** A deposit / withdrawal waiting for its close (null when none, or already priced); `due`: the close it is really
   *  priced at, at the earliest (its key, or a later one when it joined a key others had joined: `dueKey`). */
  dep: { key: bigint; due: bigint; usdc: bigint; stock: bigint } | null;
  red: { key: bigint; due: bigint; shares: bigint } | null;
  /** A priced request the contract still has to book into the member's record (Sync does it; any request or claim too). */
  unbooked: boolean;
  usdcBal: bigint; usdcAllow: bigint; stockBal: bigint; stockAllow: bigint;
};
export async function loadMember(v: VaultView, who: Address): Promise<MemberView> {
  const A = v.kind === "stable" ? stableAbi : stockAbi, stock = v.kind === "stock" ? (v.legs[0]?.stock as Address) : null;
  const [m, ub, ua, sb, sa] = await Promise.all([
    rdv(v.address, A, "member", [who]),
    pc.readContract({ address: v.usdc as Address, abi: erc20, functionName: "balanceOf", args: [who] }) as Promise<bigint>,
    pc.readContract({ address: v.usdc as Address, abi: erc20, functionName: "allowance", args: [who, v.address] }) as Promise<bigint>,
    stock ? (pc.readContract({ address: stock, abi: erc20, functionName: "balanceOf", args: [who] }) as Promise<bigint>) : 0n,
    stock ? (pc.readContract({ address: stock, abi: erc20, functionName: "allowance", args: [who, v.address] }) as Promise<bigint>) : 0n,
  ]);
  const depKey = big(m.depKey), redKey = big(m.redKey);
  const [dd, rd] = await Promise.all([depKey ? rdv(v.address, A, "day", [depKey]).then(toDay) : null, redKey ? rdv(v.address, A, "day", [redKey]).then(toDay) : null]);
  let shares = big(m.shares), owed = big(m.owedUsdc), unbooked = false, dep: MemberView["dep"] = null, red: MemberView["red"] = null;
  if (depKey) {
    if (dd?.priced) {   // VaultBase._book: (depUsdc + usd(depStock at the close's value)) × sharesOut ÷ depUsd
      const l = v.legs[0], mu = big(m.depUsdc) + (l ? usdOf(big(m.depStock), dd.value, v.usdcDecimals, l.den) : 0n);
      if (dd.depUsd > 0n) shares += (mu * dd.sharesOut) / dd.depUsd;
      unbooked = true;
    } else dep = { key: depKey, due: dueKey(depKey, dd), usdc: big(m.depUsdc), stock: big(m.depStock) };
  }
  if (redKey) {
    if (rd?.priced) { if (rd.redShares > 0n) owed += (big(m.redShares) * rd.usdcOut) / rd.redShares; unbooked = true; }
    else red = { key: redKey, due: dueKey(redKey, rd), shares: big(m.redShares) };
  }
  return { shares, owed, dep, red, unbooked, usdcBal: ub, usdcAllow: ua, stockBal: sb as bigint, stockAllow: sa as bigint };
}

// ---------------------------------------------------------------- the keeper's plan (GET /api/vault-plan)
export type PlanAction = "stay-out" | "wait" | "enter" | "top-up" | "hold" | "reduce" | "exit";
export type PlanVault = { vault: string; inPool: bigint; action: PlanAction; amount: bigint; reason: string; navUsd: bigint | null; exposure: number | null };
export type PoolPlan = {
  symbol: string; pool: string; day: number; value: bigint;
  /** This pool's user deadline and bell, and whether the vaults' orders for it are placed (the keeper writes them per pool). */
  userCutoff: number | null; cutoff: number | null; final: boolean;
  others: { long: bigint; short: bigint }; streak: { long: number; short: number };
  forecast: { long: bigint; short: bigint; matchedLong: number; matchedShort: number; fundingBpsPerDay: number; payer: "long" | "short" | "none" } | null;
  stock: PlanVault | null; stable: PlanVault | null;
};
export type Plan = { at: number; final: boolean; userCutoff: number; cutoff: number; pools: PoolPlan[]; stable: { vault: string; navUsd: bigint | null; exposure: number | null; turnoverRoom: bigint | null; reason: string } | null };
const ACTIONS = new Set(["stay-out", "wait", "enter", "top-up", "hold", "reduce", "exit"]);
const raw = (x: unknown) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? BigInt(x) : typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : null);
const fin = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const reason = (x: unknown) => (typeof x === "string" ? x.slice(0, 300) : "");
const planVault = (x: any): PlanVault | null => {
  if (!x || typeof x !== "object" || !ACTIONS.has(x.action)) return null;
  const inPool = raw(x.inPool), amount = raw(x.amount);
  if (inPool == null || amount == null) return null;
  return { vault: hex(x.vault, 40) ? x.vault : "", inPool, action: x.action, amount, reason: reason(x.reason), navUsd: raw(x.navUsd), exposure: fin(x.exposure) };
};
const poolPlan = (x: any): PoolPlan | null => {
  if (!x || typeof x !== "object" || !hex(x.pool, 40) || !Number.isSafeInteger(x.day)) return null;
  const f = x.forecast, long = raw(f?.long), short = raw(f?.short), ml = fin(f?.matchedLong), ms = fin(f?.matchedShort), fb = fin(f?.fundingBpsPerDay);
  return { symbol: typeof x.symbol === "string" ? x.symbol.slice(0, 8) : "", pool: x.pool, day: x.day, value: raw(x.value) ?? 0n,
    userCutoff: Number.isSafeInteger(x.userCutoff) ? x.userCutoff : null, cutoff: Number.isSafeInteger(x.cutoff) ? x.cutoff : null, final: x.final === true,
    others: { long: raw(x.others?.long) ?? 0n, short: raw(x.others?.short) ?? 0n }, streak: { long: Number(x.streak?.long) || 0, short: Number(x.streak?.short) || 0 },
    forecast: long != null && short != null && ml != null && ms != null && fb != null ? { long, short, matchedLong: ml, matchedShort: ms, fundingBpsPerDay: fb, payer: f.payer === "long" || f.payer === "short" ? f.payer : "none" } : null,
    stock: planVault(x.stock), stable: planVault(x.stable) };
};
let planCache: { at: number; plan: Plan | null } | null = null;
/** The keeper's plan for the open close, checked field by field; null when there is none (the server answers null when
 *  it is missing or too old) or it is malformed. Read at most every 20 s by the pages of one tab. */
export async function fetchPlan(): Promise<Plan | null> {
  if (planCache && Date.now() - planCache.at < 20_000) return planCache.plan;
  let j: any = null;
  try { const r = await fetch("/api/vault-plan", { headers: { accept: "application/json" }, cache: "no-store" }); if (r.ok) j = await r.json(); } catch {}
  let plan: Plan | null = null;
  if (j && typeof j === "object" && [j.at, j.userCutoff, j.cutoff].every((x) => Number.isSafeInteger(x))) {
    const s = j.stable;
    plan = { at: j.at, final: j.final === true, userCutoff: j.userCutoff, cutoff: j.cutoff, pools: (Array.isArray(j.pools) ? j.pools : []).map(poolPlan).filter((p: PoolPlan | null): p is PoolPlan => !!p),
      stable: s && typeof s === "object" ? { vault: hex(s.vault, 40) ? s.vault : "", navUsd: raw(s.navUsd), exposure: fin(s.exposure), turnoverRoom: raw(s.turnoverRoom), reason: reason(s.reason) } : null };
  }
  planCache = { at: Date.now(), plan };
  return plan;
}
export const planOfPool = (plan: Plan | null, pool: string) => plan?.pools.find((p) => p.pool.toLowerCase() === pool.toLowerCase()) ?? null;

/** The formulas of the forecast (INTERFACE.md): each side's matched part and the funding per day, in bps. */
export const forecastOf = (L: number, S: number, fundingBps: number) => ({
  matchedLong: L > 0 ? Math.min(1, S / L) : 0, matchedShort: S > 0 ? Math.min(1, L / S) : 0,
  fundingBpsPerDay: L + S > 0 ? (fundingBps * Math.abs(L - S)) / (L + S) : 0, payer: (L > S ? "long" : S > L ? "short" : "none") as "long" | "short" | "none",
});

// ---------------------------------------------------------------- the vault's own events (GET /api/vault-events)
export type VEvent = { ev: string; ts: number; tx: string; a: Record<string, unknown> };
export type VEvents = { rows: VEvent[]; first: { nav: bigint; totalSharesBefore: bigint } | null };
/** One vault's own events from the site's index, newest first (`v` = "stable" or a stock's symbol), and its first
 *  close (`firstClose` when the site sends it, else the oldest `Closed` row: right while the list is not cut short);
 *  null when the site cannot say. Rows that are not well formed are dropped. */
export async function fetchVaultEvents(v: string): Promise<VEvents | null> {
  try {
    const r = await fetch(`/api/vault-events?v=${encodeURIComponent(v)}`, { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const j = await r.json();
    if (!Array.isArray(j?.rows)) return null;
    const rows: VEvent[] = j.rows.filter((x: any) => x && typeof x.ev === "string" && Number.isFinite(x.ts) && hex(x.tx, 64) && x.a && typeof x.a === "object").map((x: any) => ({ ev: x.ev, ts: Number(x.ts), tx: x.tx, a: x.a }));
    const fc = j.firstClose && typeof j.firstClose === "object" ? j.firstClose : null, oldest = rows.filter((x) => x.ev === "Closed").sort((a, b) => a.ts - b.ts)[0];
    const firstOf = (a: any) => (raw(a?.nav) != null && raw(a?.totalSharesBefore) != null ? { nav: raw(a.nav)!, totalSharesBefore: raw(a.totalSharesBefore)! } : null);
    // the site lists the newest 300 rows: a full list may have lost the first close, so it counts only from a shorter one
    return { rows, first: fc ? firstOf(fc) : oldest && j.truncated !== true && rows.length < 300 ? firstOf(oldest.a) : null };
  } catch { return null; }
}

/** A decimal-string field of an event (raw units), 0n when missing or malformed. */
export const evRaw = (a: Record<string, unknown>, k: string) => raw(a[k]) ?? 0n;
/** A signed decimal-string field (the keeper's history: price and funding parts can be negative). */
export const signedRaw = (x: unknown) => (typeof x === "string" && /^-?\d{1,40}$/.test(x) ? BigInt(x) : typeof x === "number" && Number.isSafeInteger(x) ? BigInt(x) : null);
