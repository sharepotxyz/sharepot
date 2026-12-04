// SharePot vaults on Base (/vault): the stable vault (USDC in, 0x: it fills the short side of whichever pool has longs
// crowded; listed in every pool, so fee-free) and one stock vault per stock (USDC and/or that stock in, 0.5x to 1x: it
// fills the long side of its pool when shorts are crowded); tabs pick one (?v=stable or ?v=<SYMBOL>). Money first:
// what the member's share is worth now and what is on its way in or out, then the vault itself (share price, size,
// exposure now and why, per pool for the stable vault; its limits and keys folded away, with a link to the docs page's
// "Vaults: safety" for what the keeper and the desk can and cannot do), what it did at each close; deposit and
// withdraw on the right. Every number is read from the contracts here (bvault-chain.ts);
// the keeper's plan (/api/vault-plan) only says why. Same look and behaviour as the Solana page (sperp-vault.ts).
import type { Address } from "viem";
import { ALL_POOLS, PL, POOLS, TESTNET, addrLink, symbolList, epoch, erc20, errText, esc, fmtDate, fmtTime, geo, noSend, pct, pt, tok, txLink, usd, type Ep, type Pool } from "./perp-core";
import { health, mountShell, onHealth, onSession, refreshWallet, vaultAddr } from "./perp-shell";
import type { Session } from "./wallet-evm";
import { closeOfKey, evRaw, fetchPlan, fetchVaultEvents, loadMember, loadVault, payout, perUnit, planOfPool, sharesFor, sharesNum, signedRaw, stableAbi, stockAbi, unitOf, usdNum, usdOf,
  firstClose, vaultCloses, type FirstClose, type KeyClose, type Leg, type VClose, type MemberView, type Plan, type PlanVault, type VEvent, type VEvents, type VaultView } from "./bvault-chain";
import { deadlineText, join } from "./perp-ext";

// ---------------------------------------------------------------- state
/** "stable" or a stock's symbol. */
const pickFromUrl = () => {
  const q = new URLSearchParams(location.search), v = (q.get("v") ?? "").trim();
  if (v === "stable") return "stable";
  const sym = (v === "stock" ? q.get("s") ?? "" : v).toUpperCase();
  return POOLS.some((p) => p.symbol === sym) ? sym : "stable";
};
let kind = pickFromUrl();
let session: Session | null = null;
const views = new Map<string, VaultView | null>(), members = new Map<string, MemberView | null>(), events = new Map<string, VEvents | null>(), earned = new Map<string, Earned[] | null>();
/** Each vault's first close (a share's unit), from the site's index or the chain (bvault-chain firstClose). */
const firsts = new Map<string, FirstClose | null>();
/** Each vault's closes, from the chain (bvault-chain vaultCloses): the share price and the flows at each. */
const vcloses = new Map<string, VClose[] | null>();
/** The closes of the keys shown (a member's requests, the key a request now goes into), by "<vault>:<key>". */
const keyCloses = new Map<string, KeyClose>();
/** The stock vaults' closes (perp day → its cutoff), for the history's dates. */
const dayCutoff = new Map<string, number>();
let plan: Plan | null = null, loadErr = "", lastOkAt = 0, loading = false;
let mode: "deposit" | "withdraw" = "deposit", usdcStr = "", stockStr = "", wPct = 0, wUsdStr = "", wBy: "pct" | "usd" = "pct";
let busy = false;
const msgs: Record<string, string> = {};

const view = () => views.get(kind) ?? null;
const isStable = () => kind === "stable";
const poolOfKind = (k: string): Pool | null => POOLS.find((p) => p.symbol === k) ?? null;
/** The chain's clock now: its value at the last read plus the time since. */
const chainNow = () => { const v = view(); return v ? v.now + (Date.now() / 1000 - v.readAt) : Date.now() / 1000; };
const usd4 = (x: number) => "$" + x.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
/** Raw shares in one shown share ($1.00 at the vault's first close), null while that is not known (bvault-chain unitOf). */
const unit = (v: VaultView) => unitOf(v.usdcDecimals, firsts.get(kind) ?? null, v.totalShares);
/** USD per shown share now; 1 before the first close (no shares yet); null when the unit is not known. */
const sharePx = (v: VaultView) => { if (v.totalShares === 0n) return 1; const u = unit(v); return u ? perUnit(u, v.usdcDecimals, v.nav, v.totalShares) : null; };
/** "1,234.56 shares", or, while a share's unit is not known, "12.3% of the vault". */
const sh = (v: VaultView, raw: bigint) => { const u = unit(v); return u ? pt("va.sh.n", { n: sharesNum(u, raw).toLocaleString("en-US", { maximumFractionDigits: 2 }) }) : pt("va.sh.pct", { pct: pct(v.totalShares > 0n ? Number(raw) / Number(v.totalShares) : 0, 1) }); };
const xOf = (x: number) => `${Number(Math.max(0, x).toFixed(2))}x`;
const money = (v: VaultView, raw: bigint) => usd(usdNum(v.usdcDecimals, raw));
/** What `shares` of the vault are worth now, in USDC raw units: what a close at today's value would pay them. */
const worth = (v: VaultView, shares: bigint) => payout(v.nav, v.totalShares, shares);
const vName = (k: string) => (k === "stable" ? pt("va.name.stable") : pt("va.name.stockOf", { sym: k }));
const tierName = (stable: boolean) => pt(stable ? "tier.S1" : "tier.L1");
const legUsd = (v: VaultView, l: Leg, tokens: bigint) => usdOf(tokens, l.st?.lastValue ?? 0n, v.usdcDecimals, l.den);
const lastPx = (l: Leg) => Number(l.st?.lastValue ?? 0n) / 1e8;

/** A decimal string with at most `dec` places → raw units; null when not a positive amount written that way. */
function parseUnits(s: string, dec: number): bigint | null {
  const m = s.trim().match(/^(\d*)(?:\.(\d*))?$/);
  if (!m || (!m[1] && !m[2]) || (m[2] ?? "").length > dec) return null;
  const v = BigInt(m[1] || "0") * 10n ** BigInt(dec) + BigInt((m[2] ?? "").padEnd(dec, "0") || "0");
  return v > 0n ? v : null;
}
/** Why `s` is not an amount to send, in the words of what was typed ("" when it is one, or nothing is typed). */
function amountWhy(s: string, dec: number): string {
  const t = s.trim();
  if (!t || parseUnits(t, dec) != null) return "";
  if (t.includes(",")) return pt("ord.badAmt");
  if (/^[-−]/.test(t)) return pt("va.err.negative");
  const m = t.match(/^(\d*)(?:\.(\d*))?$/);
  if (m && (m[1] || m[2])) return (m[2] ?? "").length > dec ? pt("va.err.decimals", { n: dec }) : pt("va.err.zero");
  return pt("va.err.notNumber");
}
const rawStr = (raw: bigint, dec: number) => { const s = raw.toString().padStart(dec + 1, "0"); const f = s.slice(-dec).replace(/0+$/, ""); return s.slice(0, -dec) + (f ? "." + f : ""); };

