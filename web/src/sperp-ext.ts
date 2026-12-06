// SharePot Perp on Solana: what this site adds to the shared pages (vite.sperp.config.ts resolves "./perp-ext" here;
// perp-ext.ts is the Base version, where every hook is a no-op). Same exports as perp-ext.ts.
//   - the user lead: ordinary requests for a close stop pool.user_lead_secs before its bell (the gap is the two vaults'
//     alone), so that moment is shown next to every close still ahead and the order panel locks at it;
//   - the next close forecast and the order preview: until that deadline they lead with what can no longer change
//     (the positions in the pool and the exits asked: an exit cannot be taken back, an entry can), and show "if every
//     entry waiting now stays" only beside it (black-box 12-03 #06: a big entry queued and taken back right before the
//     deadline made the other side's preview jump from 53 % to 89 % matched). From the deadline on the queue is final
//     and the forecast counts it, with the vaults' moves from their plan (/api/vault-plan) when it was written after
//     the deadline. The numbers come from the chain as the page reads it; the plan only adds the vaults' moves and says
//     how old it is (#11: it lagged a cancel by 2–4 minutes);
//   - the last close's tile names the token's value and the stock's official close beside it (#20), and what moved the
//     value that day: the stock's total return (the close plus any dividend going ex; since 2026-12-04, the Base pools'
//     rule) — or, for a day settled before, the issuer's multiplier the close was multiplied by;
//   - the two vaults' positions named in the pool's composition, and a wallet's vault money and requests on /me (#16);
//   - a demo replay pool (pool.demo: minutes-long days replaying SPY's recorded moves, server/solana-perp/replay.mjs):
//     a banner on the pool and history pages (poolNote), a chip, its own rule 1, its own lock (a margin before each
//     close), the recorded session in place of the second-source row, and the replayed date on the last close's tile.
//     Each pool has its own user lead (the demo pool has none).
import { PublicKey } from "@solana/web3.js";
import { LOCALE, PL, POOLS, demoDay, durText, esc, fmtDate, fmtTime, pct, pt, spct, tierKey, tok, usd, type Pool, type St, type Tier } from "./sperp-core";
import { health, onHealth } from "./sperp-shell";
import { decodePool, getMany } from "./sperp-chain";
import { balanceChart } from "./perp-viz";
import { KINDS, closeOf as vCloseOf, fetchPlan, forecastOf, loadMember, loadOpenDays, loadVaults, payout, sharesNum, usdNum, usdOf, type Plan, type PlanVault, type Vaults } from "./sperp-vault-chain";

export type OrderDraft = { tier: Tier; amount: bigint | null };
/** Two sentences side by side: a space in English, none after Chinese full stops. */
export const join = (...xs: string[]) => xs.filter(Boolean).join(PL.startsWith("zh") ? "" : " ");

/** Seconds before the user deadline when the site stops sending (the chain's clock can run a little ahead of ours). */
const MARGIN = Number(import.meta.env.VITE_SPERP_USER_MARGIN ?? 30);

// ---------------------------------------------------------------- the user lead
/** Each pool's user lead (seconds before its bell), from its own account or, for the first live pool, /api/health. */
const leads = new Map<string, number>(), leadAsked = new Set<string>();
const leadOf = (pool?: { address: string }) => leads.get((pool ?? POOLS[0])?.address ?? "") ?? null;
/** The chain's clock minus the browser's, from the last pool read: the program checks the chain's clock, which can run
 *  behind or ahead of ours, so the deadline is compared on it. */
let offset = 0;
const chainNow = () => Date.now() / 1000 + offset;
const seen = (st: St) => { offset = st.now - st.readAt; };
const listeners: (() => void)[] = [];
export const onExtra = (fn: () => void) => { listeners.push(fn); };
const changed = () => listeners.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
const setLead = (addr: string, x: unknown) => { if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && leads.get(addr) !== x) { leads.set(addr, x); changed(); } };
onHealth(() => { if (POOLS[0]) setLead(POOLS[0].address, health.userLeadSecs); });
/** Pages without the pool's state (history, my activity) read a pool's lead once from the pool account itself. */
const askLead = (pool?: { address: string }) => {
  const a = (pool ?? POOLS[0])?.address;
  if (!a || leadAsked.has(a) || leads.has(a)) return;
  leadAsked.add(a);
  getMany([new PublicKey(a)]).then(([b]) => { if (b) setLead(a, decodePool(b).userLeadSecs); }).catch(() => {});
};

