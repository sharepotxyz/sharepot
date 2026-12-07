// SharePot Perp (the Base site): what every page shares — the strings, the formatting, the pools (one per stock, the
// one shown picked with ?s=), the chain reads and the pool arithmetic. The pages are perp.ts (the pool), perp-history.ts, perp-me.ts, perp-faucet.ts and perp-docs.ts; the top bar, the wallet
// and the footer are perp-shell.ts. Strings live in perp-i18n/ (English and Traditional Chinese so far; other
// languages fall back to English).
import { createPublicClient, http, parseAbiItem, type Address } from "viem";
import perpAbiJson from "../../evm/abi/SharePotPerp.json";
import { EVM, PERP, type PerpPool } from "./config";
import { LANG, LANGS } from "./i18n";
import en from "./perp-i18n/en.json";
import zhTW from "./perp-i18n/zh-TW.json";

// ---------------------------------------------------------------- language
const DICTS: Record<string, Record<string, string>> = { en, "zh-TW": zhTW };
/** The languages this site is written in (the other SharePot sites have more; offering them here showed English). */
export const PLANGS = LANGS.filter(([k]) => k in DICTS);
const known = (l: string | null | undefined) => (l && PLANGS.some(([k]) => k === l) ? l : null);
const cookieLang = document.cookie.match(/(?:^|;\s*)sp_lang=([\w-]+)/)?.[1];
const navLang = /^zh-(tw|hk|mo|hant)/i.test(navigator.language) ? "zh-TW" : null;
export const PL = known(new URLSearchParams(location.search).get("lang")) ?? known(cookieLang) ?? (LANG !== "en" ? LANG : null) ?? navLang ?? "en";
const dict: Record<string, string> = { ...en, ...(DICTS[PL] ?? {}) };
/** The string for `key` with {slots} filled; strings are ours and may carry markup, slot values are the caller's to escape. */
export const pt = (key: string, vars?: Record<string, string | number>) => { const s = dict[key] ?? key; return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s; };
export const LOCALE = PL === "en" ? "en-GB" : PL;
document.documentElement.lang = PL;

// ---------------------------------------------------------------- formatting
export const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const H23 = { hourCycle: "h23" } as const;
/** "Tue 17 Nov, 05:00 GMT+8": the viewer's own clock, zone named */
// zh-TW writes the zone as "[GMT+1]": the brackets go
export const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset", ...H23 }).replace(/\[(GMT[^\]]*)\]/, "$1");
/** "Fri 13 Nov": a New York session date, printed as that date (not shifted into the viewer's zone) */
export const fmtDate = (ts: number) => new Date(ts * 1000).toLocaleDateString(LOCALE, { weekday: "short", day: "numeric", month: "short", timeZone: "America/New_York" });
export const left = (ts: number, now: number) => { const s = ts - now; if (s <= 0) return pt("time.now"); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.max(1, Math.floor((s % 3600) / 60)); return d > 0 ? pt("time.dh", { d, h }) : h > 0 ? pt("time.hm", { h, m }) : pt("time.m", { m }); };
export const usd = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const pct = (f: number, dp = 1) => (f * 100).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }) + "%";
/** signed percentage: "+1.23%" / "−0.40%" */
export const spct = (f: number, dp = 2) => (f > 0 ? "+" : f < 0 ? "−" : "") + pct(Math.abs(f), dp);
export const DEC = 8, ONE = 10n ** BigInt(DEC);
export const tok = (raw: bigint, dp = 4) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: dp });
/** "12.5" → raw units, exact (no float); null if not a positive amount with ≤ 8 decimals */
/** A positive amount written with digits and at most one dot; anything else (a comma included: "10,5" is 10.5 in much of
 *  the world and 105 in the rest, and a wrong guess sends ten times the amount; "1e3", "-5", "abc") is null. */
export function parseAmount(s: string): bigint | null {
  const m = s.trim().match(/^(\d*)(?:\.(\d{0,8}))?$/);   // more than 8 decimals is refused, not cut silently
  if (!m || (!m[1] && !m[2])) return null;
  const v = BigInt(m[1] || "0") * ONE + BigInt((m[2] ?? "").padEnd(DEC, "0") || "0");
  return v > 0n ? v : null;
}
/** The smallest amount the site sends (the contract takes any amount > 0): below it the 0.1 % fee rounds to nothing and
 *  the entry is dust. */
