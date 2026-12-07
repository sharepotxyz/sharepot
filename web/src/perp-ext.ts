// SharePot Perp: what one chain's site adds to the shared pages (perp.ts, perp-history.ts, perp-me.ts). This is the Base
// version; the Solana build swaps in sperp-ext.ts (vite.sperp.config.ts). Keep the two files' exports identical.
// On Base (version 2 pools and their vaults, server/evm/VAULT-INTERFACE.md), as on Solana:
//   - the user lead: ordinary requests for a close stop pool.userLeadSecs before its bell (the gap is the vaults'
//     alone), so that moment is shown next to every close still ahead and the order panel locks at it. A retired
//     (version 1) pool has no lead: the shared rule (a margin before the bell) applies there;
//   - the next close forecast and the order preview lead with what can no longer change (the positions in the pool and
//     the exits asked: an exit cannot be taken back, an entry can) until that deadline, and show "if every entry
//     waiting now stays" only beside it; from the deadline the queue is final and counts, with the vaults' planned
//     moves from /api/vault-plan while they are not placed yet (a plan written after the deadline, at most 5 min old).
//     The numbers come from the chain; the plan only adds the vaults' moves and says how old it is;
//   - the vaults' positions named in the pool's composition (were the stable vault a pool's treasury, its chip would
//     replace the treasury's), and a wallet's vault money and requests on /me;
//   - a demo replay pool (pool.demo: minutes-long days replaying a stock's recorded moves, server/evm/replay.mjs), as on
//     Solana: a banner on the pool and history pages (poolNote), a chip, its own rule 1, its own lock (a margin before
//     each close), "on demand" in place of an idle day's countdown, the recorded session in place of the second-source
//     row, and the replayed date on the last close's tile. It has no user lead and no vaults.
import type { Address } from "viem";
import { LOCALE, PL, POOLS, demoDay, durText, esc, fmtTime, geo, pc, pct, pt, read, spct, tierKey, tok, usd, type Pool, type St, type Tier } from "./perp-core";
import { health, onHealth, vaultKind } from "./perp-shell";
import { balanceChart } from "./perp-viz";
import { closeOfKey, fetchPlan, forecastOf, loadAllVaults, loadMember, payout, planOfPool, sharesNum, stockAbi, unitOf, usdNum, usdOf, firstClose, type Plan, type PlanVault, type PoolPlan } from "./bvault-chain";

/** What is typed in the order panel: the tier picked and the amount (null = nothing valid typed). */
export type OrderDraft = { tier: Tier; amount: bigint | null };
/** Two sentences side by side: a space in English, none after Chinese full stops. */
export const join = (...xs: string[]) => xs.filter(Boolean).join(PL.startsWith("zh") ? "" : " ");

/** Seconds before the user deadline when the site stops sending (the chain's clock can run a little ahead of ours). */
const MARGIN = Number(import.meta.env.VITE_PERP_USER_MARGIN ?? 30);

// ---------------------------------------------------------------- the user lead
/** Each pool's lead as read from the pool (version 1 pools: 0); /api/health's for a live pool not read yet. */
const leads = new Map<string, number>();
/** The chain's clock minus the browser's, from the last pool read: the contract checks the chain's clock. */
let offset = 0;
const chainNow = () => Date.now() / 1000 + offset;
const seen = (st: St) => { offset = st.now - st.readAt; leads.set(st.pool.address.toLowerCase(), st.userLead); };
const listeners: (() => void)[] = [];
export const onExtra = (fn: () => void) => { listeners.push(fn); };
const changed = () => listeners.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
onHealth(() => changed());
/** Pages without a pool's state (history, my activity) read a live pool's lead once from the pool itself. */
const asked = new Set<string>();
type PoolRef = { address: string; retired?: boolean; demo?: Pool["demo"] };
const leadOf = (pool?: PoolRef): number | null => {
  if (!pool) return health.userLeadSecs;
  if (pool.retired || pool.demo) return 0;   // a version 1 pool and a demo pool have no user lead
  const k = pool.address.toLowerCase(), l = leads.get(k);
  if (l != null) return l;
  const p = POOLS.find((x) => x.address.toLowerCase() === k);
  if (p && !asked.has(k)) { asked.add(k); read(p, "userLeadSecs").then((x) => { leads.set(k, Number(x)); changed(); }).catch(() => {}); }
  return health.userLeadSecs;
};