// ---------------------------------------------------------------- reads
const kc = (v: VaultView, key: bigint) => keyCloses.get(`${v.address}:${key}`) ?? null;
async function keyClose(v: VaultView, key: bigint) { const c = await closeOfKey(v, key).catch(() => null); if (c) keyCloses.set(`${v.address}:${key}`, c); }
async function refresh() {
  const k = kind, addr = vaultAddr(k);
  if (!addr) { render(); return; }
  loading = true;
  try {
    const [v, p] = await Promise.all([loadVault(k === "stable" ? "stable" : "stock", addr as Address, k === "stable" ? null : k), fetchPlan()]);
    // a share's unit before the first numbers are shown (kept in this browser once found: one read the first time)
    if (!firsts.get(k)) firsts.set(k, await firstClose(v).catch(() => null));
    views.set(k, v); plan = p; loadErr = ""; lastOkAt = Date.now();
    if (v.reqKey) await keyClose(v, v.reqKey);
  } catch (e) { loadErr = errText(e); loading = false; render(); return; }
  render();
  const v = views.get(k)!;
  await Promise.all([
    (async () => {
      try { members.set(k, session ? await loadMember(v, session.address as Address) : null); } catch { /* the next refresh retries */ }
      const m = members.get(k);
      for (const key of [m?.dep?.key, m?.red?.key, m?.refund?.key]) if (key) await keyClose(v, key);
    })(),
    loadHistory(k, v),
  ]);
  loading = false;
  if (k === kind) render();
  refreshWallet();
}
/** Per close, what the keeper's history says the vault earned there (GET /api/vault-history), when it says it. */
type Earned = { key: number; cutoff: number; priceUsd: bigint | null; fundingUsd: bigint; feesUsd: bigint };
async function loadHistory(k: string, v: VaultView) {
  const [cl, ev, h] = await Promise.all([vaultCloses(v).catch(() => null), fetchVaultEvents(k), fetch(`/api/vault-history?${k === "stable" ? "v=stable" : `s=${encodeURIComponent(k)}`}`, { headers: { accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)).catch(() => null)]);
  events.set(k, ev);
  if (cl || !vcloses.get(k)) vcloses.set(k, cl);
  earned.set(k, Array.isArray(h?.closes) ? h.closes.map((c: any): Earned | null => {
    // a close: its key (cutoff for the stable vault, perp day for a stock vault), its parts in USDC raw (signed),
    // either at the top or per pool (the stable vault: summed over its pools)
    // (the keeper's stock vault records carry the perp day as `day` and its cutoff as `key`)
    const key = Number(k === "stable" ? c?.key ?? c?.cutoff : c?.day ?? c?.key), cutoff = Number(k === "stable" ? key : c?.cutoff ?? c?.key ?? 0);
    if (!Number.isSafeInteger(key)) return null;
    const parts = c?.pools && typeof c.pools === "object" ? Object.values(c.pools) as any[] : [c];
    const sum = (f: string) => parts.reduce((s: bigint | null, x: any) => { const r = signedRaw(x?.[f]); return r == null ? s : (s ?? 0n) + r; }, null as bigint | null);
    return { key, cutoff, priceUsd: sum("priceUsd"), fundingUsd: sum("fundingUsd") ?? 0n, feesUsd: sum("feesUsd") ?? 0n };
  }).filter((x: Earned | null): x is Earned => !!x) : null);
  // a stock vault's closes are perp days: their dates
  if (k !== "stable" && cl) {
    const pool = v.legs[0]?.pool, want = [...new Set(cl.map((c) => Number(c.key)))].filter((d) => d > 0 && !dayCutoff.has(`${k}:${d}`)).slice(-60);
    if (pool) await Promise.all(want.map(async (d) => { const e: Ep | null = await epoch(pool, d).catch(() => null); if (e) dayCutoff.set(`${k}:${d}`, e.cutoff); }));
  }
}

// ---------------------------------------------------------------- page parts
/** Why a request of `key` is still waiting, one line ("" before its bell). */
function waitLine(v: VaultView, key: bigint) {
  const c = kc(v, key), now = chainNow();
  if (!c || !c.cutoff || now < c.cutoff) return "";
  // the guard holds the close, or (stable vault) a pool is late: the vault card says why, at length
  if (v.hold) return pt("va.wait.held");
  if (v.kind === "stable" && v.waiting?.why && v.waiting.why >= 5) return pt("va.wait.late");
  if (v.kind === "stable") return pt("va.wait.session");
  return pt(c.ep?.state === 3 ? "va.wait.keeper" : "va.wait.price");
}
const closeTime = (v: VaultView, key: bigint) => { const c = kc(v, key); return c?.cutoff ? fmtTime(c.cutoff) : "…"; };
/** "at the 2 Dec closes (NVDAc $180.00, …)": the values the member's worth is counted at. */
function atLine(v: VaultView) {
  const legs = v.legs.filter((l) => !l.removed && l.st?.settled);
  if (!legs.length) return pt("va.you.atNone");
  const date = fmtDate(Math.max(...legs.map((l) => l.st!.settled!.cutoff)));
  return pt("va.you.at", { date, list: legs.map((l) => `${l.pool?.tokenSymbol ?? "?"} ${usd(lastPx(l))}`).join(PL.startsWith("zh") ? "、" : ", ") });
}

function youCard(v: VaultView) {
  const h = `<h2>${esc(pt(isStable() ? "va.you.title.stable" : "va.you.title.stock", { sym: kind }))}</h2>`;
  if (!session) return `<section class="card pvyou">${h}<div class="note">${esc(pt("va.you.connect"))}</div></section>`;
  const m = members.get(kind);
  if (!m) return `<section class="card pvyou">${h}<div class="note">…</div></section>`;
  const rows: string[] = [];
  if (m.dep) {
    const l = v.legs[0], val = m.dep.usdc + (v.kind === "stock" && l ? legUsd(v, l, m.dep.stock) : 0n);
    const parts = [m.dep.usdc > 0n ? `${money(v, m.dep.usdc)} USDC` : "", m.dep.stock > 0n ? `${tok(m.dep.stock)} ${l?.pool?.tokenSymbol ?? ""}` : ""].filter(Boolean).join(" + ");
    rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.in", { usd: money(v, val) }))}</b><span class="note">${esc(join(m.dep.stock > 0n ? pt("va.you.inAtParts", { parts, time: closeTime(v, m.dep.key) }) : pt("va.you.inAt", { time: closeTime(v, m.dep.key) }), waitLine(v, m.dep.key)))}</span></div></div>`);
  }
  // a deposit paid back instead of priced (a pool holding the vault's assets was removed while it was pending)
  if (m.refund) rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.refunded", { usd: money(v, m.refund.usdc) }))}</b><span class="note">${esc(pt("va.you.refundedWhy", { time: closeTime(v, m.refund.key) }))}</span></div></div>`);
  else if (m.dep && v.refundThrough > 0n && m.dep.key <= v.refundThrough) rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.willRefund"))}</b><span class="note">${esc(pt("va.you.willRefundWhy", { time: closeTime(v, m.dep.key) }))}</span></div></div>`);
  if (m.red) rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.out", { sh: sh(v, m.red.shares), usd: money(v, worth(v, m.red.shares)) }))}</b><span class="note">${esc(join(pt("va.you.outAt", { time: closeTime(v, m.red.key) }), waitLine(v, m.red.key)))}</span></div></div>`);
  if (m.owed > 0n) {
    const liquid = v.usdcHeld >= v.pendingUsdc + m.owed;
    rows.push(`<div class="pvrow ok"><div><b>${esc(pt("va.you.claim", { usd: money(v, m.owed) }))}</b>${liquid ? "" : `<span class="note">${esc(pt("va.err.notLiquid"))}</span>`}</div><button class="primary" id="pvclaim" ${busy || noSend() || !liquid ? "disabled" : ""}>${esc(pt("va.claim"))}</button></div>`);
  }
  if (m.unbooked && m.owed === 0n) rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.syncH"))}</b><span class="note">${esc(pt("va.you.sync"))}</span></div><button id="pvsync" ${busy || noSend() ? "disabled" : ""}>${esc(pt("va.sync"))}</button></div>`);
  const big = m.shares === 0n ? `<div class="note">${esc(pt(rows.length ? "va.you.noShares" : "va.you.none"))}</div>`
    : `<div class="pvbig">${esc(money(v, worth(v, m.shares)))}</div><div class="pvbigsub">${esc(pt("va.you.shares", { sh: sh(v, m.shares), at: atLine(v) }))}</div>`;
  return `<section class="card pvyou">${h}${big}${rows.length ? `<div class="pvrows">${rows.join("")}</div>` : ""}${msgs.you ? `<div class="note pmsg">${msgs.you}</div>` : ""}</section>`;
}

/** How far the plan's sentence can be trusted: its age, and whether the queue it read can still change. */
function planNote() {
  // a plan about a close that is no longer ahead (or about none) says nothing about now
  if (!plan || !plan.pools.length || chainNow() >= plan.cutoff) return "";
  const now = chainNow(), age = Math.max(0, now - plan.at), a = age < 60 ? pt("vx.ago0") : pt("vx.agoM", { m: Math.floor(age / 60) });
  const v = view(), pp = v && v.kind === "stock" && v.legs[0]?.pool ? planOfPool(plan, v.legs[0].pool.address) : null;
  const placed = pp ? pp.final : plan.final, uc = pp?.userCutoff ?? plan.userCutoff;
  const txt = placed ? pt("va.planPlaced", { age: a }) : now >= uc ? pt("va.planGap", { age: a }) : pt("va.planQueue", { age: a });
  return `<p class="note pvplan">${esc(txt)}${age > 300 ? ` <span class="warn">${esc(pt("va.planOld", { m: Math.floor(age / 60) }))}</span>` : ""}</p>`;
}
/** The keeper's word for this vault in `pool`, in our words: why it is in or out, or where its money is without a plan. */
function whyLine(stable: boolean, l: Leg) {
  const n = stable ? "stable" : "stock", pp0 = l.pool ? planOfPool(plan, l.pool.address) : null, pp = pp0 && l.st?.open && pp0.day === l.st.open.day ? pp0 : null, pv: PlanVault | null = pp ? (stable ? pp.stable : pp.stock) : null, sym = l.pool?.symbol ?? "?";
  if (pp && pv) {
    const L = Number(pp.others.long), S = Number(pp.others.short), r = L + S > 0 ? Math.abs(L - S) / (L + S) : 0;
    const streak = stable ? pp.streak.long : pp.streak.short;
    return pt(`va.why.${n}.${pv.action}${pv.action === "wait" && streak < 1 ? "0" : ""}`, { amt: `${tok(pv.amount)} ${l.pool?.tokenSymbol ?? ""}`, pct: pct(r, 0), closes: streak === 1 ? pt("va.closes1") : pt("va.closesN", { n: streak }), tier: tierName(stable), sym });
  }
  return pt(l.tokLo + l.unfilled > 0n ? `va.why.${n}.inNoPlan` : `va.why.${n}.outNoPlan`, { tier: tierName(stable), sym });
}
/** Funding a position in `l` earns (+) or pays (−) a day at today's sides, in USD, and its rate. */
function fundingOf(v: VaultView, l: Leg) {
  const st = l.st, t = st?.tiers[l.tier]; if (!st || !t) return { perDay: 0, rate: 0 };
  let L = 0, S = 0; for (const x of st.tiers) { if (x.isLong) L += x.c * Number(x.held); else S += x.c * Number(x.held); }
  const fd = L + S > 0 ? (st.fundingBps / 1e4) * ((L - S) / (L + S)) : 0;
  const crowded = fd > 0 ? t.isLong : fd < 0 ? !t.isLong : false, rate = Math.abs(fd) * t.c * l.matched;
  return { perDay: usdNum(v.usdcDecimals, legUsd(v, l, l.tokLo)) * rate * (crowded ? -1 : 1), rate };
}
const fundingText = (v: VaultView, l: Leg) => {
  const f = fundingOf(v, l);
  return l.tokLo === 0n ? pt("va.fundingOut") : f.rate === 0 ? pt("va.fundingNone") : pt(f.perDay >= 0 ? "va.fundingGet" : "va.fundingPay", { usd: usd(Math.abs(f.perDay)), pct: pct(f.rate, 3) });
};
/** Why the vault is not priced yet, when it is not for an ordinary reason (VAULT-SPEC §3, §3b): its close guard holds a
 *  pool's close (too soon after its proposal or the pool's dispute window too short, a large move not confirmed, a
 *  rejected close), or (stable vault) a pool is late or behind the others while sessions wait. "" otherwise. */
function holdNote(v: VaultView) {
  const symOf = (a: string) => POOLS.find((p) => p.address.toLowerCase() === a.toLowerCase())?.symbol ?? ALL_POOLS.find((p) => p.address.toLowerCase() === a.toLowerCase())?.symbol ?? "?";
  const lines: string[] = [];
  const h = v.hold;
  if (h) {
    const sym = symOf(h.pool), px = usd(Number(h.value) / 1e8), hrs = String(Math.round(v.minDisputeSecs / 360) / 10);
    lines.push(h.reason === 4 ? pt("va.hold.window", { sym, h: hrs })
      : h.reason === 3 ? pt("va.hold.rejected", { sym, px })
      : h.reason === 2 ? pt("va.hold.moved", { sym, px, pct: pct(v.maxMoveBps / 1e4, 0), time: fmtTime(h.until) })
      : pt("va.hold.soon", { sym, px, h: hrs, time: fmtTime(h.until) }));
  }
  const w = v.waiting;
  // only once the oldest waiting session is 12 h past its bell (the keeper's alert threshold): before that a session
  // waiting for its close to settle is the ordinary case, not a warning (a fresh vault's first deposits)
  const oldest = v.openKeys.length ? Number(v.openKeys[0]) : null, late = oldest != null && Date.now() / 1000 - oldest >= 12 * 3600;
  if (w && late && w.sessions > 0 && w.why >= 5 && /^0x[0-9a-fA-F]{40}$/.test(w.pool) && !/^0x0{40}$/.test(w.pool))
    lines.push(pt(w.why === 5 ? (w.sessions === 1 ? "va.wait.lateOne" : "va.wait.lateN") : w.sessions === 1 ? "va.wait.behindOne" : "va.wait.behindN", { n: w.sessions, sym: symOf(w.pool) }));
  return lines.length ? `<div class="note pwarn pvhold">${lines.map(esc).join("<br>")}</div>` : "";
}
const keeperWarn = () => {
  const k = health.vaultKeeper;
  return k && (k.stale || k.failing) ? `<p class="note warn">${esc(pt(k.failing ? "va.keeperFailing" : k.ageSecs == null ? "va.keeperNone" : "va.keeperStale", { m: Math.floor((k.ageSecs ?? 0) / 60) }))}</p>` : "";
};

function vaultCard(v: VaultView) {
  const stable = v.kind === "stable";
  const tile = (label: string, value: string, sub: string) => `<div class="ptile"><span>${esc(label)}</span><b>${esc(value)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  const px = sharePx(v);
  const priceTile = v.totalShares === 0n ? tile(pt("va.px"), usd4(1), pt("va.pxFirst")) : px == null ? tile(pt("va.px"), "—", pt("va.pxNoHist"))
    : tile(pt("va.px"), usd4(px), pt("va.pxSince", { pct: (Math.abs(px - 1) < 0.00005 ? "" : px > 1 ? "+" : "−") + pct(Math.abs(px - 1), 2) }));
  const totalTile = tile(pt("va.total"), money(v, v.nav), v.nav === 0n ? pt(v.pendingUsdc + v.pendingStock > 0n ? "va.totalFirst" : "va.totalEmpty") : v.capUsd > 0n ? pt("va.cap", { usd: money(v, v.capUsd) }) : pt("va.totalSub"));
  const live = v.legs.filter((l) => !l.removed);
  const expSub = v.nav === 0n ? pt("va.expEmpty") : stable ? pt("va.expSubStable") : pt("va.expSub", { sym: kind, x: String(Number(v.exposure.toFixed(2))) });
  const expTile = tile(pt("va.exp"), xOf(v.exposure), expSub);
  const rows: [string, string][] = [];
  let legsHtml = "";
  if (stable) {
    // one block per pool: its hedge, someone across, funding, the keeper's word
    legsHtml = `<div class="pvlegs">${live.map((l) => {
      const T = l.pool?.tokenSymbol ?? "?", pos = l.tokLo + l.unfilled, px = lastPx(l), e = v.nav > 0n ? l.expUsd / usdNum(v.usdcDecimals, v.nav) : 0;
      const lines = [
        pos > 0n ? pt("va.leg.hedge", { n: tok(pos), tok: T, usd: usd((Number(pos) / 1e8) * px), pct: pct(l.matched, 0) }) : pt("va.leg.none"),
        l.stockHeld > 0n ? pt("va.leg.loose", { n: tok(l.stockHeld), tok: T }) : "",
        l.exiting > 0n ? pt("va.movingOut", { n: tok(l.exiting), tok: T }) : "",
        pt("va.leg.exp", { sym: l.pool?.symbol ?? "?", x: String(Number(e.toFixed(3))) }),
        fundingText(v, l)].filter(Boolean);
      return `<div class="pvleg"><div class="pvlegh"><b>${esc(l.pool?.symbol ?? "?")}</b>${l.pool ? ` <a href="/?s=${esc(l.pool.symbol)}">${esc(pt("va.leg.pool"))}</a>` : ""}</div>
        <p class="pvwhy">${esc(whyLine(true, l))}</p><ul class="pvlegl">${lines.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`;
    }).join("")}</div>`;
    const fees = live.reduce((s, l) => s + (l.st && l.st.treasury.toLowerCase() === v.address.toLowerCase() ? 1 : 0), 0);
    rows.push([pt("va.fees"), esc(fees ? pt("va.feesTreasuryAll", { n: fees }) : pt("va.feesFree", { pct: pct((live[0]?.st?.feeBps ?? 10) / 1e4, 1) }))]);
  } else {
    const l = live[0], T = l?.pool?.tokenSymbol ?? "?";
    if (l) {
      const px = lastPx(l), posTok = l.tokLo;
      rows.push([pt("va.inPool"), posTok > 0n ? esc(pt("va.inPoolVal", { n: tok(posTok), tok: T, usd: usd((Number(posTok) / 1e8) * px), tier: tierName(false), pct: pct(l.matched, 0) })) : esc(pt("va.inPoolNone"))]);
      const own = l.stockHeld > v.pendingStock ? l.stockHeld - v.pendingStock : 0n;
      rows.push([pt("va.holds"), esc(pt("va.holdsVal", { usdc: money(v, v.ownUsdc), n: tok(own), tok: T, usd: usd((Number(own) / 1e8) * px) }))]);
      if (l.unfilled > 0n || l.exiting > 0n) rows.push([pt("va.moving"), esc([l.unfilled > 0n ? pt("va.movingIn", { n: tok(l.unfilled), tok: T }) : "", l.exiting > 0n ? pt("va.movingOut", { n: tok(l.exiting), tok: T }) : ""].filter(Boolean).join(" · "))]);
      rows.push([pt("va.funding"), esc(fundingText(v, l))]);
      rows.push([pt("va.fees"), esc(pt("va.feesFree", { pct: pct((l.st?.feeBps ?? 10) / 1e4, 1) }))]);
    }
  }
  const pendUsd = v.pendingUsdc + (stable ? 0n : v.legs[0] ? legUsd(v, v.legs[0], v.pendingStock) : 0n);
  rows.push([pt("va.queue"), esc(pendUsd === 0n && v.queuedShares === 0n ? pt("va.queueNone") : pt("va.queueVal", { inn: money(v, pendUsd), out: sh(v, v.queuedShares), usd: money(v, worth(v, v.queuedShares)) }))]);
  rows.push([pt("va.owed"), esc(v.owedUsdc === 0n ? pt("va.owedNone") : pt("va.owedVal", { usd: money(v, v.owedUsdc) }))]);
  const why = stable ? "" : v.legs[0] ? `<p class="pvwhy">${esc(whyLine(false, v.legs[0]))}</p>` : "";
  const reason = stable ? plan?.stable?.reason : v.legs[0]?.pool ? planOfPool(plan, v.legs[0].pool.address)?.stock?.reason : "";
  return `<section class="card pvv"><div class="pmkh"><h2>${esc(vName(kind))}</h2>${v.paused ? `<span class="pill warnp">${esc(pt("va.paused"))}</span>` : ""}</div>
    <div class="ptiles">${priceTile}${totalTile}${expTile}</div>
    ${holdNote(v)}${stable ? `<p class="pvwhy">${esc(pt("va.stableWhy"))}</p>` : why}${planNote()}${keeperWarn()}${legsHtml}
    <dl class="pkv pvkv">${rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${val}</dd>`).join("")}</dl>
    <details class="pdecay"><summary>${esc(pt("va.how"))}</summary><div class="note">${pt(stable ? "va.howVault.stableB" : "va.howVault.stockB", { tok: esc(v.legs[0]?.pool?.tokenSymbol ?? "") })}${reason ? `<br>${esc(pt("va.keeperSays", { r: reason }))}` : ""}</div></details>
    ${limits(v)}<p class="note pvsafe"><a href="/docs#vaults">${esc(pt("va.safeLink"))}</a></p>
  </section>`;
}

/** The share price at each close it was priced at, as a line (one series: the title names it) with a tooltip per point. */
function chart(pts: { px: number; label: string }[]) {
  if (pts.length < 2) return "";
  const W = innerWidth < 700 ? Math.max(260, innerWidth - 72) : 600, H = innerWidth < 700 ? 130 : 150, padL = 56, padR = 12, padT = 10, padB = 24;
  const lo = Math.min(...pts.map((p) => p.px)), hi = Math.max(...pts.map((p) => p.px)), span = hi - lo || Math.max(0.0001, hi * 0.001);
  const x = (i: number) => padL + (i / (pts.length - 1)) * (W - padL - padR), y = (v: number) => padT + (1 - (v - lo) / span) * (H - padT - padB);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.px).toFixed(1)}`).join("");
  const dots = pts.length <= 40 ? pts.map((p, i) => `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(p.px).toFixed(1)}" r="4"/>`).join("") : "";
  const hits = pts.map((p, i) => `<rect class="hit" data-tip="${esc(p.label)}" x="${(x(i) - (W - padL - padR) / pts.length / 2).toFixed(1)}" y="0" width="${((W - padL - padR) / pts.length).toFixed(1)}" height="${H}"><title>${esc(p.label)}</title></rect>`).join("");
  return `<figure class="pvchart" aria-label="${esc(pt("va.chartLabel", { name: vName(kind) }))}"><svg viewBox="0 0 ${W} ${H}" role="img">
    <line class="ax" x1="${padL}" x2="${W - padR}" y1="${y(lo).toFixed(1)}" y2="${y(lo).toFixed(1)}"/><line class="ax" x1="${padL}" x2="${W - padR}" y1="${y(hi).toFixed(1)}" y2="${y(hi).toFixed(1)}"/>
    <text x="${padL - 6}" y="${(y(hi) + 4).toFixed(1)}" text-anchor="end">${esc(usd4(hi))}</text><text x="${padL - 6}" y="${(y(lo) + 4).toFixed(1)}" text-anchor="end">${esc(usd4(lo))}</text>
    <text x="${padL}" y="${H - 6}">${esc(pts[0].label.split(" · ")[0])}</text><text x="${W - padR}" y="${H - 6}" text-anchor="end">${esc(pts[pts.length - 1].label.split(" · ")[0])}</text>
    <path class="ln" d="${path}"/>${dots}${hits}</svg><figcaption class="pvtip" id="pvtip">${esc(pt("va.chartHint"))}</figcaption></figure>`;
}