export const MIN_AMOUNT = ONE / 100n;
/** Why an amount typed into a box cannot be sent, as a string key (ord.badAmt / ord.amtDecimals / ord.amtMin), or null. */
export function amountProblem(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (!/^\d*(\.\d*)?$/.test(t) || t === ".") return "ord.badAmt";   // a comma, a sign, a letter, an exponent
  const [i, f = ""] = t.split("."), v = parseAmount(`${i}.${f.slice(0, DEC)}`);   // too small says so first, whatever its digits
  if (!v || v < MIN_AMOUNT) return "ord.amtMin";
  return f.length > DEC ? "ord.amtDecimals" : null;
}
export const hex = (s: unknown, n: number) => typeof s === "string" && new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s);
export const short = (a: string) => a.slice(0, 6) + "…" + a.slice(-4);
/** Explorer links: only a well-formed hash or address ever goes into an href. */
export const txLink = (h: string, label = pt("tx")) => (hex(h, 64) && EVM.explorer ? ` <a href="${esc(EVM.explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">${esc(label)}</a>` : "");
export const addrLink = (a: string, label = short(a), explorer = EVM.explorer) => (hex(a, 40) && explorer ? `<a class="mono" href="${esc(explorer)}/address/${esc(a)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label));
/** The name of the contract's own error behind `e` (viem decodes it from the ABI it was called with), or null. */
export const errName = (e: any): string | null => {
  for (let x = e, i = 0; x && i < 10; x = x.cause, i++) { const n = x?.data?.errorName; if (typeof n === "string" && /^\w{1,40}$/.test(n) && n !== "Error" && n !== "Panic") return n; }
  return null;
};
/** An error in the page's language when there are words for the contract's error (perr.<Name>), else viem's short
 *  message, one line. */
export const errText = (e: any) => {
  const n = errName(e);
  if (n && dict[`perr.${n}`]) return pt(`perr.${n}`);
  return String(e?.shortMessage ?? e?.details ?? e?.message ?? e).split("\n")[0].slice(0, 200);
};
/** GET /api/… on this site; throws on a non-2xx answer. */
export async function api<T = any>(path: string): Promise<T> {
  const r = await fetch("/api" + path, { headers: { accept: "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as any).error ?? `HTTP ${r.status}`);
  return j as T;
}

// ---------------------------------------------------------------- pools
/** One live pool per stock (config.ts PERP.pools, from chains.json), in the order the site shows them. */
export type Pool = PerpPool;
export const POOLS: Pool[] = PERP.pools.filter((p) => !p.retired);
/** The retired pools (the v1 pools, from before the vaults): their holders exit and withdraw there, nobody enters. */
export const RETIRED: Pool[] = PERP.pools.filter((p) => p.retired);
/** The demo replay pools (config.ts PERP.replays, server/evm/replay.mjs): a tab of their own, labelled as a demo
 *  everywhere, never among POOLS (the texts, the wallet's balances, the faucet, the vaults). */
export const DEMO_POOLS: Pool[] = PERP.replays;
/** Every pool the site shows: the live ones, the retired ones, then the demo ones (My activity, ?pool=<address>, the docs). */
export const ALL_POOLS: Pool[] = [...POOLS, ...RETIRED, ...DEMO_POOLS];
/** The pools with a tab: the live ones, then the demo ones. */
const tabPools = () => [...POOLS, ...DEMO_POOLS];
const poolOf = (x: any, retired: boolean): Pool | null => x && hex(x.pool, 40) && hex(x.token, 40) && /^[A-Z]{1,6}$/.test(x.symbol ?? "") && /^[A-Za-z]{1,8}$/.test(x.tokenSymbol ?? "")
  ? { symbol: x.symbol, tokenSymbol: x.tokenSymbol, address: x.pool, token: x.token, retired: retired || x.retired === true } : null;
/** The site's word on which pools are live (/api/health `pools`) and which are retired (`retiredPools`; an entry of
 *  `pools` marked `retired` counts as retired too), applied in place: a pool the build knows keeps its object (pages
 *  hold it), a new one is added. Ignored unless at least one live pool is listed. True when anything changed. */
export function applyPoolLists(live: unknown, retired: unknown): boolean {
  const isDemo = (p: Pool) => DEMO_POOLS.some((d) => d.address.toLowerCase() === p.address.toLowerCase());   // never a live or retired pool
  const L = (Array.isArray(live) ? live : []).map((x) => poolOf(x, false)).filter((p): p is Pool => !!p && !isDemo(p));
  const Rt = [...L.filter((p) => p.retired), ...(Array.isArray(retired) ? retired : []).map((x) => poolOf(x, true)).filter((p): p is Pool => !!p && !isDemo(p))];
  const Lv = L.filter((p) => !p.retired);
  if (!Lv.length) return false;
  const known = new Map(ALL_POOLS.map((p) => [p.address.toLowerCase(), p] as [string, Pool]));
  const seen = new Set<string>();
  const take = (p: Pool) => { const k = p.address.toLowerCase(); if (seen.has(k)) return null; seen.add(k); const o = known.get(k); if (!o) return p; o.retired = p.retired; return o; };
  const nl = Lv.map(take).filter((p): p is Pool => !!p), nr = Rt.map(take).filter((p): p is Pool => !!p);
  const same = (a: Pool[], b: Pool[]) => a.length === b.length && a.every((p, i) => p === b[i]);
  if (same(POOLS, nl) && same(RETIRED, nr)) return false;
  POOLS.splice(0, POOLS.length, ...nl); RETIRED.splice(0, RETIRED.length, ...nr); ALL_POOLS.splice(0, ALL_POOLS.length, ...nl, ...nr, ...DEMO_POOLS);
  return true;
}
/** "NVDA", "NVDA (old pool)" for a retired one, the demo pool's name ("NVDA replay (demo)") for a demo one. */
export const poolLabel = (p: Pool) => (p.demo ? p.demo.name : p.retired ? pt("pool.old", { sym: p.symbol }) : p.symbol);
const NAMES: Record<string, string> = { NVDA: "NVIDIA", TSLA: "Tesla", META: "Meta" };
/** "5 min" / "30 s" / "24 h": a duration as the demo pool's texts (and the dispute window) give it. */
export const durText = (secs: number) => (secs % 3600 === 0 ? pt("demo.hrs", { n: secs / 3600 }) : secs % 60 ? pt("demo.secs", { n: secs }) : pt("demo.mins", { n: secs / 60 }));
/** How long after its first request a demo day closes. */
export const demoDay = (d: { daySecs: number }) => durText(d.daySecs);
/** The company's name ("Tesla"); the symbol for a stock not listed here; a demo pool's "NVDA replay · closes 5 min after a request". */
export const poolName = (p: Pool) => (p.demo ? pt("demo.tabSub", { stock: p.demo.stock, len: demoDay(p.demo) }) : NAMES[p.symbol] ?? p.symbol);
const PICK_KEY = "sharepot.perp.pool";
/** The pool a page shows: ?pool=<address> (any pool, a retired one too: links from My activity), else ?s=<SYMBOL>, else
 *  the one this browser looked at last, else the first. */
export function pickedPool(): Pool | null {
  const q = new URLSearchParams(location.search), addr = (q.get("pool") ?? "").toLowerCase();
  if (addr) { const p = ALL_POOLS.find((x) => x.address.toLowerCase() === addr); if (p) return p; }
  let want = (q.get("s") ?? "").toUpperCase();
  if (!want) try { want = localStorage.getItem(PICK_KEY) ?? ""; } catch {}
  return tabPools().find((p) => p.symbol === want) ?? POOLS[0] ?? tabPools()[0] ?? null;
}
/** Remembers `p` for the next page and puts it in the address bar (?s=), so a copied link opens the same stock. */
export function setPickedPool(p: Pool) {
  try { localStorage.setItem(PICK_KEY, p.symbol); } catch {}
  const u = new URL(location.href); u.searchParams.delete("pool"); u.searchParams.set("s", p.symbol); history.replaceState(null, "", u);
}
// a space between a Latin word and a Chinese one ("TSLA 或 META", not "TSLA或META")
const cjkSpace = (s: string) => s.replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2").replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2");
const listOf = (items: string[], type: "conjunction" | "disjunction") => { try { return cjkSpace(new (Intl as any).ListFormat(LOCALE, { style: "long", type }).format(items) as string); } catch { return items.join(", "); } };
/** "NVDA, TSLA and META" (or "…or META") in the page's language. */
export const symbolList = (type: "conjunction" | "disjunction" = "conjunction") => listOf(POOLS.map((p) => p.symbol), type);
/** "NVDAc, TSLAc and METAc" in the page's language. */
export const tokenList = (type: "conjunction" | "disjunction" = "conjunction") => listOf(POOLS.map((p) => p.tokenSymbol), type);
/** A tab row of the pools (perp.css .pstocks); `extra(p)` adds a line under each symbol (HTML, the caller's to escape).
 *  A demo pool's tab says "Demo" and its day length, never a price (`extra` is the live pools' last close). */
export const poolTabs = (cur: Pool, extra: (p: Pool) => string = () => "") => `<div class="pstocks" role="tablist">${tabPools().map((p) =>
  `<button role="tab" aria-selected="${p === cur}" class="pstock${p === cur ? " on" : ""}${p.demo ? " pdemotab" : ""}" data-pool="${esc(p.symbol)}"><b>${esc(p.demo ? pt("demo.tab") : p.symbol)}</b><small>${esc(poolName(p))}</small>${p.demo ? "" : extra(p)}</button>`).join("")}</div>`;
/** Wires the buttons of poolTabs: `go` gets the pool clicked. */
export const bindPoolTabs = (go: (p: Pool) => void) => document.querySelectorAll<HTMLButtonElement>("button[data-pool]").forEach((b) => (b.onclick = () => { const p = tabPools().find((x) => x.symbol === b.dataset.pool); if (p) { setPickedPool(p); go(p); } }));

// ---------------------------------------------------------------- chain
export const abi = perpAbiJson as any;
// Reads are cheap on the wire but the public RPC counts them: sepolia.base.org answers "25/second request limit
// reached" per call past 25 a second, and a page load asks ~30 (a connected wallet ~70), so the extra ones came back
// after a 0.7 s retry on every load. Every contract read of a round therefore goes out as ONE Multicall3 call (the
// canonical deployment on Base; a deployless one elsewhere, e.g. a local anvil); failed reads still fail one by one.
// And sent as text/plain where the RPC accepts it (sepolia.base.org / mainnet.base.org do): a "simple" request, so the
// browser skips the CORS preflight that otherwise costs one more round trip (~0.23 s from Asia) before the first read.
const BASE_RPC = /(^|\.)base\.org$/.test(new URL(EVM.rpc).hostname);
const MULTICALL3 = [8453, 84532].includes(EVM.chainId) ? "0xcA11bde05977b3631167028862bE2a173976CA11" : null;
const chain = { id: EVM.chainId, name: EVM.name ?? "EVM", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [EVM.rpc] } },
  ...(MULTICALL3 ? { contracts: { multicall3: { address: MULTICALL3 as Address } } } : {}) };
export const pc = createPublicClient({
  chain, batch: { multicall: { batchSize: 16_384, deployless: !MULTICALL3 } },
  transport: http(EVM.rpc, { batch: true, retryCount: 3, retryDelay: 700, ...(BASE_RPC ? { fetchOptions: { headers: { "Content-Type": "text/plain" } } } : {}) }),
});
export const erc20 = [
  parseAbiItem("function balanceOf(address) view returns (uint256)"),
  parseAbiItem("function allowance(address, address) view returns (uint256)"),
  parseAbiItem("function approve(address, uint256) returns (bool)"),
  parseAbiItem("function mint(address to, uint256 amount)"),
  // the test tokens (evm/src/MockStock.sol, also the mock USDC): a mint is capped per call; their errors, decoded
  parseAbiItem("function mintCap() view returns (uint256)"),
  parseAbiItem("error MintTooLarge()"), parseAbiItem("error IsPaused()"), parseAbiItem("error Blocked(address account)"),
  parseAbiItem("error InsufficientBalance()"), parseAbiItem("error InsufficientAllowance()"),
];
export const read = (pool: Pool, functionName: string, args: unknown[] = []) => pc.readContract({ address: pool.address as Address, abi, functionName, args } as any) as Promise<any>;
export const MAXU = 2n ** 256n - 1n;
/** Test-network behaviour (the browser test wallet, the mint button, the "no value" notices) follows the chain the
 *  build talks to, never an env default: a mainnet build that forgot a flag must not ship them. 84532 = Base Sepolia,
 *  31337 = a local anvil. */
export const TESTNET = EVM.chainId === 84532 || EVM.chainId === 31337;
/** Only an https URL ever goes into an href built from configuration. */
export const httpsUrl = (u: string) => (/^https:\/\/[^\s"'<>]+$/.test(u) ? u : "#");
/** Raw units → the exact decimal string (no float on the way, so "Max" never rounds above the balance). */
export const rawToStr = (raw: bigint) => { const w = raw / ONE, f = (raw % ONE).toString().padStart(DEC, "0").replace(/0+$/, ""); return f ? `${w}.${f}` : `${w}`; };
/** Whether this visitor may send transactions, from the site's /api/health (Cloudflare's country for the request).
 *  Until that answer arrives nothing can be sent — fail closed; `blocked` = placed in the United States, where the page
 *  stays readable but every button that sends is off. (It used to be written into the HTML, which kept Cloudflare from
 *  caching the page: every visitor got a different copy.) */
export const geo = { known: false, blocked: false };
/** True when sending is off for this visitor right now: not known yet, or blocked. */
export const noSend = () => !geo.known || geo.blocked;

export type Tier = { i: number; c: number; isLong: boolean; gen: number; held: bigint; shares: bigint };
export type Ep = { day: number; cutoff: number; state: number; proposedAt: number; value: bigint; rolledTo: number };
export const SCHEDULED = 1, PROPOSED = 2, SETTLED = 3, SKIPPED = 4;
export type St = {
  pool: Pool; now: number; lastScheduled: number; lastSettled: number; lastValue: bigint; dispute: number; feeBps: number; fundingBps: number; paused: boolean;
  tiers: Tier[]; hedge: number; treasuryTok: bigint; open: Ep | null; next: Ep | null; settled: Ep | null;
  /** Per tier: tokens waiting to enter at closes not settled yet (everyone's, before fees). Not in `tiers` yet. */
  waiting: bigint[];
  /** Set when this page is not talking to the pool it was built for (wrong chain, or the pool's token is not the one
   *  the page would ask to approve): nothing may be sent then. */
  problem: string | null;
  /** Version 2 pools: requests for a close stop this many seconds before its bell (the gap is the vaults' alone); 0 on
   *  a version 1 (retired) pool. The vaults the pool lists (allowed in that gap), its treasury. */
  userLead: number; vaults: string[]; treasury: string;
  /** Per close not settled yet (day → per tier): tokens waiting to enter (before fees) and the exits asked, in tokens at
   *  today's share value. For the next close forecast (what can still be taken back and what cannot). */
  queue: Map<number, { dep: bigint[]; out: bigint[] }>;
  /** The browser's clock (seconds) when `now` was read: the chain's clock runs ahead or behind by now − readAt. */
  readAt: number;
};
/** An exit: `ready` once its close settled (tokens = what a claim pays); before that, tokens is an estimate at today's
 *  share value. `ep` is the close it fills at (after skipped days), for saying why it is still waiting. */
export type Exit = { day: number; tier: number; ready: boolean; tokens: bigint; cutoff: number; ep: Ep };
export type Mine = { bal: bigint; allowance: bigint; eth: bigint; pos: { tier: number; tokens: bigint; shares: bigint; pending: { day: number; amount: bigint; cutoff: number; ep: Ep }[] }[]; exits: Exit[] };

/** Why an entry ("in") or exit ("out") is still waiting, one line: where its close is between the bell and settling.
 *  `ep` is the close it fills at; `now` and `dispute` come from the same read as `ep`. Empty once it settled. */
export function waitWhy(ep: Ep, dir: "in" | "out", now: number, dispute: number): string {
  if (now < ep.cutoff) return pt(`wait.before.${dir}`);
  if (ep.state === SCHEDULED) return pt("wait.noPrice");
  if (ep.state !== PROPOSED) return "";
  const end = ep.proposedAt + dispute;
  return now < end ? pt(`wait.dispute.${dir}`, { px: usd(Number(ep.value) / 1e8), h: durText(dispute), time: fmtTime(end) }) : pt(`wait.settling.${dir}`);
}

export const epoch = async (pool: Pool, day: number): Promise<Ep> => { const e = await read(pool, "epochs", [BigInt(day)]); return { day, cutoff: Number(e[0]), state: Number(e[1]), proposedAt: Number(e[2]), value: e[3] as bigint, rolledTo: Number(e[5]) }; };
/** The day a request of `day` is (or will be) filled at, following skipped days; `filled` once that day settled. */
export async function fillDay(pool: Pool, day: number): Promise<{ filled: boolean; ep: Ep }> {
  let e = await epoch(pool, day);
  for (let i = 0; e.state === SKIPPED && e.rolledTo && i < 64; i++) e = await epoch(pool, e.rolledTo);
  return { filled: e.state === SETTLED, ep: e };
}

/** One pool's state: two batched requests (one Multicall3 call each). */
export async function loadState(pool: Pool): Promise<St> {
  const rd = (fn: string, args: unknown[] = []) => read(pool, fn, args);
  // Round 1, one batched request: everything that depends on nothing else — including the first 4 tiers (this pool
  // has 4; a read past tierCount fails, and a failed read also makes viem fetch its offchain-lookup chunk — another
  // request — so no more are asked than a pool usually has; a 5th, if a pool ever has one, follows on its own).
  // (a retired pool is a version 1 contract: it has no user lead and no vault list, and asking would fail the read)
  const [blk, lastScheduled, lastSettled, lastValue, openEpoch, dispute, feeBps, fundingBps, paused, treasury, hedge, n, chainId, poolToken, lead, vaults, ...tierRaw] = await Promise.all([
    pc.getBlock({ blockTag: "latest" }), rd("lastScheduled"), rd("lastSettled"), rd("lastValue"), rd("openEpoch"), rd("disputeWindowSecs"),
    rd("feeBps"), rd("fundingBps"), rd("paused"), rd("treasury"), rd("hedgeTier"), rd("tierCount"), pc.getChainId(), rd("token"),
    pool.retired ? 0n : rd("userLeadSecs").catch(() => 0n), pool.retired ? [] : rd("vaults").catch(() => []),
    ...[0, 1, 2, 3].map((i) => rd("tierInfo", [i]).catch(() => null))]);
  const readAt = Date.now() / 1000;
  for (let i = tierRaw.length; i < Number(n); i++) tierRaw.push(await rd("tierInfo", [i]).catch(() => null));
  const problem = chainId !== EVM.chainId ? `this page expects chain ${EVM.chainId} but its RPC answers for chain ${chainId}`
    : String(poolToken).toLowerCase() !== pool.token.toLowerCase() ? "the pool's token is not the one this page was built for" : null;
  const now = Number(blk.timestamp);
  const tiers: Tier[] = tierRaw.slice(0, Number(n)).map((t: any, i) => ({ i, c: Number(t.c), isLong: t.isLong, gen: Number(t.gen), held: t.held, shares: t.shares }));
  if (tiers.length !== Number(n) || tierRaw.slice(0, Number(n)).some((t) => !t)) throw new Error("could not read the pool's tiers");
  const ls = Number(lastSettled), sched = Number(lastScheduled);
  // Round 2: the days around now — the next one to settle too: past its bell it waits for its price, and starting from
  // the open day alone missed it (the page then showed no proposed close and an empty pool) —, the last settled one,
  // the treasury's hedge shares, and what waits to enter at every close not settled yet (both buckets of each tier).
  const from = Math.max(Number(openEpoch), ls + 1), ahead: number[] = [];
  if (ls + 1 < from) ahead.push(ls + 1);
  for (let d = from; d <= Math.min(sched, from + 6); d++) ahead.push(d);
  const waitDays: number[] = []; for (let d = ls + 1; d <= Math.min(sched, from, ls + 8); d++) waitDays.push(d);
  const [eps, settled, tSh, waitRaw] = await Promise.all([Promise.all(ahead.map((d) => epoch(pool, d))), ls ? epoch(pool, ls) : Promise.resolve(null), rd("sharesOf", [treasury, Number(hedge)]),
    Promise.all(waitDays.flatMap((d) => [...Array(Number(n)).keys()].flatMap((i) => [0, 1].map(async (b) => ({ d, i, b: (await rd("batch", [BigInt(d), i, b])) as any })))))]);
  const waiting = [...Array(Number(n))].map(() => 0n), queue = new Map<number, { dep: bigint[]; out: bigint[] }>();
  for (const w of waitRaw) {
    const t = tiers[w.i], dep = (w.b.depIn ?? w.b[0]) as bigint, redIn = (w.b.redIn ?? w.b[2]) as bigint, gen = Number(w.b.gen ?? w.b[4]);
    waiting[w.i] += dep;
    if (!queue.has(w.d)) queue.set(w.d, { dep: tiers.map(() => 0n), out: tiers.map(() => 0n) });
    const q = queue.get(w.d)!; q.dep[w.i] += dep;
    if (redIn > 0n && t && gen === t.gen && t.shares > 0n) q.out[w.i] += (redIn * t.held) / t.shares;   // an exit of an older generation pays nothing
  }
  const h = tiers[Number(hedge)];
  const treasuryTok = h && h.shares > 0n ? ((tSh as bigint) * h.held) / h.shares : 0n;   // = sharesToTokens, from the tier's own books
  let last = settled; for (let d = ls; last && last.state !== SETTLED && d > 1; ) last = await epoch(pool, --d);   // only after a skipped day
  // a demo replay pool moves by a stock's recorded closes: the page's sentences name that stock ("if NVDA falls 10 %"),
  // while its links and requests keep the pool's own symbol and address (the Pool object itself is unchanged)
  const shown = pool.demo ? { ...pool, symbol: pool.demo.stock } : pool;
  return { pool: shown, now, problem, lastScheduled: sched, lastSettled: ls, lastValue, dispute: Number(dispute), feeBps: Number(feeBps), fundingBps: Number(fundingBps), paused, tiers, hedge: Number(hedge), treasuryTok, waiting,
    open: eps.find((e) => e.cutoff > now) ?? null, next: eps.find((e) => e.day === ls + 1) ?? null, settled: last && last.state === SETTLED ? last : null,
    userLead: Number(lead), vaults: (vaults as string[]).filter((a) => hex(a, 40)), treasury: String(treasury), queue, readAt };
}

const exitDaysKey = (pool: Pool, user: string) => `sharepot.perp.exits.${pool.address.toLowerCase()}.${user.toLowerCase()}`;
const rememberedExits = (pool: Pool, user: string): number[] => { try { return JSON.parse(localStorage.getItem(exitDaysKey(pool, user)) ?? "[]").filter((x: unknown) => Number.isInteger(x)); } catch { return []; } };
/** Exits are found by looking at recent days; a day this browser asked for an exit on is always looked at too. */
export const rememberExit = (pool: Pool, user: string, day: number) => { try { localStorage.setItem(exitDaysKey(pool, user), JSON.stringify([...new Set([...rememberedExits(pool, user), day])].slice(-50))); } catch {} };

/** One wallet's side of the pool: balances, each tier's position, entries waiting for their close, exits. Two or three
 *  batched requests: round 1 asks everything at once (exits are looked for on the last two weeks of days, on any day
 *  this browser asked to exit on, and on any the caller found in the index), round 2 which close each request fills
 *  at, round 3 (only with filled exits) what withdrawing them pays. Token amounts of shares come from the tiers' own
 *  books in `st`, the same arithmetic as the contract's sharesToTokens. */
export async function loadMine(st: St, user: Address, extraExitDays: number[] = []): Promise<Mine> {
  const pool = st.pool, P = pool.address as Address, TOKEN = pool.token as Address, rd = (fn: string, args: unknown[] = []) => read(pool, fn, args);
  const days = new Set<number>([...rememberedExits(pool, user), ...extraExitDays]); for (let d = Math.max(1, st.lastSettled - 14); d <= st.lastScheduled; d++) days.add(d);
  const ix = st.tiers.map((t) => t.i);
  const [bal, allowance, eth, shares, pends, reqs] = await Promise.all([
    pc.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [user] }),
    pc.readContract({ address: TOKEN, abi: erc20, functionName: "allowance", args: [user, P] }),
    pc.getBalance({ address: user }),
    Promise.all(ix.map((i) => rd("sharesOf", [user, i]) as Promise<bigint>)),
    Promise.all(ix.map((i) => rd("pendingEntries", [user, i]))),
    Promise.all([...days].flatMap((d) => ix.map(async (i) => ({ d, i, r: await rd("requests", [user, BigInt(d), i]) })))),
  ]);
  const toTok = (i: number, sh: bigint) => { const t = st.tiers[i]; return t && t.shares > 0n ? (sh * t.held) / t.shares : 0n; };
  const exitReqs = reqs.filter((x) => x.r[1] > 0n);
  const need = new Set<number>([...pends.flatMap((p: any) => (p[0] as bigint[]).map(Number)), ...exitReqs.map((x) => x.d)]);
  const fills = new Map<number, { filled: boolean; ep: Ep }>(await Promise.all([...need].map(async (d) => [d, await fillDay(pool, d)] as [number, { filled: boolean; ep: Ep }])));
  const pos = st.tiers.map((t, k) => {
    const p = pends[k] as [bigint[], bigint[]];
    const pending = p[0].map((d, j) => { const f = fills.get(Number(d))!; return { day: Number(d), amount: p[1][j], cutoff: f.ep.cutoff, ep: f.ep, filled: f.filled }; }).filter((x) => x.amount > 0n && !x.filled);
    return { tier: t.i, tokens: toTok(t.i, shares[k]), shares: shares[k], pending };
  });
  const exits: Exit[] = await Promise.all(exitReqs.map(async ({ d, i, r }) => {
    const f = fills.get(d)!; let tokens = 0n;
    if (f.filled) { try { const sim = await pc.simulateContract({ address: P, abi, functionName: "claim", args: [user, BigInt(d), i], account: user } as any); tokens = (sim.result as any)[1]; } catch {} }
    else tokens = toTok(i, r[1] as bigint);   // an estimate at today's share value until its close
    return { day: d, tier: i, ready: f.filled, tokens, cutoff: f.ep.cutoff, ep: f.ep };
  }));
  exits.sort((a, b) => a.day - b.day || a.tier - b.tier);
  return { bal, allowance, eth, pos, exits };
}

// ---------------------------------------------------------------- pool arithmetic (display only; the contract decides)
export const exposures = (tiers: Tier[], add?: { tier: number; amount: bigint }) => {
  let L = 0, S = 0;
  for (const t of tiers) { const x = t.c * (Number(t.held) + (add && add.tier === t.i ? Number(add.amount) : 0)); if (t.isLong) L += x; else S += x; }
  return { L, S, M: Math.min(L, S) };
};
export const fillOf = (t: Tier, e: { L: number; S: number; M: number }) => { const side = t.isLong ? e.L : e.S; return side > 0 ? e.M / side : 0; };
/** Net exposure to the stock: 1 + c·f long, 1 − c·f short (negative = net short). */
export const netLev = (t: Tier, f: number) => (t.isLong ? 1 + t.c * f : 1 - t.c * f);
/** A net exposure said as what it does: "NVDA up 1%: you +2%; down 1%: you −2%" (rather than "2.00x long"). */
export const moveText = (k: number, sym: string) => {
  const x = String(Number(Math.abs(k).toFixed(2)));
  return k > 0.005 ? pt("mv.long", { sym, x }) : k < -0.005 ? pt("mv.short", { sym, x }) : pt("mv.flat", { sym });
};
export const tierKey = (t: { isLong: boolean; c: number }) => `tier.${t.isLong ? "L" : "S"}${t.c}`;
/** Colour class: long green, short red, the value-locked hedge (short, c = 1) in the accent colour. */
export const tierCls = (t: { isLong: boolean; c: number }) => (t.isLong ? "l" : t.c === 1 ? "h" : "s");
export const fundingDaily = (fundingBps: number, e: { L: number; S: number }) => (e.L + e.S > 0 ? (fundingBps / 1e4) * ((e.L - e.S) / (e.L + e.S)) : 0);
export const price = (st: St) => Number(st.lastValue) / 1e8;   // the last settled close, the price shown in dollars
