// SharePot Perp on Solana: the Solana build's stand-in for perp-core.ts (vite.sperp.config.ts resolves every
// "./perp-core" import to this file), with the same exports so the Base site's pages run unchanged: the strings (the
// Base ones with a Solana overlay from sperp-i18n/), the formatting, the pools, the chain reads and the pool arithmetic.
// The formatting and arithmetic are copies of perp-core.ts (kept identical on purpose; change both), except
// amountProblem's words for a negative amount or one that is not a number (black-box 12-03 #10; Base unchanged).
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { LANG, LANGS } from "./i18n";
import en from "./perp-i18n/en.json";
import zhTW from "./perp-i18n/zh-TW.json";
import solEn from "./sperp-i18n/en.json";
import solZhTW from "./sperp-i18n/zh-TW.json";
import { IS_TEST, SPOOLS, SREPLAYS, SYSVAR_CLOCK_PUBKEY, clockOf, connection, dayPda, decodeDay, decodePool, decodePos, explorerAddr, explorerTx, fillingDay, getMany, isB58, posPda, type RDay, type SPool } from "./sperp-chain";

// ---------------------------------------------------------------- language
const DICTS: Record<string, Record<string, string>> = { en: { ...en, ...solEn }, "zh-TW": { ...zhTW, ...solZhTW } };
export const PLANGS = LANGS.filter(([k]) => k in DICTS);
const known = (l: string | null | undefined) => (l && PLANGS.some(([k]) => k === l) ? l : null);
const cookieLang = document.cookie.match(/(?:^|;\s*)sp_lang=([\w-]+)/)?.[1];
const navLang = /^zh-(tw|hk|mo|hant)/i.test(navigator.language) ? "zh-TW" : null;
export const PL = known(new URLSearchParams(location.search).get("lang")) ?? known(cookieLang) ?? (LANG !== "en" ? LANG : null) ?? navLang ?? "en";
const dict: Record<string, string> = { ...DICTS.en, ...(DICTS[PL] ?? {}) };
export const pt = (key: string, vars?: Record<string, string | number>) => { const s = dict[key] ?? key; return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s; };
export const LOCALE = PL === "en" ? "en-GB" : PL;
document.documentElement.lang = PL;

// ---------------------------------------------------------------- formatting (as perp-core.ts)
export const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const H23 = { hourCycle: "h23" } as const;
export const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString(LOCALE, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset", ...H23 }).replace(/\[(GMT[^\]]*)\]/, "$1");
export const fmtDate = (ts: number) => new Date(ts * 1000).toLocaleDateString(LOCALE, { weekday: "short", day: "numeric", month: "short", timeZone: "America/New_York" });
export const left = (ts: number, now: number) => { const s = ts - now; if (s <= 0) return pt("time.now"); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.max(1, Math.floor((s % 3600) / 60)); return d > 0 ? pt("time.dh", { d, h }) : h > 0 ? pt("time.hm", { h, m }) : pt("time.m", { m }); };
export const usd = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const pct = (f: number, dp = 1) => (f * 100).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }) + "%";
export const spct = (f: number, dp = 2) => (f > 0 ? "+" : f < 0 ? "−" : "") + pct(Math.abs(f), dp);
export const DEC = 8, ONE = 10n ** BigInt(DEC);
export const tok = (raw: bigint, dp = 4) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: dp });
export function parseAmount(s: string): bigint | null {
  const m = s.trim().match(/^(\d*)(?:\.(\d{0,8}))?$/);
  if (!m || (!m[1] && !m[2])) return null;
  const v = BigInt(m[1] || "0") * ONE + BigInt((m[2] ?? "").padEnd(DEC, "0") || "0");
  return v > 0n ? v : null;
}
export const MIN_AMOUNT = ONE / 100n;
export function amountProblem(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (!/^\d*(\.\d*)?$/.test(t) || t === ".") return t.includes(",") ? "ord.badAmt" : /^[-−]/.test(t) ? "ord.amtNeg" : "ord.amtNotNum";
  const [i, f = ""] = t.split("."), v = parseAmount(`${i}.${f.slice(0, DEC)}`);
  if (!v || v < MIN_AMOUNT) return "ord.amtMin";
  return f.length > DEC ? "ord.amtDecimals" : null;
}
/** `hex(s, 40)` is how the shared pages ask "is this a wallet address": on Solana that is a base58 key. Any other
 *  length keeps its meaning (0x + n hex digits: the evidence hash is 0x-hex on both chains). */