/** What the vault did in the pools between two closes (its own events): entries, exits asked, desk trades, exits home. */
function didLine(v: VaultView, e: VEvent): string {
  const P = POOLS.find((p) => p.address.toLowerCase() === String(e.a.pool ?? "").toLowerCase()) ?? v.legs[0]?.pool ?? null, T = P?.tokenSymbol ?? "", S = P?.symbol ?? "";
  switch (e.ev) {
    case "PerpEntered": return pt("va.h.entered", { n: tok(evRaw(e.a, "amount")), tok: T, sym: S });
    case "PerpExitRequested": return pt("va.h.exited", { sym: S });
    case "PerpCancelled": return pt("va.h.cancelled", { n: tok(evRaw(e.a, "refund")), tok: T });
    case "PerpClaimed": return pt("va.h.home", { n: tok(evRaw(e.a, "tokens")), tok: T });
    case "Traded": return e.a.buyStock === true || e.a.buyStock === "true"
      ? pt("va.h.bought", { n: tok(evRaw(e.a, "received")), tok: T, usd: money(v, evRaw(e.a, "paid")) })
      : pt("va.h.sold", { n: tok(evRaw(e.a, "paid")), tok: T, usd: money(v, evRaw(e.a, "received")) });
    default: return "";
  }
}
function historyCard(v: VaultView) {
  // the closes (share price, flows) from the chain; what the vault did in the pools from the site's index of its events
  const cl = vcloses.get(kind), evs = events.get(kind), title = `<h2>${esc(pt("va.h.title"))}</h2>`;
  if (cl === undefined) return `<section class="card pvhist">${title}<div class="note">…</div></section>`;
  if (cl === null) return `<section class="card pvhist">${title}<div class="note">${esc(pt("va.h.unavailable"))}</div></section>`;
  const asc = evs ? [...evs.rows].sort((a, b) => a.ts - b.ts) : null, u = unit(v);
  const cutoffOf = (key: bigint) => (v.kind === "stable" ? Number(key) : dayCutoff.get(`${kind}:${key}`) ?? null);
  const dateOf = (key: bigint) => { const c = cutoffOf(key); return c ? fmtDate(c) : pt("h.dayN", { n: String(key) }); };
  const er = earned.get(kind) ?? null;
  if (!cl.length) {
    const first = v.openKeys[0];
    return `<section class="card pvhist">${title}<div class="note">${esc(first ? pt("va.h.noneYet", { time: closeTime(v, first) }) : pt("va.h.none"))}</div></section>`;
  }
  const priced = cl.map((c) => ({ key: c.key, px: u ? perUnit(u, v.usdcDecimals, c.nav, c.totalSharesBefore) : null, inn: c.inn, out: c.out, at: cutoffOf(c.key) ?? 0 }));
  const pts = priced.filter((p) => p.px != null).map((p) => ({ px: p.px!, label: `${dateOf(p.key)} · ${usd4(p.px!)}` }));
  // its moves up to each close's bell (it acts in the gap before it), or "—" while the site's index cannot say
  const didUpTo = (from: number, to: number) => (asc ? [...new Set(asc.filter((e) => e.ts > from && e.ts <= to).map((e) => didLine(v, e)).filter(Boolean))].join(" · ") || pt("va.h.didNothing") : "—");
  const rows = priced.map((p, i) => {
    const prev = i ? priced[i - 1] : null, chg = prev?.px && p.px != null ? p.px / prev.px - 1 : null;
    const did = didUpTo(prev ? prev.at : 0, p.at);
    const e = er?.find((x) => x.key === Number(p.key));
    const earnedTxt = e ? pt("va.h.earnedVal", { f: (e.fundingUsd < 0n ? "−" : "+") + money(v, e.fundingUsd < 0n ? -e.fundingUsd : e.fundingUsd), fee: money(v, e.feesUsd > 0n ? e.feesUsd : 0n) }) : "—";
    return { html: `<tr><td data-l="">${esc(dateOf(p.key))}</td>
      <td class="num" data-l="${esc(pt("va.h.px"))}">${esc(p.px != null ? usd4(p.px) : "—")}${chg != null ? ` <span class="note">${esc((chg >= 0 ? "+" : "−") + pct(Math.abs(chg), 2))}</span>` : ""}</td>
      <td class="num" data-l="${esc(pt("va.h.flows"))}">${esc(pt("va.h.flowsVal", { inn: money(v, p.inn), out: money(v, p.out) }))}</td>
      ${er ? `<td class="num" data-l="${esc(pt("va.h.earned"))}">${esc(earnedTxt)}</td>` : ""}
      <td data-l="${esc(pt("va.h.did"))}">${esc(did)}</td></tr>` };
  });
  // what it did since its last close's bell (priced at a later close)
  const since = asc ? [...new Set(asc.filter((e) => e.ts > priced[priced.length - 1].at).map((e) => didLine(v, e)).filter(Boolean))] : [];
  const sinceRow = since.length ? `<tr><td data-l="">${esc(pt("va.h.since"))}</td><td class="num" data-l="${esc(pt("va.h.px"))}"><span class="note">${esc(pt("va.h.notPriced"))}</span></td><td class="num">—</td>${er ? "<td class=\"num\">—</td>" : ""}<td data-l="${esc(pt("va.h.did"))}">${esc([...new Set(since)].join(" · "))}</td></tr>` : "";
  return `<section class="card pvhist">${title}<p class="note">${esc(pt("va.h.sub"))}</p>${chart(pts)}
    <div class="ptbl"><table><thead><tr><th>${esc(pt("va.h.date"))}</th><th class="num">${esc(pt("va.h.px"))}</th><th class="num">${esc(pt("va.h.flows"))}</th>${er ? `<th class="num">${esc(pt("va.h.earned"))}</th>` : ""}<th>${esc(pt("va.h.did"))}</th></tr></thead>
    <tbody>${sinceRow}${rows.reverse().slice(0, 40).map((r) => r.html).join("")}</tbody></table></div></section>`;
}