/** "15:40 New York time (21:40 GMT+1)": the deadline on the exchange's clock and on the viewer's. */
export const deadlineText = (ts: number) => {
  const d = new Date(ts * 1000), o = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const ny = d.toLocaleTimeString(LOCALE, { ...o, timeZone: "America/New_York" });
  const here = d.toLocaleTimeString(LOCALE, { ...o, timeZoneName: "shortOffset" }).replace(/\[(GMT[^\]]*)\]/, "$1");
  return pt("vx.when", { ny, here });
};
/** The latest moment a request for the close at `cutoff` is taken in `pool` (its user deadline). */
export const requestEnd = (cutoff: number, pool?: PoolRef) => cutoff - (leadOf(pool) ?? 0);
/** After a close time shown for a close still ahead: until when requests for it are taken ("" = until the bell).
 *  (`_now` is the caller's clock; the deadline is checked on the chain's, see `offset`.) */
/** A demo day still at its idle cutoff (nobody has asked anything of it): the replay job moves its close to about
 *  daySecs after the first request (server/evm/replay.mjs, onDemandPlan). */
const demoIdle = (d: { daySecs: number }, cutoff: number) => cutoff - chainNow() > d.daySecs + 60;
/** The close an entry or exit fills at, in the order card and the sent messages: on an idle demo day, "this demo day
 *  (about 5 min after its first request)" rather than the idle cutoff it will not reach. Null: the open day's time. */
export const closeTime = (st: St): string | null => (st.pool.demo && st.open && demoIdle(st.pool.demo, st.open.cutoff) ? pt("demo.closeAt", { len: demoDay(st.pool.demo) }) : null);
/** The tier the order card starts on (a tierKey), null: the first. */
export const defaultTier: string | null = null;
export const deadlineNote = (cutoff: number, _now: number, pool?: PoolRef) => {
  // a demo day nobody has used yet: its close comes about daySecs after the first request, not at this cutoff
  if (pool?.demo) return demoIdle(pool.demo, cutoff) ? pt("demo.idleNote", { len: demoDay(pool.demo), time: fmtTime(cutoff) }) : "";
  const lead = leadOf(pool);
  if (!lead) return "";
  const end = cutoff - lead;
  return end > chainNow() ? pt("vx.until", { when: deadlineText(end) }) : pt("vx.ended", { when: deadlineText(end) });
};

// ---------------------------------------------------------------- the lock
/** On the browser's clock (perp.ts compares it with Date.now()): the chain's deadline less the margin. A demo pool's
 *  days are minutes long: the site stops sending a margin before each close (at most a quarter of a day), not the
 *  shared 5 minutes. */
const demoMargin = (st: St) => Math.min(MARGIN, Math.floor((st.pool.demo?.daySecs ?? 0) / 4));
export const lockFrom = (st: St) => {
  seen(st);
  if (st.pool.demo && st.open) return st.open.cutoff - st.userLead - demoMargin(st) - offset;
  return st.userLead > 0 && st.open ? st.open.cutoff - st.userLead - MARGIN - offset : null;
};
export const lockTexts = (st: St) => {
  if (st.pool.demo && st.open) return { btn: pt("demo.lockBtn"), note: pt("demo.lockNote", { time: fmtTime(st.open.cutoff), s: demoMargin(st) }), pos: pt("demo.lockPos", { s: demoMargin(st) }) };
  if (!(st.userLead > 0 && st.open)) return null;
  const v = { when: deadlineText(st.open.cutoff - st.userLead), time: fmtTime(st.open.cutoff) };
  return { btn: pt("vx.lockBtn"), note: pt("vx.lockNote", v), pos: pt("vx.lockPos", v) };
};