export const hex = (s: unknown, n: number) => (n === 40 ? isB58(s) : typeof s === "string" && new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s));
export const short = (a: string) => a.slice(0, 6) + "…" + a.slice(-4);
export const txLink = (h: string, label = pt("tx")) => { const u = explorerTx(h); return u ? ` <a href="${esc(u)}" target="_blank" rel="noopener">${esc(label)}</a>` : ""; };
export const addrLink = (a: string, label = short(a), _explorer?: string) => { const u = explorerAddr(a); return u ? `<a class="mono" href="${esc(u)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label); };
/** A program error in the page's language when we have words for it (perr.<Error Code>), else the program's own message. */
export const errText = (e: any) => {
  const logs: string[] = e?.logs ?? [];
  const code = logs.map((l) => l.match(/Error Code: (\w+)/)?.[1]).find(Boolean);
  if (code && dict[`perr.${code}`]) return pt(`perr.${code}`);
  const m = logs.map((l) => l.match(/Error Message: (.*)$/)?.[1]).find(Boolean);
  return String(m ?? e?.shortMessage ?? e?.details ?? e?.message ?? e).split("\n")[0].slice(0, 200);
};
export async function api<T = any>(path: string): Promise<T> {
  const r = await fetch("/api" + path, { headers: { accept: "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as any).error ?? `HTTP ${r.status}`);
  return j as T;
}

// ---------------------------------------------------------------- pools
export type Pool = SPool;
/** The live pools (what the texts, the wallet's balances and the faucet name). */
export const POOLS: Pool[] = SPOOLS;
/** The demo replay pools (sperp-chain.ts SREPLAYS): a tab of their own, labelled as a demo everywhere. */
export const DEMO_POOLS: Pool[] = SREPLAYS;
export const ALL_POOLS: Pool[] = [...POOLS, ...DEMO_POOLS];
const TAB_POOLS = ALL_POOLS.filter((p) => !p.retired);
export const poolLabel = (p: Pool) => (p.demo ? p.demo.name : p.retired ? pt("pool.old", { sym: p.symbol }) : p.symbol);
const NAMES: Record<string, string> = { SPY: "S&P 500 ETF", QQQ: "Nasdaq-100 ETF", NVDA: "NVIDIA", TSLA: "Tesla" };
/** "5 min" / "30 s" / "24 h": a duration as the demo pool's texts give it. */
export const durText = (secs: number) => (secs % 3600 === 0 ? pt("demo.hrs", { n: secs / 3600 }) : secs % 60 ? pt("demo.secs", { n: secs }) : pt("demo.mins", { n: secs / 60 }));
/** How long after its first request a demo day closes. */
export const demoDay = (d: { daySecs: number }) => durText(d.daySecs);
export const poolName = (p: Pool) => (p.demo ? pt("demo.tabSub", { len: demoDay(p.demo) }) : NAMES[p.symbol] ?? p.symbol);
const PICK_KEY = "sharepot.sperp.pool";
export function pickedPool(): Pool | null {
  const q = new URLSearchParams(location.search), addr = q.get("pool") ?? "";
  if (addr) { const p = ALL_POOLS.find((x) => x.address === addr); if (p) return p; }
  let want = (q.get("s") ?? "").toUpperCase();
  if (!want) try { want = localStorage.getItem(PICK_KEY) ?? ""; } catch {}
  return TAB_POOLS.find((p) => p.symbol === want) ?? POOLS[0] ?? TAB_POOLS[0] ?? null;
}
export function setPickedPool(p: Pool) {
  try { localStorage.setItem(PICK_KEY, p.symbol); } catch {}
  const u = new URL(location.href); u.searchParams.delete("pool"); u.searchParams.set("s", p.symbol); history.replaceState(null, "", u);
}
const cjkSpace = (s: string) => s.replace(/([A-Za-z0-9])([一-鿿])/g, "$1 $2").replace(/([一-鿿])([A-Za-z0-9])/g, "$1 $2");
const listOf = (items: string[], type: "conjunction" | "disjunction") => { try { return cjkSpace(new (Intl as any).ListFormat(LOCALE, { style: "long", type }).format(items) as string); } catch { return items.join(", "); } };
export const symbolList = (type: "conjunction" | "disjunction" = "conjunction") => listOf(POOLS.map((p) => p.symbol), type);
export const tokenList = (type: "conjunction" | "disjunction" = "conjunction") => listOf(POOLS.map((p) => p.tokenSymbol), type);
// a demo pool's tab says "Demo" and its day length, never a price (the page's `extra` is the live pools' last close)
export const poolTabs = (cur: Pool, extra: (p: Pool) => string = () => "") => TAB_POOLS.length < 2 ? "" : `<div class="pstocks" role="tablist">${TAB_POOLS.map((p) =>
  `<button role="tab" aria-selected="${p === cur}" class="pstock${p === cur ? " on" : ""}${p.demo ? " pdemotab" : ""}" data-pool="${esc(p.symbol)}"><b>${esc(p.demo ? pt("demo.tab") : p.symbol)}</b><small>${esc(poolName(p))}</small>${p.demo ? "" : extra(p)}</button>`).join("")}</div>`;
export const bindPoolTabs = (go: (p: Pool) => void) => document.querySelectorAll<HTMLButtonElement>("button[data-pool]").forEach((b) => (b.onclick = () => { const p = TAB_POOLS.find((x) => x.symbol === b.dataset.pool); if (p) { setPickedPool(p); go(p); } }));

// ---------------------------------------------------------------- chain
/** The shared pages hand these to session.write(); on Solana the call names the instruction and these are unused. */
export const abi: readonly unknown[] = [], erc20: readonly unknown[] = [];
export const MAXU = 2n ** 64n - 1n;
export const TESTNET = IS_TEST;
export const httpsUrl = (u: string) => (/^https:\/\/[^\s"'<>]+$/.test(u) ? u : "#");
export const rawToStr = (raw: bigint) => { const w = raw / ONE, f = (raw % ONE).toString().padStart(DEC, "0").replace(/0+$/, ""); return f ? `${w}.${f}` : `${w}`; };
/** /api/health answered (until then nothing is sent). This site blocks no country: `blocked` stays false. */
export const geo = { known: false, blocked: false };
export const noSend = () => !geo.known || geo.blocked;

/** The few contract reads the shared pages ask by name: the last settled value, the pool's token, one tier's books. */
export async function read(pool: Pool, functionName: string, args: unknown[] = []): Promise<any> {
  const [b] = await getMany([new PublicKey(pool.address)]);
  if (!b) throw new Error("pool account not found");
  const p = decodePool(b);
  if (functionName === "lastValue") return p.lastValue;
  if (functionName === "token") return p.mint;
  if (functionName === "tierInfo") { const t = p.tiers[Number(args[0])]; return { c: t.c, isLong: t.isLong, gen: t.gen, held: t.held, shares: t.shares }; }
  throw new Error(`no read ${functionName} on Solana`);
}

export type Tier = { i: number; c: number; isLong: boolean; gen: number; held: bigint; shares: bigint };
export type Ep = { day: number; cutoff: number; state: number; proposedAt: number; value: bigint; rolledTo: number };
export const SCHEDULED = 1, PROPOSED = 2, SETTLED = 3, SKIPPED = 4;
export type St = {
  pool: Pool; now: number; lastScheduled: number; lastSettled: number; lastValue: bigint; dispute: number; feeBps: number; fundingBps: number; paused: boolean;
  tiers: Tier[]; hedge: number; treasuryTok: bigint; open: Ep | null; next: Ep | null; settled: Ep | null; waiting: bigint[]; problem: string | null;
  /** Solana only: the raw days read (for the wallet's own requests), the treasury key, the user lead (ordinary
   *  requests for a day stop this many seconds before its cutoff) and the two vaults' keys allowed in that gap. */
  daysRead: Map<number, RDay>; treasury: string; userLead: number; vaults: string[];
  /** The browser's clock (seconds) when `now`, the chain's clock, was read: the chain can run behind or ahead. */
  readAt: number;
};
export type Exit = { day: number; tier: number; ready: boolean; tokens: bigint; cutoff: number; ep: Ep };
export type Mine = { bal: bigint; allowance: bigint; eth: bigint; pos: { tier: number; tokens: bigint; shares: bigint; pending: { day: number; amount: bigint; cutoff: number; ep: Ep }[] }[]; exits: Exit[] };

export function waitWhy(ep: Ep, dir: "in" | "out", now: number, dispute: number): string {
  if (now < ep.cutoff) return pt(`wait.before.${dir}`);
  if (ep.state === SCHEDULED) return pt("wait.noPrice");
  if (ep.state !== PROPOSED) return "";
  const end = ep.proposedAt + dispute;
  return now < end ? pt(`wait.dispute.${dir}`, { px: usd(Number(ep.value) / 1e8), h: Math.round(dispute / 3600), time: fmtTime(end) }) : pt(`wait.settling.${dir}`);
}

const toEp = (d: RDay): Ep => ({ day: d.day, cutoff: d.cutoff, state: d.state, proposedAt: d.proposedAt, value: d.value, rolledTo: d.rolledTo });
export async function epoch(pool: Pool, day: number): Promise<Ep> {
  const [b] = await getMany([dayPda(pool.address, day)]);
  if (!b) throw new Error(`day ${day} not found`);
  return toEp(decodeDay(b));
}
/** The day a request of `day` is (or will be) filled at, following skipped days; `filled` once that day settled. */
export async function fillDay(pool: Pool, day: number, cache = new Map<number, RDay | null>()): Promise<{ filled: boolean; ep: Ep }> {
  let cur = day;
  for (let i = 0; i < 64; i++) {
    if (!cache.has(cur)) { const [b] = await getMany([dayPda(pool.address, cur)]); cache.set(cur, b ? decodeDay(b) : null); }
    const e = cache.get(cur)!;
    if (!e) throw new Error(`day ${cur} not found`);
    if (e.state === SKIPPED && e.rolledTo) { cur = e.rolledTo; continue; }
    return { filled: e.state === SETTLED, ep: toEp(e) };
  }
  throw new Error("too many skipped days");
}

/** One pool's state in one request: the pool, the chain's clock, the days around now and the treasury's hedge position. */
export async function loadState(pool: Pool): Promise<St> {
  const [pb, cb] = await getMany([new PublicKey(pool.address), SYSVAR_CLOCK_PUBKEY]);
  if (!pb) throw new Error("could not read the pool");
  const p = decodePool(pb), now = clockOf(cb);
  const problem = p.mint !== pool.token ? "the pool's token is not the one this page was built for" : null;
  const ls = p.lastSettled, sched = p.lastScheduled;
  const from = Math.max(p.openEpoch, ls + 1), ahead: number[] = [];
  if (ls + 1 < from) ahead.push(ls + 1);
  for (let d = from; d <= Math.min(sched, from + 6); d++) ahead.push(d);
  const waitDays: number[] = []; for (let d = ls + 1; d <= Math.min(sched, Math.max(from, ls + 1), ls + 8); d++) waitDays.push(d);
  const want = [...new Set([...ahead, ...waitDays, ...(ls ? [ls] : [])])].filter((d) => d >= 1 && d <= sched);
  const hedge = p.hedgeTier;
  const bufs = await getMany([...want.map((d) => dayPda(pool.address, d)), posPda(pool.address, p.treasury, hedge)]);
  const days = new Map<number, RDay>(); want.forEach((d, k) => { const b = bufs[k]; if (b) days.set(d, decodeDay(b)); });
  const tb = bufs[want.length];
  const waiting = p.tiers.map(() => 0n);
  for (const d of waitDays) { const day = days.get(d); if (day && day.state !== SETTLED && day.state !== SKIPPED) p.tiers.forEach((t) => { waiting[t.i] += day.batches[t.i][0].depIn + day.batches[t.i][1].depIn; }); }
  const h = p.tiers[hedge];
  let tSh = 0n;
  if (tb) { const tp = decodePos(tb); if (tp.gen === h.gen) tSh += tp.shares; }
  if (p.feeGen === h.gen) tSh += p.feeShares;
  const treasuryTok = h && h.shares > 0n ? (tSh * h.held) / h.shares : 0n;
  let last: RDay | null = days.get(ls) ?? null;
  for (let d = ls; last && last.state !== SETTLED && d > 1; ) { const [b] = await getMany([dayPda(pool.address, --d)]); last = b ? decodeDay(b) : null; }
  const eps = ahead.map((d) => days.get(d)).filter(Boolean).map((d) => toEp(d!));
  // a demo replay pool moves by SPY's recorded closes: the page's sentences name SPY ("if SPY falls 10 %"), while its
  // links and requests keep the pool's own symbol and address (the Pool object itself is unchanged)
  const shown = pool.demo ? { ...pool, symbol: "SPY" } : pool;
  return { pool: shown, now, problem, lastScheduled: sched, lastSettled: ls, lastValue: p.lastValue, dispute: p.disputeWindowSecs, feeBps: p.feeBps, fundingBps: p.fundingBps, paused: p.paused, tiers: p.tiers, hedge, treasuryTok, waiting,
    open: eps.find((e) => e.cutoff > now) ?? null, next: eps.find((e) => e.day === ls + 1) ?? null, settled: last && last.state === SETTLED ? toEp(last) : null, daysRead: days, treasury: p.treasury, userLead: p.userLeadSecs, vaults: p.vaults, readAt: Date.now() / 1000 };
}

/** On Solana every request lives in the wallet's position accounts: nothing to remember in the browser. */
export const rememberExit = (_pool: Pool, _user: string, _day: number) => {};

const tokenPrograms = new Map<string, PublicKey>();
async function tokenProgramOf(mint: string) {
  if (!tokenPrograms.has(mint)) { const a = await connection.getAccountInfo(new PublicKey(mint)); if (!a) throw new Error("token mint not found"); tokenPrograms.set(mint, a.owner); }
  return tokenPrograms.get(mint)!;
}
export const ataOf = async (pool: Pool, user: string) => getAssociatedTokenAddressSync(new PublicKey(pool.token), new PublicKey(user), false, await tokenProgramOf(pool.token));

/** One wallet's side of the pool: its token and SOL balances, each tier's position (booked shares plus entries filled
 *  but not booked yet: they are the user's from their close on), the entries still waiting, and every exit. */
export async function loadMine(st: St, user: string, _extraExitDays: number[] = []): Promise<Mine> {
  const pool = st.pool, owner = new PublicKey(user), ata = await ataOf(pool, user);
  const [lamports, bufs] = await Promise.all([connection.getBalance(owner, "confirmed"), getMany([ata, ...st.tiers.map((t) => posPda(pool.address, user, t.i))])]);
  const bal = bufs[0] && bufs[0].length >= 72 ? bufs[0].readBigUInt64LE(64) : 0n;
  const cache = new Map<number, RDay | null>(st.daysRead);
  const toTok = (i: number, sh: bigint) => { const t = st.tiers[i]; return t && t.shares > 0n ? (sh * t.held) / t.shares : 0n; };
  const pos: Mine["pos"] = [], exits: Exit[] = [];
  for (const t of st.tiers) {
    const b = bufs[1 + t.i];
    if (!b) { pos.push({ tier: t.i, tokens: 0n, shares: 0n, pending: [] }); continue; }
    const p = decodePos(b);
    let shares = p.gen === t.gen ? p.shares : 0n;
    const pending: Mine["pos"][number]["pending"] = [];
    for (const e of p.entries) {
      const s = await fillingDay(pool.address, e.day, cache);
      if (s) { const bt = s.batches[t.i][e.exempt ? 1 : 0]; if (bt.depIn > 0n && bt.gen === t.gen) shares += (e.dep * bt.sharesOut) / bt.depIn; continue; }
      const f = await fillDay(pool, e.day, cache);
      pending.push({ day: e.day, amount: e.dep, cutoff: f.ep.cutoff, ep: f.ep });
    }
    pos.push({ tier: t.i, tokens: toTok(t.i, shares), shares, pending });
    for (const x of p.exits) {
      const s = await fillingDay(pool.address, x.day, cache);
      if (s) {
        const bt = s.batches[t.i][x.exempt ? 1 : 0];
        exits.push({ day: x.day, tier: t.i, ready: true, tokens: x.redGen === bt.gen && bt.redIn > 0n ? (x.red * bt.tokensOut) / bt.redIn : 0n, cutoff: s.cutoff, ep: toEp(s) });
      } else {
        const f = await fillDay(pool, x.day, cache);
        exits.push({ day: x.day, tier: t.i, ready: false, tokens: x.redGen === t.gen ? toTok(t.i, x.red) : 0n, cutoff: f.ep.cutoff, ep: f.ep });
      }
    }
  }
  exits.sort((a, b) => a.day - b.day || a.tier - b.tier);
  return { bal, allowance: MAXU, eth: BigInt(lamports), pos, exits };
}

// ---------------------------------------------------------------- pool arithmetic (as perp-core.ts; display only)
export const exposures = (tiers: Tier[], add?: { tier: number; amount: bigint }) => {
  let L = 0, S = 0;
  for (const t of tiers) { const x = t.c * (Number(t.held) + (add && add.tier === t.i ? Number(add.amount) : 0)); if (t.isLong) L += x; else S += x; }
  return { L, S, M: Math.min(L, S) };
};
export const fillOf = (t: Tier, e: { L: number; S: number; M: number }) => { const side = t.isLong ? e.L : e.S; return side > 0 ? e.M / side : 0; };
export const netLev = (t: Tier, f: number) => (t.isLong ? 1 + t.c * f : 1 - t.c * f);
export const moveText = (k: number, sym: string) => {
  const x = String(Number(Math.abs(k).toFixed(2)));
  return k > 0.005 ? pt("mv.long", { sym, x }) : k < -0.005 ? pt("mv.short", { sym, x }) : pt("mv.flat", { sym });
};
export const tierKey = (t: { isLong: boolean; c: number }) => `tier.${t.isLong ? "L" : "S"}${t.c}`;
export const tierCls = (t: { isLong: boolean; c: number }) => (t.isLong ? "l" : t.c === 1 ? "h" : "s");
export const fundingDaily = (fundingBps: number, e: { L: number; S: number }) => (e.L + e.S > 0 ? (fundingBps / 1e4) * ((e.L - e.S) / (e.L + e.S)) : 0);
export const price = (st: St) => Number(st.lastValue) / 1e8;