/** "15:40 New York time (21:40 GMT+1)": the deadline on the exchange's clock and on the viewer's. */
export const deadlineText = (ts: number) => {
  const d = new Date(ts * 1000), o = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const ny = d.toLocaleTimeString(LOCALE, { ...o, timeZone: "America/New_York" });
  const here = d.toLocaleTimeString(LOCALE, { ...o, timeZoneName: "shortOffset" }).replace(/\[(GMT[^\]]*)\]/, "$1");
  return pt("vx.when", { ny, here });
};
/** (`pool`: the pool of that close, each has its own lead; the first live pool's when not given.) */
export const requestEnd = (cutoff: number, pool?: { address: string; retired?: boolean }) => cutoff - (leadOf(pool) ?? 0);
/** (`_now` is the caller's clock; the deadline is checked on the chain's, see `offset`.) */
export const deadlineNote = (cutoff: number, _now: number, pool?: { address: string; retired?: boolean; demo?: Pool["demo"] }) => {
  // a demo day nobody has used yet: its close comes about daySecs after the first request, not at this cutoff
  if (pool?.demo) return demoIdle(pool.demo, cutoff) ? pt("demo.idleNote", { len: demoDay(pool.demo), time: fmtTime(cutoff) }) : "";
  const lead = leadOf(pool);
  if (lead == null) { askLead(pool); return ""; }
  if (!lead) return "";
  const end = cutoff - lead;
  return end > chainNow() ? pt("vx.until", { when: deadlineText(end) }) : pt("vx.ended", { when: deadlineText(end) });
};

// ---------------------------------------------------------------- the lock
/** On the browser's clock (perp.ts compares it with Date.now()): the chain's deadline less the margin. A demo pool's
 *  days are minutes long: the site stops sending a margin before each close (at most a quarter of a day), not the
 *  shared 5 minutes. */
const demoMargin = (st: St) => Math.min(MARGIN, Math.floor((st.pool.demo?.daySecs ?? 0) / 4));
/** A demo day still at its idle cutoff (nobody has asked anything of it): the replay job moves its close to about
 *  daySecs after the first request (server/solana-perp/replay.mjs onDemandPlan). */
const demoIdle = (d: { daySecs: number }, cutoff: number) => cutoff - chainNow() > d.daySecs + 60;
/** The close an entry or exit fills at, in the order card and the sent messages: on an idle demo day, "this demo day
 *  (about 5 min after its first request)" rather than the idle cutoff it will not reach. Null: the open day's time. */
/** The order card starts on Hedge: the Solana entry's story is a SPYx holder locking its dollar value. */
export const defaultTier: string | null = "tier.S1";
export const closeTime = (st: St) => (st.pool.demo && st.open && demoIdle(st.pool.demo, st.open.cutoff) ? pt("demo.closeAt", { len: demoDay(st.pool.demo) }) : null);
/** The pool card's next-close tile: on an idle demo day, "On demand" instead of a countdown to the idle cutoff. */
export const nextCloseTile = (st: St, _now: number) =>
  st.pool.demo && st.open && demoIdle(st.pool.demo, st.open.cutoff) ? { value: pt("demo.idle"), sub: pt("demo.idleSub", { len: demoDay(st.pool.demo) }), sub2: "" } : null;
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

// ---------------------------------------------------------------- the vaults, their plan, the last close
let plan: Plan | null = null, vaults: Vaults | null = null, planRead = false;
/** The settled close the last close's tile names: the stock's official close, the day's move (value ÷ previous value
 *  − 1) and dividend going ex (the total-return rule), or the issuer's multiplier (a day settled before 2026-12-04). */