/** The limits this vault runs under now and its keys, read from the vault, folded away: what they mean (the keeper,
 *  the desk, the two keys, the close guard) is on the docs page's "Vaults: safety" (/docs#vaults). */
function limits(v: VaultView) {
  const rows: [string, string][] = [
    [pt("va.lim.bound"), esc(pt("va.lim.boundVal", { b: pct(v.tradeBoundBps / 1e4, 0) }))],
    [pt("va.lim.cap"), esc(pt("va.lim.capVal", { t: pct(v.turnoverBps / 1e4, 0) }))],
    [pt("va.turnover"), esc(money(v, v.turnoverRoom))],
    ...(v.kind === "stable" ? [] : [[pt("va.lim.exp"), esc(pt("va.lim.expVal", { s: pct(v.exposureSlackBps / 1e4, 0) }))] as [string, string]]),
    [pt("va.lim.guard"), esc(pt("va.lim.guardVal", { h: String(Math.round(v.minDisputeSecs / 360) / 10), pct: pct(v.maxMoveBps / 1e4, 0), d: String(Math.round(v.closeDelaySecs / 360) / 10) }))],
    [pt("va.lim.keys"), pt("va.lim.keysVal", { vault: addrLink(v.address), keeper: addrLink(v.keeper), desk: addrLink(v.desk), admin: addrLink(v.admin) })]];
  return `<details class="pdecay pvlim"><summary>${esc(pt("va.lim.title"))}</summary><dl class="pkv pvkv">${rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${val}</dd>`).join("")}</dl></details>`;
}

/** The close a request sent now is priced at (and until when it is taken), and a note while this close's window has just
 *  ended (the gap: a request now goes into the close after it). */
function requestInfo(v: VaultView) {
  if (v.reqKey == null) return null;
  const c = kc(v, v.reqKey), now = chainNow(), lead = v.memberLead;
  // the open close of the vault's pools: the earliest cutoff still ahead
  const opens = v.legs.filter((l) => !l.removed && l.st?.open).map((l) => l.st!.open!.cutoff), open = opens.length ? Math.min(...opens) : null;
  const gap = open != null && lead > 0 && c?.cutoff && c.cutoff > open && now >= open - lead && now < open ? pt("va.gap", { t1: fmtTime(open), when: deadlineText(open - lead) }) : "";
  return { cutoff: c?.cutoff ?? null, until: c?.cutoff && lead > 0 ? c.cutoff - lead : null, gap };
}

/** What the action panel holds. Taken at the click and used from then on (audit 12-03 I13/I15): switching between
 *  deposit and withdraw, or editing an amount while the wallet asks, never changes what is sent (and the panel is off
 *  until it is done). */
type Form = { kind: string; mode: "deposit" | "withdraw"; usdcStr: string; stockStr: string; wBy: "pct" | "usd"; wPct: number; wUsdStr: string };
const formNow = (): Form => ({ kind, mode, usdcStr, stockStr, wBy, wPct, wUsdStr });
/** A deposit of `f` into `v` for member `m`: its amounts, the approvals it needs first, and why it cannot be sent ("" when
 *  it can). The panel shows it; the send checks it again on the vault and member read right before sending. */
function depositOf(v: VaultView, m: MemberView | null, f: Form) {
  const stable = v.kind === "stable", l = v.legs[0];
  const u = parseUnits(f.usdcStr, v.usdcDecimals) ?? 0n, s = !stable ? parseUnits(f.stockStr, 8) ?? 0n : 0n;
  const val = u + (!stable && l ? legUsd(v, l, s) : 0n);
  const pend = v.pendingUsdc + (!stable && l ? legUsd(v, l, v.pendingStock) : 0n), room = v.capUsd > 0n ? v.capUsd - v.lastNav - pend : null;
  const pendOther = m?.dep && v.reqKey != null && m.dep.key !== v.reqKey ? m.dep.key : null;
  const bad = amountWhy(f.usdcStr, v.usdcDecimals) || (!stable ? amountWhy(f.stockStr, 8) : "");
  const problem = v.problem ? pt("va.err.problem", { why: v.problem }) : v.paused ? pt("va.err.paused") : v.recovering || (v.refundThrough > 0n && v.reqKey != null && v.reqKey <= v.refundThrough) ? pt("perr.RecoveryPending") : bad ? bad
    : v.reqKey == null ? pt("va.err.noDay") : pendOther ? pt("va.err.pendDep", { time: closeTime(v, pendOther) })
    : s > 0n && (l?.st?.lastValue ?? 0n) === 0n ? pt("perr.NoPrice")
    : m && (u > m.usdcBal || s > m.stockBal) ? pt("ord.tooBig") : val > 0n && val < 10n ** BigInt(v.usdcDecimals) ? pt("va.err.min")
    : room != null && val > room ? pt("va.err.cap", { usd: money(v, room > 0n ? room : 0n) }) : "";
  const needs = m ? (u > 0n && m.usdcAllow < u ? 1 : 0) + (s > 0n && m.stockAllow < s ? 1 : 0) : 0;
  return { u, s, val, problem, needs };
}
/** A withdrawal of `f` from `v` for member `m`: the shares it asks for and why it cannot be sent ("" when it can). */
function withdrawOf(v: VaultView, m: MemberView | null, f: Form) {
  const mine = m?.shares ?? 0n, value = worth(v, mine);
  const usdWant = f.wBy === "usd" ? parseUnits(f.wUsdStr, v.usdcDecimals) : null;
  const shares = f.wBy === "pct" ? (f.wPct >= 100 ? mine : (mine * BigInt(f.wPct)) / 100n) : usdWant == null || value === 0n ? 0n : usdWant >= value ? mine : sharesFor(v.nav, v.totalShares, usdWant);
  const pendOther = m?.red && v.reqKey != null && m.red.key !== v.reqKey ? m.red.key : null;
  const bad = f.wBy === "usd" ? amountWhy(f.wUsdStr, v.usdcDecimals) : "";
  const problem = v.problem ? pt("va.err.problem", { why: v.problem }) : mine === 0n ? pt("va.err.noShares") : bad ? bad
    : v.reqKey == null ? pt("va.err.noDay") : pendOther ? pt("va.err.pendRed", { time: closeTime(v, pendOther) }) : "";
  return { shares, value, problem };
}

function actionCard(v: VaultView) {
  const m = members.get(kind) ?? null, stable = v.kind === "stable", l = v.legs[0], T = l?.pool?.tokenSymbol ?? "", f = formNow();
  const ri = requestInfo(v), off = busy ? " disabled" : "";
  const seg = `<div class="pvseg" role="tablist">${(["deposit", "withdraw"] as const).map((x) => `<button role="tab" aria-selected="${mode === x}" class="${mode === x ? "on" : ""}" data-mode="${x}"${off}>${esc(pt(`va.${x}`))}</button>`).join("")}</div>`;
  const when = ri?.cutoff ? `<div class="note">${esc(pt(mode === "deposit" ? "va.pricedAt" : "va.paidAt", { time: fmtTime(ri.cutoff) }))}${ri.until ? `<br>${esc(pt("vx.until", { when: deadlineText(ri.until) }))}` : ""}</div>` : "";
  const gap = ri?.gap ? `<div class="note pwarn">${esc(ri.gap)}</div>` : "";
  let body = "", problem = "", can = false, label = "";
  if (mode === "deposit") {
    const d = depositOf(v, m, f);
    const box = (id: string, str: string, unit: string, bal: bigint | null, balTxt: string) => `<label class="pamt"><span>${esc(pt("va.amount", { unit }))} <small class="note">${bal != null ? esc(pt("ord.balance", { n: balTxt, tok: unit })) : ""}</small></span>
      <span class="pin"><input id="${id}" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(str)}"${off}><span class="unit">${esc(unit)}</span>${bal != null && bal > 0n ? `<button class="ghost" data-max="${id}"${off}>${esc(pt("ord.max"))}</button>` : ""}</span></label>`;
    body = box("pvusdc", usdcStr, "USDC", m ? m.usdcBal : null, m ? usdNum(v.usdcDecimals, m.usdcBal).toLocaleString("en-US", { maximumFractionDigits: 2 }) : "")
      + (!stable ? box("pvstock", stockStr, T, m ? m.stockBal : null, m ? tok(m.stockBal) : "") : "");
    problem = !session ? pt("va.err.connect") : d.problem;
    can = !problem && d.val > 0n && !!m && !busy && !noSend();
    // the approvals this deposit needs first (exact amounts), said on the button
    label = d.val > 0n ? (d.needs ? pt("va.approveBtn", { usd: money(v, d.val), n: d.needs + 1 }) : pt("va.depositBtn", { usd: money(v, d.val) })) : pt("va.deposit");
    const px = sharePx(v);
    body += d.val > 0n && !problem ? `<div class="pvprev"><span>${esc(px ? pt("va.depPrev", { usd: money(v, d.val), n: (usdNum(v.usdcDecimals, d.val) / px).toLocaleString("en-US", { maximumFractionDigits: 2 }) }) : pt("va.depPrevNoUnit", { usd: money(v, d.val) }))}</span>${d.needs ? `<span class="note">${esc(pt("va.approveNote"))}</span>` : ""}</div>` : "";
    if (TESTNET && m && m.usdcBal === 0n && (stable || m.stockBal === 0n)) body += `<div class="note">${pt("va.toFaucet")}</div>`;
    if (!stable) body += `<div class="note">${esc(pt("va.paidUsdc.stock", { tok: T }))}</div>`;
  } else {
    const w = withdrawOf(v, m, f);
    body = `<div class="pvwmode"><span class="note">${esc(pt("va.by"))}</span>${(["pct", "usd"] as const).map((b) => `<button class="${wBy === b ? "primary" : ""}" data-by="${b}"${off}>${esc(pt(`va.by.${b}`))}</button>`).join("")}</div>`
      + (wBy === "pct" ? `<div class="pvpcts">${[25, 50, 75, 100].map((p) => `<button class="${wPct === p ? "on" : ""}" data-pct="${p}"${off}>${p}%</button>`).join("")}</div>`
        : `<label class="pamt"><span>${esc(pt("va.wAmount"))} <small class="note">${m ? esc(pt("va.wHave", { usd: money(v, w.value) })) : ""}</small></span><span class="pin"><input id="pvwusd" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(wUsdStr)}"${off}><span class="unit">USD</span></span></label>`);
    problem = !session ? pt("va.err.connect") : w.problem;
    can = !problem && w.shares > 0n && !busy && !noSend();
    label = pt("va.withdrawBtn");
    body += w.shares > 0n && !problem ? `<div class="pvprev"><span>${esc(pt("va.wPrev", { sh: sh(v, w.shares), usd: money(v, worth(v, w.shares)) }))}</span></div>` : "";
    body += `<div class="note">${esc(stable ? pt("va.paidUsdc.stable") : pt("va.paidUsdc.stock", { tok: T }))}</div>`;
  }
  return `<section class="card pord pvact"><h2>${esc(pt("va.act.stable"))}</h2>${seg}${gap}${body}${problem ? `<div class="note warn">${esc(problem)}</div>` : ""}${when}
    <button class="primary big" id="pvgo" ${can ? "" : "disabled"}>${esc(label)}</button>${msgs.act ? `<div class="note pmsg">${msgs.act}</div>` : ""}</section>`;
}