// ---------------------------------------------------------------- the vaults in this pool, the plan
let plan: Plan | null = null, planRead = false;
/** Per pool: the vaults' tokens in their tiers (the stable vault's hedge includes the fee shares: it is the treasury). */
const inPool = new Map<string, { stable: { addr: string; tok: bigint } | null; stock: { addr: string; tok: bigint; tier: number } | null }>();
const stockTier = new Map<string, number>();
let finalAt = 0, finalTimer = 0;
export async function loadExtra(st: St) {
  seen(st);
  if (st.pool.demo) { await loadDemoClose(st); return; }   // a demo pool has no vaults
  if (!st.vaults.length) return;
  const toTok = (tier: number, sh: bigint) => { const t = st.tiers[tier]; return t && t.shares > 0n ? (sh * t.held) / t.shares : 0n; };
  const one = async (a: string) => {
    const k = vaultKind(a);
    if (k === "stable") return { k, a, tier: st.hedge, sh: (await read(st.pool, "sharesOf", [a, st.hedge])) as bigint };
    if (k && k === st.pool.symbol) {
      if (!stockTier.has(a)) stockTier.set(a, Number(await pc.readContract({ address: a as Address, abi: stockAbi, functionName: "tier" })));
      const tier = stockTier.get(a)!;
      return { k: "stock", a, tier, sh: (await read(st.pool, "sharesOf", [a, tier])) as bigint };
    }
    return null;
  };
  const [p, mine] = await Promise.all([fetchPlan(), Promise.all(st.vaults.map((a) => one(a).catch(() => null)))]);
  plan = p; planRead = true;
  const s = mine.find((x) => x?.k === "stable"), k = mine.find((x) => x?.k === "stock");
  inPool.set(st.pool.address.toLowerCase(), { stable: s ? { addr: s.a, tok: toTok(s.tier, s.sh) } : null, stock: k ? { addr: k.a, tok: toTok(k.tier, k.sh), tier: k.tier } : null });
  armFinal(st);
}
/** Re-draws the moment the user deadline passes (the forecast is final from then), without waiting for the next read. */
function armFinal(st: St) {
  if (!st.open || !(st.userLead > 0)) return;
  const at = st.open.cutoff - st.userLead;
  if (at === finalAt) return;
  finalAt = at; clearTimeout(finalTimer);
  const ms = (at - chainNow() + 1) * 1000;
  if (ms > 0 && ms < 2 ** 31 - 1) finalTimer = window.setTimeout(changed, ms);
}
const planFor = (st: St): { plan: Plan; pp: PoolPlan } | null => {
  const pp = planOfPool(plan, st.pool.address);
  return plan && pp && st.open && pp.day === st.open.day ? { plan, pp } : null;
};
/** This pool has vaults (it lists some): without them the pool page stays as it was before the vaults. */
const hasVaults = (st: St) => st.vaults.length > 0 && st.userLead > 0;

/** A plan older than this is said to be old (the keeper writes one every couple of minutes while a day is open). */
const PLAN_OLD = 5 * 60;
/** "just now" / "3 min ago", on the chain's clock (the plan's `at` is the chain's time of the run that wrote it). */
const ago = (secs: number) => (secs < 60 ? pt("vx.ago0") : pt("vx.agoM", { m: Math.floor(secs / 60) }));

type Side = { L: number; S: number };
type Fc = { main: Side; firm: Side; queue: Side; plan: Plan | null; pp: PoolPlan | null; planAge: number | null; fromPlan: boolean; placed: boolean; final: boolean; locked: boolean; userCutoff: number };
/** Both sides after the open close, from the chain (each side: Σ multiple × tokens over its tiers): `firm` = the
 *  positions now + entries of an earlier close still waiting − every exit asked up to this close; `queue` = firm + the
 *  entries waiting for this close (each can be taken back until the deadline). */