let lastClose: { pool: string; day: number; close: number | null; multiplier: string | null; move: number | null; dividend: number; date: string | null } | null = null;
let finalAt = 0, finalTimer = 0;
export async function loadExtra(st: St) {
  seen(st);
  setLead(st.pool.address, st.userLead);
  const [p, v] = await Promise.all([fetchPlan(st.pool.address), loadVaults(st.pool, new Map(st.daysRead)).catch(() => null), loadLastClose(st)]);
  plan = p; planRead = true;
  if (v) vaults = v;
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
/** The official close, the move and the dividend (or the multiplier) of the pool's last settled close, from the site's
 *  days (its evidence summary and the settled event's previous value); read again only when another close has settled. */
async function loadLastClose(st: St) {
  const d = st.settled?.day;
  if (!d || (lastClose && lastClose.pool === st.pool.address && lastClose.day === d)) return;
  try {
    const r = await fetch(`/api/days?pool=${encodeURIComponent(st.pool.address)}`, { headers: { accept: "application/json" } });
    const j = r.ok ? await r.json() : null;
    if (!Array.isArray(j?.days)) return;
    const row = j.days.find((x: any) => x?.day === d), ev = row?.evidence;
    const close = typeof ev?.close === "number" && ev.close > 0 ? ev.close : null;
    const tr = ev?.rule === "total-return";
    const multiplier = !tr && typeof ev?.multiplier === "string" && /^\d{1,6}(\.\d{1,30})?$/.test(ev.multiplier) ? ev.multiplier : null;
    const v = Number(row?.value), pv = Number(row?.prevValue);
    const move = tr && v > 0 && pv > 0 ? v / pv - 1 : null;
    const div = Number(ev?.sessions?.[ev.sessions.length - 1]?.dividend);
    const date = ev?.sessions?.[ev.sessions.length - 1]?.date;
    lastClose = { pool: st.pool.address, day: d, close, multiplier, move, dividend: tr && div > 0 ? div : 0, date: typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null };
  } catch { /* the tile then shows the date only */ }
}
const planFor = (st: St) => (plan && st.open && plan.pool === st.pool.address && plan.day === st.open.day ? plan : null);
/** Whether this pool has vaults at all (registered on the pool or found on-chain): without them the pool page stays as
 *  it was before the vaults. */
const hasVaults = (st: St) => st.vaults.length > 0 || !!(vaults && (vaults.stable || vaults.stock));

/** A plan older than this is said to be old (the keeper writes one every couple of minutes while a day is open). */
const PLAN_OLD = 5 * 60;
/** "just now" / "3 min ago", on the chain's clock (the plan's `at` is the chain's time of the run that wrote it). */
const ago = (secs: number) => (secs < 60 ? pt("vx.ago0") : pt("vx.agoM", { m: Math.floor(secs / 60) }));

type Side = { L: number; S: number };
type Fc = {
  /** What the card and the order preview lead with: `firm` until the user deadline; from it on every request queued
   *  on-chain, plus the vaults' planned moves while they are not placed yet (`fromPlan`: a plan written after the
   *  deadline, not older than PLAN_OLD; once they are placed the chain has them). */
  main: Side;
  /** The positions in the pool now, plus entries of an earlier close still waiting (they can no longer be taken back),
   *  minus every exit asked for this close or before (an exit cannot be taken back). */
  firm: Side;
  /** `firm` plus every entry waiting for this close: each can still be taken back until the user deadline. */
  queue: Side;
  plan: Plan | null; planAge: number | null; fromPlan: boolean;
  /** The user deadline has passed on the chain's clock: no user can change this close any more. */
  final: boolean;
  /** The site sends nothing more for this close (the deadline less the margin, as lockFrom). */
  locked: boolean;
  userCutoff: number;
};
/** Both sides after the open close, from the chain's own days (each side: Σ multiple × tokens over its tiers). */
function chainSides(st: St): { firm: Side; queue: Side } {
  const open = st.open!, firm = { L: 0, S: 0 }, queue = { L: 0, S: 0 };
  for (const t of st.tiers) {
    let out = 0n, earlier = 0n, waiting = 0n;
    for (const [d, day] of st.daysRead) {
      if (d <= st.lastSettled || d > open.day || day.state === 3 || day.state === 4) continue;
      if (day.redGen[t.i] === t.gen) out += day.redQueued[t.i][0] + day.redQueued[t.i][1];
      const dep = day.batches[t.i][0].depIn + day.batches[t.i][1].depIn;
      if (d < open.day) earlier += dep; else waiting += dep;
    }
    const outTok = t.shares > 0n ? (out * t.held) / t.shares : 0n;
    const add = (s: Side, x: bigint) => { const v = t.c * Number(x > 0n ? x : 0n); if (t.isLong) s.L += v; else s.S += v; };
    add(firm, t.held + earlier - outTok);
    add(queue, t.held + earlier + waiting - outTok);
  }
  return { firm, queue };
}
function forecast(st: St): Fc | null {
  if (!st.open || !hasVaults(st)) return null;
  const uc = st.open.cutoff - st.userLead, now = chainNow(), p = planFor(st);
  const final = st.userLead > 0 && now >= uc, locked = now >= uc - MARGIN;
  const { firm, queue } = chainSides(st);
  // from the deadline on the queue is what the close will see; until the vaults have placed their orders, a plan written
  // after the deadline (so from the final queue) and still fresh adds their planned moves
  const planAge = p ? Math.max(0, now - p.at) : null;
  const fromPlan = final && !!p && !p.final && p.at >= uc && (planAge ?? Infinity) <= PLAN_OLD;
  const main = !final ? firm : fromPlan ? { L: Number(p!.forecast.long), S: Number(p!.forecast.short) } : queue;
  return { main, firm, queue, plan: p, planAge, fromPlan, final, locked, userCutoff: uc };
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
/** The last settled close's tile: the pool settles on the token's value, which moves each day by the stock's total
 *  return, so the tile is named for the token, with the stock's official close beside it (as /history shows both) and
 *  that day's move — with the dividend going ex when there was one. A day settled before 2026-12-04 (the close × the
 *  issuer's multiplier) shows its multiplier instead. */
export const lastCloseTile = (st: St) => {
  if (!st.settled) return null;
  const c = lastClose && lastClose.pool === st.pool.address && lastClose.day === st.settled.day ? lastClose : null;
  const m = c?.multiplier ? Number(c.multiplier).toLocaleString("en-US", { maximumFractionDigits: 6 }) : null;
  // a dividend is shown to the tenth of a cent it is paid in (SPY: $1.904), not rounded to cents
  const d = "$" + (c?.dividend ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const sym = st.pool.demo ? "SPY" : st.pool.symbol;
  const tr = c?.move != null ? pt(c.dividend > 0 ? "vx.lastTrDiv" : "vx.lastTr", { pct: spct(c.move, 2), sym, d }) : "";
  // a demo day replays a past session: the tile names that session's date, not today's
  if (st.pool.demo) return { label: pt("vx.lastValue", { tok: st.pool.tokenSymbol }), sub: c?.close != null && c.date ? pt("demo.lastClose", { date: ymdText(c.date), px: usd(c.close) }) : fmtTime(st.settled.cutoff), sub2: tr };
  return {
    label: pt("vx.lastValue", { tok: st.pool.tokenSymbol }),
    sub: c?.close != null ? pt("vx.lastClose", { date: fmtDate(st.settled.cutoff), sym: st.pool.symbol, px: usd(c.close) }) : fmtDate(st.settled.cutoff),
    sub2: m ? pt("vx.lastMult", { m }) : tr,
  };
};
/** The vaults' positions in the pool, named as theirs (the stable vault's includes the fee shares when it is the
 *  pool's treasury: then it replaces the treasury's chip). */
export const poolChips = (st: St) => {
  if (st.pool.demo) return `<span class="pchip pdemochip">${esc(pt("demo.chip", { len: demoDay(st.pool.demo) }))}</span>`;
  if (!vaults) return "";
  const chip = (k: "stable" | "stock") => {
    const v = vaults![k]; if (!v) return "";
    const t = v.inPool + v.feeTok; if (t <= 0n) return "";
    return `<span class="pchip">${pt(`vx.chip.${k}`, { usd: esc(usd((Number(t) / 1e8) * price(st))), tier: esc(pt(tierKey(st.tiers[v.v.tier] ?? { isLong: k === "stock", c: 1 }))) })}</span>`;
  };
  return chip("stable") + chip("stock");
};
export const treasuryShown = (st: St) => !(vaults?.stable && vaults.stable.authority === st.treasury);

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
    ? join(pt("vx.fcSubFinal", { time: fmtTime(st.open.cutoff) }), pt(f.plan?.final ? "vx.finalNote" : f.fromPlan ? "vx.finalUsers" : "vx.finalChain"))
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
  if (f.plan) {
    const list = (["stable", "stock"] as const).map((k) => { const pv = f.plan!.vaults[k]; return pv ? `<li><b>${esc(pt(`va.name.${k}`))}</b> ${esc(actionPhrase(pv, k, st))}</li>` : ""; }).join("");
    const age = ago(f.planAge ?? 0);
    const headTxt = f.plan.final ? pt("vx.planPlaced", { age }) : f.final ? pt("vx.planGap", { age }) : pt("vx.planHead", { age });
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

export const rule = (st: St, i: number) => {
  const d = st.pool.demo;
  if (d && i === 1) return pt("demo.rule1", { len: esc(demoDay(d)), from: esc(ymdText(d.from)), to: esc(ymdText(d.to)), n: d.sessions ?? "?", s: st.dispute, m: demoMargin(st), idle: esc(durText(d.idleSecs)) });
  return i === 1 && st.userLead > 0 ? pt("vx.rule1", { sym: esc(st.pool.symbol), m: Math.round(st.userLead / 60) }) : null;
};

// ---------------------------------------------------------------- a demo replay pool, said plainly wherever it shows
/** "18 Sep 2026" (a recorded session's New York date). */
const ymdText = (d: string | null) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "?");
/** Under the pool tabs of the pool and history pages: what a demo pool is (nothing for a live pool). */
export const poolNote = (pool: Pool | null) => {
  const d = pool?.demo; if (!d) return "";
  const file = `<a href="/api/replay-file?pool=${encodeURIComponent(pool!.address)}" target="_blank" rel="noopener">${esc(d.file || pt("demo.file"))}</a>`;
  return `<div class="card pdemo"><p><b>${esc(pt("demo.bannerHead", { name: d.name }))}</b> ${esc(pt("demo.banner", { len: demoDay(d), from: ymdText(d.from), to: ymdText(d.to), n: d.sessions ?? "?", idle: durText(d.idleSecs) }))}</p><p class="note">${pt("demo.bannerSrc", { file })}</p></div>`;
};
/** The history page's "second source" row: on a demo pool the recorded session it replayed, instead. */
export const sourceRow = (pool: Pool | null, s: { date: string; close: number }): { label: string; html: string } | null =>
  pool?.demo ? { label: pt("demo.srcLabel"), html: esc(pt("demo.src", { date: ymdText(s.date), px: usd(s.close) })) } : null;

// ---------------------------------------------------------------- /me: the wallet's vaults
export type MeRow = { ts: number; pool: string; place: string; what: string; detail: string; tx: string | null };
type VRow = { sym: string; pool: string; kind: number; ev: string; ts: number | null; tx: string; day: number | null; usdc: string | null; stock: string | null; shares: string | null };
const KN = ["stable", "stock"] as const;
const rawOf = (x: unknown) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? BigInt(x) : 0n);
/** /me for `who`: a card with its money in each vault now (from the chain: worth, going in, coming out, to claim) and its
 *  vault requests for the history (the site's index: deposits, withdrawals asked, claims; bookings are bookkeeping). */
export async function meExtra(who: string): Promise<{ card: string; rows: MeRow[] } | null> {
  const [act, held] = await Promise.all([
    fetch(`/api/vault-activity/${encodeURIComponent(who)}?limit=200`, { headers: { accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    Promise.all(POOLS.map(async (pool) => {
      const vs = await loadVaults(pool);
      await loadOpenDays(pool, vs.pool, vs.days);
      return { pool, vs, members: await Promise.all(KINDS.map(async (k) => { const w = k === 0 ? vs.stable : vs.stock; return w ? { w, m: await loadMember(w, who) } : null; })) };
    })).catch(() => null),
  ]);
  if (!act && !held) return null;
  const T = (p: string) => POOLS.find((x) => x.address === p)?.tokenSymbol ?? "";
  const dec = (pool: string, kind: number) => held?.find((h) => h.pool.address === pool)?.members[kind]?.w.v.usdcDecimals ?? 6;
  const money = (raw: bigint, d: number) => usd(Number(raw) / 10 ** d);
  const rows: MeRow[] = [];
  for (const r of (Array.isArray(act?.rows) ? act.rows : []) as VRow[]) {
    if (typeof r?.pool !== "string" || (r.kind !== 0 && r.kind !== 1) || typeof r.tx !== "string") continue;
    const d = dec(r.pool, r.kind), place = `${esc(r.sym)} · <b>${esc(pt(`va.name.${KN[r.kind]}`))}</b>`, usdc = rawOf(r.usdc), stock = rawOf(r.stock), ts = Number(r.ts) || 0;
    if (r.ev === "Deposited") rows.push({ ts, pool: r.pool, place, what: esc(pt("me.ev.vDep")), detail: esc([usdc > 0n ? `${money(usdc, d)} USDC` : "", stock > 0n ? `${tok(stock)} ${T(r.pool)}` : ""].filter(Boolean).join(" + ")), tx: r.tx });
    else if (r.ev === "WithdrawRequested") rows.push({ ts, pool: r.pool, place, what: esc(pt("me.ev.vOut")), detail: esc(pt("me.d.vOut", { n: (Number(rawOf(r.shares)) / 10 ** (6 + d)).toLocaleString("en-US", { maximumFractionDigits: 2 }) })), tx: r.tx });
    else if (r.ev === "Claimed") rows.push({ ts, pool: r.pool, place, what: esc(pt("me.ev.vClaim")), detail: esc(pt("me.d.vClaim", { usd: money(usdc, d) })), tx: r.tx });
  }
  // the money in each vault now, as the vault page counts it
  const lines: string[] = [];
  for (const h of held ?? []) for (const x of h.members) {
    if (!x) continue;
    const { w, m } = x, v = w.v, n = KN[w.kind], when = async (d: number) => { const c = await vCloseOf(h.pool, d, h.vs.days).catch(() => null); return c ? fmtTime(c.cutoff) : "?"; };
    const parts: string[] = [];
    if (m.shares > 0n) parts.push(pt("me.v.worth", { usd: usd(usdNum(v, payout(w.nav, v.totalShares, m.shares))), n: sharesNum(v, m.shares).toLocaleString("en-US", { maximumFractionDigits: 2 }) }));
    if (m.dep) parts.push(pt("me.v.in", { usd: usd(usdNum(v, m.dep.usdc + usdOf(v, m.dep.stock, h.vs.pool.lastValue))), time: await when(m.dep.day) }));
    if (m.red) parts.push(pt("me.v.out", { n: sharesNum(v, m.red.shares).toLocaleString("en-US", { maximumFractionDigits: 2 }), usd: usd(usdNum(v, payout(w.nav, v.totalShares, m.red.shares))), time: await when(m.red.day) }));
    if (m.owed > 0n) parts.push(pt("me.v.claim", { usd: usd(usdNum(v, m.owed)) }));
    if (!parts.length) continue;
    lines.push(`<div class="pvrow"><div><b>${esc(POOLS.length > 1 ? `${h.pool.symbol} · ${pt(`va.name.${n}`)}` : pt(`va.name.${n}`))}</b>${parts.map((p) => `<span class="note">${esc(p)}</span>`).join("")}</div><a class="btn" href="/vault?v=${n}">${esc(pt("me.v.open"))}</a></div>`);
  }
  const card = lines.length ? `<section class="card pmevault" id="pmex"><h2>${esc(pt("me.v.title"))}</h2><div class="pvrows">${lines.join("")}</div></section>` : "";
  return { card, rows };
}
