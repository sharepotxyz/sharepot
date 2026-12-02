// SharePot Perp on Solana: what this site adds to the shared pages (vite.sperp.config.ts resolves "./perp-ext" here;
// perp-ext.ts is the Base version, where every hook is a no-op). Same exports as perp-ext.ts.
//   - the user lead: ordinary requests for a close stop pool.user_lead_secs before its bell (the gap is the two vaults'
//     alone), so that moment is shown next to every close still ahead and the order panel locks at it;
//   - the next close forecast (/api/vault-plan, or the chain's own queue when there is no plan): how much of each side
//     will have someone across after this close, the funding, and the same for what the visitor is typing;
//   - the two vaults' positions named in the pool's composition.
import { PublicKey } from "@solana/web3.js";
import { LOCALE, PL, POOLS, esc, fmtTime, pct, pt, tierKey, tok, usd, type St, type Tier } from "./sperp-core";
import { health, onHealth } from "./sperp-shell";
import { decodePool, getMany } from "./sperp-chain";
import { balanceChart } from "./perp-viz";
import { fetchPlan, forecastOf, loadVaults, type Plan, type PlanVault, type Vaults } from "./sperp-vault-chain";

export type OrderDraft = { tier: Tier; amount: bigint | null };
/** Two sentences side by side: a space in English, none after Chinese full stops. */
export const join = (...xs: string[]) => xs.filter(Boolean).join(PL.startsWith("zh") ? "" : " ");

/** Seconds before the user deadline when the site stops sending (the chain's clock can run a little ahead of ours). */
const MARGIN = Number(import.meta.env.VITE_SPERP_USER_MARGIN ?? 30);

// ---------------------------------------------------------------- the user lead
let lead: number | null = null, leadAsked = false;
/** The chain's clock minus the browser's, from the last pool read: the program checks the chain's clock, which can run
 *  behind or ahead of ours, so the deadline is compared on it. */
let offset = 0;
const chainNow = () => Date.now() / 1000 + offset;
const seen = (st: St) => { offset = st.now - st.readAt; };
const listeners: (() => void)[] = [];
export const onExtra = (fn: () => void) => { listeners.push(fn); };
const changed = () => listeners.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
const setLead = (x: unknown) => { if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x !== lead) { lead = x; changed(); } };
onHealth(() => setLead(health.userLeadSecs));
/** Pages without the pool's state (history, my activity) read the lead once from the pool account itself. */
const askLead = () => {
  if (leadAsked || lead != null || !POOLS[0]) return;
  leadAsked = true;
  getMany([new PublicKey(POOLS[0].address)]).then(([b]) => { if (b) setLead(decodePool(b).userLeadSecs); }).catch(() => {});
};

/** "15:40 New York time (21:40 GMT+1)": the deadline on the exchange's clock and on the viewer's. */
export const deadlineText = (ts: number) => {
  const d = new Date(ts * 1000), o = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const ny = d.toLocaleTimeString(LOCALE, { ...o, timeZone: "America/New_York" });
  const here = d.toLocaleTimeString(LOCALE, { ...o, timeZoneName: "shortOffset" }).replace(/\[(GMT[^\]]*)\]/, "$1");
  return pt("vx.when", { ny, here });
};
export const requestEnd = (cutoff: number) => cutoff - (lead ?? 0);
/** (`_now` is the caller's clock; the deadline is checked on the chain's, see `offset`.) */
export const deadlineNote = (cutoff: number, _now: number) => {
  if (lead == null) { askLead(); return ""; }
  if (!lead) return "";
  const end = cutoff - lead;
  return end > chainNow() ? pt("vx.until", { when: deadlineText(end) }) : pt("vx.ended", { when: deadlineText(end) });
};

// ---------------------------------------------------------------- the lock
/** On the browser's clock (perp.ts compares it with Date.now()): the chain's deadline less the margin. */
export const lockFrom = (st: St) => { seen(st); return st.userLead > 0 && st.open ? st.open.cutoff - st.userLead - MARGIN - offset : null; };
export const lockTexts = (st: St) => {
  if (!(st.userLead > 0 && st.open)) return null;
  const v = { when: deadlineText(st.open.cutoff - st.userLead), time: fmtTime(st.open.cutoff) };
  return { btn: pt("vx.lockBtn"), note: pt("vx.lockNote", v), pos: pt("vx.lockPos", v) };
};

// ---------------------------------------------------------------- the vaults and their plan
let plan: Plan | null = null, vaults: Vaults | null = null, planRead = false;
export async function loadExtra(st: St) {
  seen(st);
  if (lead !== st.userLead) setLead(st.userLead);
  const [p, v] = await Promise.all([fetchPlan(st.pool.address), loadVaults(st.pool, new Map(st.daysRead)).catch(() => null)]);
  plan = p; planRead = true;
  if (v) vaults = v;
}
const planFor = (st: St) => (plan && st.open && plan.pool === st.pool.address && plan.day === st.open.day ? plan : null);
/** Whether this pool has vaults at all (registered on the pool or found on-chain): without them the pool page stays as
 *  it was before the vaults. */
const hasVaults = (st: St) => st.vaults.length > 0 || !!(vaults && (vaults.stable || vaults.stock));