function chainSides(st: St): { firm: Side; queue: Side } {
  const open = st.open!, firm = { L: 0, S: 0 }, queue = { L: 0, S: 0 };
  for (const t of st.tiers) {
    let out = 0n, earlier = 0n, waiting = 0n;
    for (const [d, q] of st.queue) {
      if (d <= st.lastSettled || d > open.day) continue;
      out += q.out[t.i] ?? 0n;
      if (d < open.day) earlier += q.dep[t.i] ?? 0n; else waiting += q.dep[t.i] ?? 0n;
    }
    const add = (s: Side, x: bigint) => { const v = t.c * Number(x > 0n ? x : 0n); if (t.isLong) s.L += v; else s.S += v; };
    add(firm, t.held + earlier - out);
    add(queue, t.held + earlier + waiting - out);
  }
  return { firm, queue };
}
function forecast(st: St): Fc | null {
  if (!st.open || !hasVaults(st)) return null;
  seen(st);
  const uc = st.open.cutoff - st.userLead, now = chainNow(), pf = planFor(st), placed = !!pf && (pf.pp.final || pf.plan.final);
  const final = now >= uc, locked = now >= uc - MARGIN;
  const { firm, queue } = chainSides(st);
  const planAge = pf ? Math.max(0, now - pf.plan.at) : null;
  const fromPlan = final && !!pf && !placed && pf.plan.at >= uc && (planAge ?? Infinity) <= PLAN_OLD && !!pf.pp.forecast;
  const main = !final ? firm : fromPlan ? { L: Number(pf!.pp.forecast!.long), S: Number(pf!.pp.forecast!.short) } : queue;
  return { main, firm, queue, plan: pf?.plan ?? null, pp: pf?.pp ?? null, planAge, fromPlan, placed, final, locked, userCutoff: uc };
}
export const closeExposure = (st: St) => { const f = forecast(st); return f ? f.main : null; };

/** The share of an entry of `net` tokens in tier `t` that would have someone across, with the sides `s`. */
const fillWith = (s: Side, t: Tier, net: bigint) => {
  const add = t.c * Number(net > 0n ? net : 0n), L = s.L + (t.isLong ? add : 0), S = s.S + (t.isLong ? 0 : add), side = t.isLong ? L : S;
  return side > 0 ? Math.min(L, S) / side : 0;
};
/** Under the order preview (which counts only what can no longer change): the same entry if every entry waiting now
 *  stays; "" when that makes no difference, or once requests for this close have ended. */
export function previewAlt(st: St, t: Tier, net: bigint): string {
  const f = forecast(st);
  if (!f || f.locked || f.final) return "";
  const a = fillWith(f.firm, t, net), b = fillWith(f.queue, t, net);
  if (Math.abs(a - b) < 0.005) return "";
  const k = t.isLong ? 1 + t.c * b : 1 - t.c * b;
  return `<div class="note pfcalt">${esc(pt("vx.prevAlt", { pct: pct(b, 0), sym: st.pool.symbol, x: spct(k / 100, 2) }))}</div>`;
}

const price = (st: St) => Number(st.lastValue) / 1e8;
/** A demo pool's last settled day: the recorded session it replayed (its date and close) and its move, from the site's
 *  days (the evidence summary); read again only when another day has settled. */
let demoClose: { pool: string; day: number; date: string | null; close: number | null; move: number | null; dividend: number } | null = null;
async function loadDemoClose(st: St) {
  const d = st.settled?.day;
  if (!d || (demoClose && demoClose.pool === st.pool.address && demoClose.day === d)) return;
  try {
    const r = await fetch(`/api/days?pool=${encodeURIComponent(st.pool.address)}`, { headers: { accept: "application/json" } });
    const j = r.ok ? await r.json() : null;
    if (!Array.isArray(j?.days)) return;
    const row = j.days.find((x: any) => x?.day === d), ev = row?.evidence, s = ev?.sessions?.[ev.sessions.length - 1];
    const v = Number(row?.value), pv = Number(row?.prevValue), div = Number(s?.dividend);
    demoClose = { pool: st.pool.address, day: d, date: typeof s?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : null, close: typeof ev?.close === "number" && ev.close > 0 ? ev.close : null,
      move: v > 0 && pv > 0 ? v / pv - 1 : null, dividend: div > 0 ? div : 0 };
  } catch { /* the tile then shows the time only */ }
}
/** The last settled close's tile: Base keeps its own words on a live pool; a demo day replays a past session, so its
 *  tile names that session's date and close (not today's) and the move it made. */