function render() {
  const root = document.getElementById("perp")!;
  const keep = document.activeElement instanceof HTMLInputElement ? { id: document.activeElement.id, pos: document.activeElement.selectionStart } : null;
  const syms = symbolList();
  const hero = `<section class="phero"><h1>${pt("va.h1b")}</h1><p>${esc(pt("va.introB"))}</p>${TESTNET ? `<a class="btn pfaucetcta" href="/faucet">${esc(pt("va.faucetCta"))}</a>` : ""}${geo.blocked ? `<div class="note warn">${pt("rules.7", { sym: esc(syms) })}</div>` : ""}</section>`;
  const tabsList = ["stable", ...POOLS.map((p) => p.symbol)];
  const tabs = `<div class="pvtabs pvtabs4" role="tablist">${tabsList.map((k) => {
    const p = poolOfKind(k);
    return `<button role="tab" aria-selected="${k === kind}" class="pvtab${k === kind ? " on" : ""}" data-kind="${esc(k)}"${busy ? " disabled" : ""}><b>${esc(vName(k))}</b><small>${esc(k === "stable" ? pt("va.tag.stableB", { list: syms }) : pt("va.tag.stock", { sym: k, tok: p?.tokenSymbol ?? "" }))}</small></button>`;
  }).join("")}</div>`;
  if (!POOLS.length) { root.innerHTML = hero + `<div class="note">${esc(pt("va.noPool"))}</div>`; return; }
  const v = view(), addr = vaultAddr(kind);
  if (!v) {
    const body = loadErr ? `<div class="card pwarn perr" title="${esc(loadErr)}"><p>${esc(pt("err.readPools"))}</p><button class="ghost" id="pretry">${esc(pt("err.retry"))}</button></div>`
      : !addr && (health.vaults.stable || health.vaults.stock.length || healthSeen) ? `<div class="card"><p class="note">${esc(pt("va.notYet"))}</p></div>` : `<div class="note">${esc(pt("va.loading"))}</div>`;
    root.innerHTML = hero + tabs + body; bind(); return;
  }
  const stale = loadErr && lastOkAt ? `<div class="card pwarn perr" title="${esc(loadErr)}"><p>${esc(pt("err.stale", { time: new Date(lastOkAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) }))}</p><button class="ghost" id="pretry">${esc(pt("err.retry"))}</button></div>` : "";
  const prob = v.problem ? `<div class="card pwarn">${esc(pt("va.err.problem", { why: v.problem }))}</div>` : "";
  root.innerHTML = hero + tabs + stale + prob + `<div class="pgrid">${youCard(v)}${actionCard(v)}${vaultCard(v)}${historyCard(v)}</div>`;
  bind();
  if (keep?.id) { const el = document.getElementById(keep.id); if (el instanceof HTMLInputElement) { el.focus(); if (keep.pos != null) el.setSelectionRange(keep.pos, keep.pos); } }
}