type Fc = { L: number; S: number; plan: Plan | null; final: boolean; userCutoff: number };
/** Both sides after the open close: the plan's forecast, or, without one, the chain's queue (today's positions plus
 *  the entries and minus the exits waiting for that close; the vaults' own moves only once they are queued). */
function forecast(st: St): Fc | null {
  if (!st.open || !hasVaults(st)) return null;
  const uc = st.open.cutoff - st.userLead, now = chainNow(), p = planFor(st);
  // final from the moment the site stops sending for this close (the deadline less the margin, as lockFrom)
  const closed = now >= uc - MARGIN;
  if (p) return { L: Number(p.forecast.long), S: Number(p.forecast.short), plan: p, final: p.final || closed, userCutoff: uc };
  let L = 0, S = 0;
  for (const t of st.tiers) {
    let out = 0n;
    for (const [d, day] of st.daysRead) if (d > st.lastSettled && d <= st.open.day && day.state !== 3 && day.state !== 4 && day.redGen[t.i] === t.gen) out += day.redQueued[t.i][0] + day.redQueued[t.i][1];
    const left = t.held + (st.waiting[t.i] ?? 0n) - (t.shares > 0n ? (out * t.held) / t.shares : 0n);
    const x = t.c * Number(left > 0n ? left : 0n);
    if (t.isLong) L += x; else S += x;
  }
  return { L, S, plan: null, final: closed, userCutoff: uc };
}
export const closeExposure = (st: St) => { const f = forecast(st); return f ? { L: f.L, S: f.S } : null; };

const price = (st: St) => Number(st.lastValue) / 1e8;
/** The vaults' positions in the pool, named as theirs (the stable vault's includes the fee shares when it is the
 *  pool's treasury: then it replaces the treasury's chip). */
export const poolChips = (st: St) => {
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
  const base = forecastOf(f.L, f.S, st.fundingBps);
  const who = (b: { payer: string; fundingBpsPerDay: number }) => (b.fundingBpsPerDay === 0 || f.L === 0 || f.S === 0 ? pt("mk.noFundingEmpty") : b.payer === "long" ? pt("mk.longsPay") : b.payer === "short" ? pt("mk.shortsPay") : pt("mk.noFunding"));
  const head = `<div class="pmkh"><h2>${esc(pt("vx.fcTitle"))}</h2>${f.final ? `<span class="pill ok">${esc(pt("vx.final"))}</span>` : `<span class="pill">${esc(pt("vx.forecast"))}</span>`}</div>`;
  const sub = `<p class="note pfcsub">${esc(join(pt("vx.fcSub", { time: fmtTime(st.open.cutoff) }), f.final ? pt(f.plan?.final ? "vx.finalNote" : "vx.finalUsers") : pt("vx.changes", { when: deadlineText(f.userCutoff) })))}</p>`;
  if (f.L + f.S === 0) return `<section class="card pfc">${head}${sub}<div class="note">${esc(pt("vx.fcEmpty"))}</div></section>`;
  const fund = `<div class="pfcfund"><span>${esc(pt("mk.funding"))}</span> <b>${esc(pt("mk.fundDay", { pct: pct(base.fundingBpsPerDay / 1e4, 3) }))}</b> <span class="note">${esc(who(base))}</span></div>`;
  // the vaults' planned moves (they are in the numbers above), or why they are not
  const moves = f.plan
    ? `<ul class="pfcv">${(["stable", "stock"] as const).map((k) => { const pv = f.plan!.vaults[k]; return pv ? `<li><b>${esc(pt(`va.name.${k}`))}</b> ${esc(actionPhrase(pv, k, st))}</li>` : ""; }).join("")}</ul>`
    : `<p class="note">${esc(pt(planRead ? "vx.noPlan" : "loading"))}</p>`;
  // what the visitor is typing, with the same formulas
  let yours = "";
  const a = draft.amount, t = draft.tier;
  if (f.final) yours = `<p class="note">${esc(pt("vx.yoursClosed"))}</p>`;
  else if (a && a > 0n && t) {
    const net = Number(a - (a * BigInt(st.feeBps)) / 10_000n) * t.c;
    const L = f.L + (t.isLong ? net : 0), S = f.S + (t.isLong ? 0 : net), g = forecastOf(L, S, st.fundingBps);
    const mine = t.isLong ? g.matchedLong : g.matchedShort;
    yours = `<div class="pfcyou"><b>${esc(pt("vx.yours", { n: tok(a), tok: st.pool.tokenSymbol, tier: pt(tierKey(t)), pct: pct(mine, 0) }))}</b><span>${esc(pt("vx.yoursFund", { pct: pct(g.fundingBpsPerDay / 1e4, 3), who: who(g) }))}</span></div>`;
  } else yours = `<p class="note">${esc(pt("vx.typeAmount"))}</p>`;
  const how = `<details class="pdecay pfchow"><summary>${esc(pt("va.how"))}</summary><div class="note">${pt("vx.how", { bps: st.fundingBps })}</div></details>`;
  return `<section class="card pfc">${head}${sub}${balanceChart(f.L, f.S, Math.min(f.L, f.S), dollars)}${fund}${yours}${moves}${how}</section>`;
}

export const rule = (st: St, i: number) => (i === 1 && st.userLead > 0 ? pt("vx.rule1", { sym: esc(st.pool.symbol), m: Math.round(st.userLead / 60) }) : null);