export const lastCloseTile = (st: St): { label: string; sub: string; sub2: string } | null => {
  if (!st.pool.demo || !st.settled) return null;
  const c = demoClose && demoClose.pool === st.pool.address && demoClose.day === st.settled.day ? demoClose : null;
  const d = "$" + (c?.dividend ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return { label: pt("demo.lastValue", { tok: st.pool.tokenSymbol }), sub: c?.close != null && c.date ? pt("demo.lastClose", { date: ymdText(c.date), sym: st.pool.demo.stock, px: usd(c.close) }) : fmtTime(st.settled.cutoff),
    sub2: c?.move != null ? pt(c.dividend > 0 ? "demo.lastTrDiv" : "demo.lastTr", { pct: spct(c.move, 2), sym: st.pool.demo.stock, d }) : "" };
};
/** The vaults' positions in the pool, named as theirs (the stable vault's includes the fee shares when it is the
 *  pool's treasury: then it replaces the treasury's chip). A demo pool: its chip instead. */
export const poolChips = (st: St) => {
  if (st.pool.demo) return `<span class="pchip pdemochip">${esc(pt("demo.chip", { len: demoDay(st.pool.demo), sym: st.pool.demo.stock }))}</span>`;
  const v = inPool.get(st.pool.address.toLowerCase()); if (!v) return "";
  const chip = (k: "stable" | "stock") => {
    const x = v[k]; if (!x || x.tok <= 0n) return "";
    const tier = st.tiers[k === "stable" ? st.hedge : (v.stock?.tier ?? 0)];
    const href = k === "stable" ? "/vault?v=stable" : `/vault?v=${encodeURIComponent(st.pool.symbol)}`;
    return `<span class="pchip">${pt(`vx.chip.${k}`, { usd: esc(usd((Number(x.tok) / 1e8) * price(st))), tier: esc(pt(tierKey(tier ?? { isLong: k === "stock", c: 1 }))), href: esc(href) })}</span>`;
  };
  return chip("stable") + chip("stock");
};
export const treasuryShown = (st: St) => { const v = inPool.get(st.pool.address.toLowerCase()); return !(v?.stable && v.stable.addr.toLowerCase() === st.treasury.toLowerCase()); };

/** One short phrase for what a vault does at this close (the plan's action and amount). */
export const actionPhrase = (pv: PlanVault, kind: "stable" | "stock", st: St) =>
  pt(`vx.act.${pv.action}`, { n: tok(pv.amount), tok: st.pool.tokenSymbol, tier: pt(kind === "stable" ? "tier.S1" : "tier.L1") });

export function forecastCard(st: St, draft: OrderDraft) {
  const f = forecast(st);
  if (!f || !st.open) return "";
  // in dollars at the last close; before the first close, in tokens (multiple × tokens)
  const px = price(st), dollars = (x: number) => (px > 0 ? usd((x / 1e8) * px) : `${tok(BigInt(Math.round(x)))} ${st.pool.tokenSymbol}`);
  const { L, S } = f.main, base = forecastOf(L, S, st.fundingBps), when = deadlineText(f.userCutoff);
  const who = (b: { payer: string; fundingBpsPerDay: number }, l: number, s: number) => (b.fundingBpsPerDay === 0 || l === 0 || s === 0 ? pt("mk.noFundingEmpty") : b.payer === "long" ? pt("mk.longsPay") : b.payer === "short" ? pt("mk.shortsPay") : pt("mk.noFunding"));
  const head = `<div class="pmkh"><h2>${esc(pt("vx.fcTitle"))}</h2>${f.final ? `<span class="pill ok">${esc(pt("vx.final"))}</span>` : `<span class="pill">${esc(pt("vx.forecast"))}</span>`}</div>`;
  const sub = `<p class="note pfcsub">${esc(f.final
    ? join(pt("vx.fcSubFinal", { time: fmtTime(st.open.cutoff) }), pt(f.placed ? "vx.finalNote" : f.fromPlan ? "vx.finalUsers" : "vx.finalChain"))
    : pt("vx.fcSub"))}</p>`;
  const qd = f.queue.L !== f.firm.L || f.queue.S !== f.firm.S;   // entries are waiting for this close
  if (L + S === 0 && (f.final || !qd)) return `<section class="card pfc">${head}${sub}<div class="note">${esc(pt("vx.fcEmpty"))}</div></section>`;
  const chart = L + S === 0 ? `<div class="note">${esc(pt("vx.fcFirmEmpty", { when }))}</div>` : balanceChart(L, S, Math.min(L, S), dollars)
    + `<div class="pfcfund"><span>${esc(pt("mk.funding"))}</span> <b>${esc(pt("mk.fundDay", { pct: pct(base.fundingBpsPerDay / 1e4, 3) }))}</b> <span class="note">${esc(who(base, L, S))}</span></div>`;
  // beside it, never instead of it: the same close if every entry waiting now stays
  let alt = "";
  if (!f.final && qd) {
    const q = f.queue, g = forecastOf(q.L, q.S, st.fundingBps);
    alt = `<div class="pfcalt pfcbox"><b>${esc(pt("vx.altHead"))}</b><span>${esc(pt("vx.altVal", { l: dollars(q.L), lp: pct(g.matchedLong, 0), s: dollars(q.S), sp: pct(g.matchedShort, 0), f: pct(g.fundingBpsPerDay / 1e4, 3) }))}</span></div>`;
  }
  // the vaults' planned moves (they count only once the queue is final), how old the plan is, or why there is none
  let moves = "";
  if (f.plan && f.pp) {
    const list = (["stable", "stock"] as const).map((k) => { const pv = f.pp![k]; return pv ? `<li><b>${esc(pt(k === "stable" ? "va.name.stable" : "va.name.stockOf", { sym: st.pool.symbol }))}</b> ${esc(actionPhrase(pv, k, st))}</li>` : ""; }).join("");
    const age = ago(f.planAge ?? 0);
    const headTxt = f.placed ? pt("vx.planPlaced", { age }) : f.final ? pt("vx.planGap", { age }) : pt("vx.planHead", { age });
    moves = `<div class="pfcplan"><p class="note">${esc(headTxt)}</p><ul class="pfcv">${list}</ul>${(f.planAge ?? 0) > PLAN_OLD ? `<p class="note warn">${esc(pt("vx.planOld", { m: Math.floor((f.planAge ?? 0) / 60) }))}</p>` : ""}</div>`;
  } else moves = `<p class="note">${esc(pt(planRead ? "vx.noPlan" : "loading"))}</p>`;
  // what the visitor is typing, with the same formulas, on the same numbers
  let yours = "";
  const a = draft.amount, t = draft.tier;
  if (f.locked) yours = `<p class="note">${esc(pt("vx.yoursClosed"))}</p>`;
  else if (a && a > 0n && t) {
    const net = a - (a * BigInt(st.feeBps)) / 10_000n, add = Number(net) * t.c;
    const g = forecastOf(L + (t.isLong ? add : 0), S + (t.isLong ? 0 : add), st.fundingBps);
    const mine = fillWith(f.main, t, net), inQueue = fillWith(f.queue, t, net);
    const also = !f.final && Math.abs(inQueue - mine) >= 0.005 ? pt("vx.yoursAlt", { pct: pct(inQueue, 0) }) : "";
    yours = `<div class="pfcyou"><b>${esc(join(pt("vx.yours", { n: tok(a), tok: st.pool.tokenSymbol, tier: pt(tierKey(t)), pct: pct(mine, 0) }), also))}</b><span>${esc(pt("vx.yoursFund", { pct: pct(g.fundingBpsPerDay / 1e4, 3), who: who(g, L, S) }))}</span></div>`;
  } else yours = `<p class="note">${esc(pt("vx.typeAmount"))}</p>`;
  const how = `<details class="pdecay pfchow"><summary>${esc(pt("va.how"))}</summary><div class="note">${pt("vx.how", { bps: st.fundingBps })}</div></details>`;
  return `<section class="card pfc">${head}${sub}${chart}${alt}${yours}${moves}${how}</section>`;
}

/** The rules list's first item on a pool with a user lead (the words of the lead and the vaults' gap); on a demo pool
 *  its own (on demand, the recorded file, the dispute window in seconds, the margin). */
export const rule = (st: St, i: number) => {
  const d = st.pool.demo;
  if (d && i === 1) return pt("demo.rule1", { sym: esc(d.stock), len: esc(demoDay(d)), from: esc(ymdText(d.from)), to: esc(ymdText(d.to)), n: d.sessions ?? "?", s: esc(durText(st.dispute)), m: demoMargin(st), idle: esc(durText(d.idleSecs)) });
  return i === 1 && st.userLead > 0 ? pt("vx.rule1", { sym: esc(st.pool.symbol), m: Math.round(st.userLead / 60) }) : null;
};

// ---------------------------------------------------------------- /me: the wallet's vaults
/** A row of /me's history. `pool` names the pool it belongs to, or "*" for one that belongs to every pool (the stable
 *  vault's): it is listed whichever stock is picked. */
export type MeRow = { ts: number; pool: string; place: string; what: string; detail: string; tx: string | null };
type VRow = { v?: string; kind?: string; sym?: string; vault?: string; ev: string; ts: number; tx: string; key?: string | number | null; usdc: string | null; stock: string | null; shares: string | null };
const rawOf = (x: unknown) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? BigInt(x) : 0n);
/** The vault page of "stable" or a stock's symbol. */
export const vaultHref = (k: string) => `/vault?v=${encodeURIComponent(k)}`;
const vaultName = (k: string) => (k === "stable" ? pt("va.name.stable") : pt("va.name.stockOf", { sym: k }));
/** /me for `who`: a card with its money in each vault now (from the chain: worth, going in, coming out, to claim) and its
 *  vault requests for the history (the site's index: deposits, withdrawals asked, claims; bookings are bookkeeping). */