// ---------------------------------------------------------------- actions
async function run(key: string, fn: () => Promise<string>) {
  if (busy) return;
  busy = true; msgs[key] = esc(pt("ord.sending")); render();
  try { msgs[key] = await fn(); }
  catch (e: any) { msgs[key] = e?.unconfirmed ? esc(pt("ord.notConfirmed")) + txLink(e.txid) : `<span class="warn">${esc(pt("err", { err: errText(e) }))}</span>`; }
  // the member as it was before is not shown again with the new vault (a claimed sum next to "still selling stock")
  finally { busy = false; members.delete(kind); await refresh(); }
}
/** Re-reads the vault and the member right before sending; refuses a vault this page may not send to. */
async function fresh(k: string, seen?: string) {
  const addr = vaultAddr(k); if (!addr || !session) throw new Error(pt("va.notYet"));
  // the vault the page showed at the click, never another one /api/health names since
  if (seen && addr.toLowerCase() !== seen.toLowerCase()) throw new Error(pt("va.err.changed"));
  const v = await loadVault(k === "stable" ? "stable" : "stock", addr as Address, k === "stable" ? null : k);
  if (v.problem) throw new Error(pt("va.err.problem", { why: v.problem }));
  const m = await loadMember(v, session.address as Address);
  if (v.reqKey) await keyClose(v, v.reqKey);
  return { v, m };
}
const say = (h: string) => { msgs.act = h; render(); };

function bind() {
  document.querySelectorAll<HTMLButtonElement>("button[data-kind]").forEach((b) => (b.onclick = () => {
    const k = b.dataset.kind!; if (k === kind || busy) return;
    kind = k; usdcStr = stockStr = wUsdStr = ""; wPct = 0; delete msgs.act; delete msgs.you;
    const u = new URL(location.href); u.searchParams.set("v", k); u.searchParams.delete("s"); history.replaceState(null, "", u);
    render(); refresh();
  }));
  const rb = document.getElementById("pretry"); if (rb) rb.onclick = () => { loadErr = ""; render(); refresh(); };
  // (while something is being sent the panel is off, and these change nothing: the send uses the form as it was clicked)
  document.querySelectorAll<HTMLButtonElement>("button[data-mode]").forEach((b) => (b.onclick = () => { if (busy) return; mode = b.dataset.mode as typeof mode; delete msgs.act; render(); }));
  document.querySelectorAll<HTMLButtonElement>("button[data-by]").forEach((b) => (b.onclick = () => { if (busy) return; wBy = b.dataset.by as typeof wBy; render(); }));
  document.querySelectorAll<HTMLButtonElement>("button[data-pct]").forEach((b) => (b.onclick = () => { if (busy) return; wPct = Number(b.dataset.pct); render(); }));
  const inp = (id: string, set: (s: string) => void) => { const el = document.getElementById(id) as HTMLInputElement | null; if (el) el.oninput = () => { if (busy) return; set(el.value); render(); }; };
  inp("pvusdc", (s) => (usdcStr = s)); inp("pvstock", (s) => (stockStr = s)); inp("pvwusd", (s) => (wUsdStr = s));
  document.querySelectorAll<HTMLButtonElement>("button[data-max]").forEach((b) => (b.onclick = () => {
    const v = view(), m = members.get(kind); if (!v || !m || busy) return;
    if (b.dataset.max === "pvusdc") usdcStr = rawStr(m.usdcBal, v.usdcDecimals); else stockStr = rawStr(m.stockBal, 8);
    render();
  }));
  // the chart's tooltip line: the point under the pointer (or finger)
  const tip = document.getElementById("pvtip");
  if (tip) document.querySelectorAll<SVGRectElement>(".pvchart rect.hit").forEach((r) => { r.onpointerenter = () => { tip.textContent = r.dataset.tip ?? ""; }; });
  const go = document.getElementById("pvgo");
  if (go) go.onclick = () => {
    // the form, the vault and the session as they are at the click: nothing after this reads the panel again
    const f = formNow(), seen = view()?.address, s = session;
    run("act", async () => {
      if (!s?.write) throw new Error(pt("va.err.connect"));
      const { v, m } = await fresh(f.kind, seen), A = v.kind === "stable" ? stableAbi : stockAbi;
      if (v.reqKey == null) throw new Error(pt("va.err.noDay"));
      const at = kc(v, v.reqKey)?.cutoff ?? 0;
      if (f.mode === "deposit") {
        // the same checks as the panel's, on what was just read (balance, minimum, cap, a request waiting elsewhere)
        const d = depositOf(v, m, f);
        if (d.problem) throw new Error(d.problem);
        if (d.u + d.s === 0n) throw new Error(pt("va.err.zero"));
        // exact approvals, one per token that needs one, then the deposit
        if (d.u > 0n && m.usdcAllow < d.u) { say(esc(pt("va.approving", { tok: "USDC" }))); await s.write({ address: v.usdc, abi: erc20, functionName: "approve", args: [v.address, d.u] }); }
        if (d.s > 0n && m.stockAllow < d.s) { const T = v.legs[0]?.pool?.tokenSymbol ?? ""; say(esc(pt("va.approving", { tok: T }))); await s.write({ address: v.legs[0].stock, abi: erc20, functionName: "approve", args: [v.address, d.s] }); }
        say(esc(pt("ord.sending")));
        const h = await s.write({ address: v.address, abi: A, functionName: "deposit", args: [d.u, d.s] });
        usdcStr = stockStr = "";
        return esc(pt("va.sentDep", { time: at ? fmtTime(at) : "?" })) + txLink(h);
      }
      const w = withdrawOf(v, m, f);
      if (w.problem) throw new Error(w.problem);
      if (w.shares <= 0n) throw new Error(pt("va.err.noShares"));
      const h = await s.write({ address: v.address, abi: A, functionName: "withdraw", args: [w.shares] });
      wPct = 0; wUsdStr = "";
      return esc(pt("va.sentRed", { time: at ? fmtTime(at) : "?" })) + txLink(h);
    });
  };
  const cl = document.getElementById("pvclaim");
  if (cl) cl.onclick = () => run("you", async () => {
    const s = session; if (!s?.write) throw new Error(pt("va.err.connect"));
    const { v, m } = await fresh(kind, view()?.address), amt = m.owed;
    const h = await s.write({ address: v.address, abi: v.kind === "stable" ? stableAbi : stockAbi, functionName: "claim", args: [s.address] });
    return esc(pt("va.claimed", { usd: money(v, amt) })) + txLink(h);
  });
  const sy = document.getElementById("pvsync");
  if (sy) sy.onclick = () => run("you", async () => {
    const s = session; if (!s?.write) throw new Error(pt("va.err.connect"));
    const { v } = await fresh(kind, view()?.address);
    const h = await s.write({ address: v.address, abi: v.kind === "stable" ? stableAbi : stockAbi, functionName: "syncMember", args: [s.address] });
    return esc(pt("va.synced")) + txLink(h);
  });
}

// ---------------------------------------------------------------- boot
let healthSeen = false;
mountShell("vault");
document.title = `SharePot Perp · ${pt("va.title")}`;
onSession((s) => { session = s; members.clear(); refresh(); });
// the vaults' addresses come with /api/health: the first read waits for it
onHealth(() => { healthSeen = true; if (kind !== "stable" && !POOLS.some((p) => p.symbol === kind)) kind = "stable"; refresh(); });
render();
setInterval(() => { if (!busy && !loading && document.visibilityState === "visible") refresh(); }, 30_000);
// the request window moves with the clock: re-draw each minute so "until …" and the gap note stay true
setInterval(() => { if (!busy && document.visibilityState === "visible") render(); }, 60_000);