export async function meExtra(who: string): Promise<{ card: string; rows: MeRow[] } | null> {
  // the vaults' addresses come with /api/health: wait for it (a few seconds at most) when it has not answered yet
  if (!geo.known) await Promise.race([new Promise<void>((ok) => onHealth(ok)), new Promise<void>((ok) => setTimeout(ok, 8000))]);
  if (!health.vaults.stable && !health.vaults.stock.length) return null;
  const [act, all] = await Promise.all([
    fetch(`/api/vault-activity/${encodeURIComponent(who)}?limit=200`, { headers: { accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    loadAllVaults().catch(() => null),
  ]);
  const views = all ? [all.stable, ...POOLS.map((p) => all.stock.get(p.symbol) ?? null)].filter((x): x is NonNullable<typeof x> => !!x) : [];
  const keyOf = (v: (typeof views)[number]) => (v.kind === "stable" ? "stable" : v.symbol!);
  // each vault's share unit ($1.00 at its first close), from its first close on the chain (kept in this browser)
  const [members, firsts] = await Promise.all([Promise.all(views.map((v) => loadMember(v, who as Address).catch(() => null))), Promise.all(views.map((v) => firstClose(v).catch(() => null)))]);
  const units = new Map(views.map((v, i) => [keyOf(v), unitOf(v.usdcDecimals, firsts[i], v.totalShares)]));
  if (!act && !views.length) return null;
  const dec = (k: string) => views.find((v) => (v.kind === "stable" ? "stable" : v.symbol) === k)?.usdcDecimals ?? 6;
  const money = (raw: bigint, d: number) => usd(Number(raw) / 10 ** d);
  const rows: MeRow[] = [];
  for (const r of (Array.isArray(act?.rows) ? act.rows : []) as VRow[]) {
    // which vault: by its address (the site's rows name it), else by kind / symbol
    const k = typeof r?.vault === "string" && vaultKind(r.vault) ? vaultKind(r.vault) : r?.kind === "stable" || r?.v === "stable" ? "stable"
      : [r?.sym, r?.v].find((x) => typeof x === "string" && POOLS.some((p) => p.symbol === x)) ?? null;
    if (!k || typeof r.tx !== "string") continue;
    const pool = k === "stable" ? "*" : POOLS.find((p) => p.symbol === k)?.address ?? "";
    const tokSym = POOLS.find((p) => p.symbol === k)?.tokenSymbol ?? "";
    const d = dec(k), place = `<b>${esc(vaultName(k))}</b>`, usdc = rawOf(r.usdc), stock = rawOf(r.stock), ts = Number(r.ts) || 0;
    if (r.ev === "Deposited") rows.push({ ts, pool, place, what: esc(pt("me.ev.vDep")), detail: esc([usdc > 0n ? `${money(usdc, d)} USDC` : "", stock > 0n ? `${tok(stock)} ${tokSym}` : ""].filter(Boolean).join(" + ")), tx: r.tx });
    else if (r.ev === "WithdrawRequested") { const u = units.get(k); rows.push({ ts, pool, place, what: esc(pt("me.ev.vOut")), detail: u ? esc(pt("me.d.vOut", { n: sharesNum(u, rawOf(r.shares)).toLocaleString("en-US", { maximumFractionDigits: 2 }) })) : "", tx: r.tx }); }
    else if (r.ev === "Claimed") rows.push({ ts, pool, place, what: esc(pt("me.ev.vClaim")), detail: esc(pt("me.d.vClaim", { usd: money(usdc, d) })), tx: r.tx });
  }
  // the money in each vault now, as the vault page counts it
  const lines: string[] = [];
  for (let i = 0; i < views.length; i++) {
    const v = views[i], m = members[i]; if (!m) continue;
    const k = v.kind === "stable" ? "stable" : v.symbol!, D = v.usdcDecimals;
    const when = async (key: bigint) => { const c = await closeOfKey(v, key).catch(() => null); return c?.cutoff ? fmtTime(c.cutoff) : "?"; };
    const parts: string[] = [];
    const u = units.get(k) ?? null, n = (x: bigint) => (u ? pt("va.sh.n", { n: sharesNum(u, x).toLocaleString("en-US", { maximumFractionDigits: 2 }) }) : pt("va.sh.pct", { pct: pct(v.totalShares > 0n ? Number(x) / Number(v.totalShares) : 0, 1) }));
    if (m.shares > 0n) parts.push(pt("me.v.worth", { usd: usd(usdNum(D, payout(v.nav, v.totalShares, m.shares))), sh: n(m.shares) }));
    if (m.dep) { const l = v.legs[0]; parts.push(pt("me.v.in", { usd: usd(usdNum(D, m.dep.usdc + (l ? usdOf(m.dep.stock, l.st?.lastValue ?? 0n, D, l.den) : 0n))), time: await when(m.dep.key) })); }
    if (m.red) parts.push(pt("me.v.out", { sh: n(m.red.shares), usd: usd(usdNum(D, payout(v.nav, v.totalShares, m.red.shares))), time: await when(m.red.key) }));
    if (m.refund) parts.push(pt("me.v.refunded", { usd: usd(usdNum(D, m.refund.usdc)) }));
    if (m.owed > 0n) parts.push(pt("me.v.claim", { usd: usd(usdNum(D, m.owed)) }));
    if (!parts.length) continue;
    lines.push(`<div class="pvrow"><div><b>${esc(vaultName(k))}</b>${parts.map((p) => `<span class="note">${esc(p)}</span>`).join("")}</div><a class="btn" href="${esc(vaultHref(k))}">${esc(pt("me.v.open"))}</a></div>`);
  }
  const card = lines.length ? `<section class="card pmevault" id="pmex"><h2>${esc(pt("me.v.title"))}</h2><div class="pvrows">${lines.join("")}</div></section>` : "";
  return { card, rows };
}

// ---------------------------------------------------------------- a demo replay pool, said plainly wherever it shows
/** "18 Sep 2026" (a recorded session's New York date). */
const ymdText = (d: string | null) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "?");
/** Under the pool tabs of the pool and history pages: what a demo pool is (nothing for a live pool). */
export const poolNote = (pool: Pool | null) => {
  const d = pool?.demo; if (!d) return "";
  const file = `<a href="/api/replay-file?pool=${encodeURIComponent(pool!.address)}" target="_blank" rel="noopener">${esc(d.file || pt("demo.file"))}</a>`;
  return `<div class="card pdemo"><p><b>${esc(pt("demo.bannerHead", { name: d.name }))}</b> ${esc(pt("demo.banner", { sym: d.stock, tok: pool!.tokenSymbol, len: demoDay(d), from: ymdText(d.from), to: ymdText(d.to), n: d.sessions ?? "?", idle: durText(d.idleSecs) }))}</p><p class="note">${pt("demo.bannerSrc", { sym: esc(d.stock), file })}</p></div>`;
};
/** The history page's "second source" row: on a demo pool the recorded session it replayed, instead. */
export const sourceRow = (pool: Pool | null, s: { date: string; close: number }): { label: string; html: string } | null =>
  pool?.demo ? { label: pt("demo.srcLabel"), html: esc(pt("demo.src", { sym: pool.demo.stock, date: ymdText(s.date), px: usd(s.close) })) } : null;
/** The pool card's next-close tile: on an idle demo day, "On demand" instead of a countdown to the idle cutoff. */
export const nextCloseTile = (st: St, _now: number): { value: string; sub: string; sub2: string } | null =>
  st.pool.demo && st.open && demoIdle(st.pool.demo, st.open.cutoff) ? { value: pt("demo.idle"), sub: pt("demo.idleSub", { len: demoDay(st.pool.demo) }), sub2: "" } : null;
