// SharePot vaults on Solana (/vault): the stable vault (USDC in, no exposure to the stock) and the stock vault (USDC
// and/or the stock token in, at most 1x), both on the SPY pool. Money first: what the member's share is worth now and
// what is on its way in or out, then the vault itself (share price, size, exposure and why; its limits folded away, with
// a link to the docs page's "Vaults: safety" for what the keeper can and cannot do), what it did at each close; deposit
// and withdraw on the right. Every number is read from the chain here
// (sperp-vault-chain.ts) at the pool's latest settled close; the keeper's plan (/api/vault-plan) only says why.
import { TESTNET, api, errText, esc, fmtDate, fmtTime, noSend, pct, pickedPool, pt, tok, txLink, usd, type Pool } from "./sperp-core";
import { mountShell, onHealth, onSession, refreshWallet } from "./sperp-shell";
import type { Session } from "./sperp-wallet";
import type { RDay } from "./sperp-chain";
import { KINDS, STABLE, STOCK, claimIx, closeOf, depositIx, fetchPlan, loadHistory, loadMember, loadOpenDays, loadVaults, payout, perUnit, requestDay, sharesFor, sharesNum, syncIx, usdNum, usdOf, withdrawIx,
  type Kind, type MemberView, type Plan, type RVaultDay, type VaultView, type Vaults } from "./sperp-vault-chain";
import { deadlineText, join } from "./sperp-ext";

type KName = "stable" | "stock";
const KN: KName[] = ["stable", "stock"];
const pool: Pool | null = pickedPool();
let kind: Kind = new URLSearchParams(location.search).get("v") === "stock" ? STOCK : STABLE;
let session: Session | null = null;
let vs: Vaults | null = null, plan: Plan | null = null, loadErr = "", lastOkAt = 0, readAt = 0;
const members: (MemberView | null)[] = [null, null];
const hist: (RVaultDay[] | null)[] = [null, null];
/** Each settled close from /api/days (its cutoff and value), for the history's dates and the stock's close. */
const closes = new Map<number, { cutoff: number; value: number }>();
/** The vault's own requests in the pool, per day (from the site's event index of the vault's Authority). */
const acts: (Map<number, string[]> | null)[] = [null, null];
let mode: "deposit" | "withdraw" = "deposit", usdcStr = "", stockStr = "", wPct = 0, wUsdStr = "", wBy: "pct" | "usd" = "pct";
let busy = false;
const msgs: Record<string, string> = {};

const viewOf = (k: Kind) => (k === STABLE ? vs?.stable : vs?.stock) ?? null;
const SYM = pool?.symbol ?? "SPY", TOK = pool?.tokenSymbol ?? "SPYx";
/** The chain's clock now: its value at the last read plus the time since. */
const chainNow = () => (vs ? vs.now + Math.floor((Date.now() - readAt) / 1000) : Math.floor(Date.now() / 1000));
const usd4 = (x: number) => "$" + x.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const sh = (w: VaultView, raw: bigint) => sharesNum(w.v, raw).toLocaleString("en-US", { maximumFractionDigits: 2 });
const xOf = (x: number) => `${Number(Math.max(0, x).toFixed(2))}x`;
const pxOf = () => (vs ? Number(vs.pool.lastValue) / 1e8 : 0);
/** What `shares` of the vault are worth now, in USDC raw units: what a close at this value would pay them (0 while the
 *  vault's value is not above zero). */
const worth = (w: VaultView, shares: bigint) => payout(w.nav, w.v.totalShares, shares);
/** "10 USDC + 2.5 SPYx" (the parts that are not zero). */
const parts = (w: VaultView, usdc: bigint, stock: bigint) => [usdc > 0n ? `${usd(usdNum(w.v, usdc))} USDC` : "", stock > 0n ? `${tok(stock)} ${TOK}` : ""].filter(Boolean).join(" + ");
/** A decimal string with at most `dec` places → raw units; null when not a positive amount written that way. */
function parseUnits(s: string, dec: number): bigint | null {
  const m = s.trim().match(/^(\d*)(?:\.(\d*))?$/);
  if (!m || (!m[1] && !m[2]) || (m[2] ?? "").length > dec) return null;
  const v = BigInt(m[1] || "0") * 10n ** BigInt(dec) + BigInt((m[2] ?? "").padEnd(dec, "0") || "0");
  return v > 0n ? v : null;
}
/** Why `s` is not an amount to send, in the words of what was typed ("" when it is one, or when nothing is typed):
 *  black-box 12-03 #10, −5 and 0 were told about commas. */
function amountWhy(s: string, dec: number): string {
  const t = s.trim();
  if (!t || parseUnits(t, dec) != null) return "";
  if (t.includes(",")) return pt("ord.badAmt");
  if (/^[-−]/.test(t)) return pt("va.err.negative");
  const m = t.match(/^(\d*)(?:\.(\d*))?$/);
  if (m && (m[1] || m[2])) return (m[2] ?? "").length > dec ? pt("va.err.decimals", { n: dec }) : pt("va.err.zero");
  return pt("va.err.notNumber");
}

/** The close a request of day `d` is priced at (after skipped days), from what was read. */
function closeDayOf(d: number): RDay | null {
  let cur = d;
  for (let i = 0; i < 64 && vs; i++) { const day = vs.days.get(cur); if (!day) return null; if (day.state === 4 && day.rolledTo) { cur = day.rolledTo; continue; } return day; }
  return null;
}
/** Why a request of day `d` is still waiting, one line ("" before its bell). */
function waitLine(d: number) {
  const day = closeDayOf(d), now = chainNow();
  if (!day || now < day.cutoff) return "";
  return pt(day.state === 3 ? "va.wait.keeper" : "va.wait.price");
}

// ---------------------------------------------------------------- reads
async function refresh() {
  if (!pool) return render();
  try {
    const v = await loadVaults(pool);
    await loadOpenDays(pool, v.pool, v.days);
    const p = await fetchPlan(pool.address);
    vs = v; plan = p && p.pool === pool.address ? p : null; readAt = Date.now(); loadErr = ""; lastOkAt = Date.now();
  } catch (e) { loadErr = errText(e); render(); return; }
  render();
  const v = vs!;
  await Promise.all([
    ...KINDS.map(async (k) => {
      const w = viewOf(k);
      try { members[k] = session && w ? await loadMember(w, session.address) : null; } catch { /* the next refresh retries */ }
      const m = members[k];
      for (const d of [m?.dep?.day, m?.red?.day]) if (d) await closeOf(pool, d, v.days).catch(() => null);
    }),
    (async () => { const w = viewOf(kind); if (w) try { hist[kind] = await loadHistory(w, v.pool.lastScheduled); } catch { /* shown as not read */ } })(),
    loadCloses(), loadActs(kind),
  ]);
  render(); refreshWallet();
}
async function loadCloses() {
  if (!pool) return;
  try {
    const d = await api<{ days: { day: number; cutoff: number; state: number; value: string }[] }>(`/days?s=${encodeURIComponent(pool.symbol)}`);
    for (const x of d.days ?? []) if (x.state === 3) closes.set(x.day, { cutoff: x.cutoff, value: Number(x.value) / 1e8 });
  } catch { /* the history then shows day numbers */ }
}
async function loadActs(k: Kind) {
  const w = viewOf(k); if (!w) return;
  try {
    const a = await api<{ rows: { ev: string; day: number; amount: string | null; tokens: string | null }[] }>(`/activity/${w.authority}`);
    const m = new Map<number, string[]>(), rows = a.rows ?? [];
    const asked = new Set(rows.filter((r) => r.ev === "DepositRequested").map((r) => r.day));
    for (const r of rows) {
      // an entry booked without its request in the index (made through the vault program) still says it entered
      const line = r.ev === "DepositRequested" ? pt("va.h.entered", { n: tok(BigInt(r.amount ?? "0")), tok: TOK }) : r.ev === "EntryBooked" && !asked.has(r.day) ? pt("va.h.enteredN")
        : r.ev === "RedeemRequested" ? pt("va.h.exited") : r.ev === "DepositCancelled" ? pt("va.h.cancelled", { n: tok(BigInt(r.tokens ?? "0")), tok: TOK }) : "";
      if (line && !(m.get(r.day) ?? []).includes(line)) m.set(r.day, [...(m.get(r.day) ?? []), line]);
    }
    acts[k] = m;
  } catch { /* the history then has no "the vault" column entries */ }
}

// ---------------------------------------------------------------- page parts
function youCard(w: VaultView) {
  const n = KN[kind], h = `<h2>${esc(pt(`va.you.title.${n}`))}</h2>`;
  if (!session) return `<section class="card pvyou">${h}<div class="note">${esc(pt("va.you.connect"))}</div></section>`;
  const m = members[kind];
  if (!m) return `<section class="card pvyou">${h}<div class="note">…</div></section>`;
  const lastClose = vs!.pool.lastSettled ? closes.get(vs!.pool.lastSettled) : undefined;
  const at = lastClose ? pt("va.you.at", { date: fmtDate(lastClose.cutoff), tok: TOK, px: usd(pxOf()) }) : pt("va.you.atNone", { tok: TOK, px: usd(pxOf()) });
  const rows: string[] = [];
  if (m.dep) {
    const d = closeDayOf(m.dep.day), val = m.dep.usdc + usdOf(w.v, m.dep.stock, vs!.pool.lastValue);
    rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.in", { usd: usd(usdNum(w.v, val)) }))}</b><span class="note">${esc(join(m.dep.stock > 0n ? pt("va.you.inAtParts", { parts: parts(w, m.dep.usdc, m.dep.stock), time: d ? fmtTime(d.cutoff) : "?" }) : pt("va.you.inAt", { time: d ? fmtTime(d.cutoff) : "?" }), waitLine(m.dep.day)))}</span></div></div>`);
  }
  if (m.red) {
    const d = closeDayOf(m.red.day);
    rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.out", { n: sh(w, m.red.shares), usd: usd(usdNum(w.v, worth(w, m.red.shares))) }))}</b><span class="note">${esc(join(pt("va.you.outAt", { time: d ? fmtTime(d.cutoff) : "?" }), waitLine(m.red.day)))}</span></div></div>`);
  }
  if (m.owed > 0n) {
    const liquid = w.usdcHeld >= w.v.pendingUsdc + m.owed;
    rows.push(`<div class="pvrow ok"><div><b>${esc(pt("va.you.claim", { usd: usd(usdNum(w.v, m.owed)) }))}</b>${liquid ? "" : `<span class="note">${esc(pt("va.err.notLiquid"))}</span>`}</div><button class="primary" id="pvclaim" ${busy || noSend() || !liquid ? "disabled" : ""}>${esc(pt("va.claim"))}</button></div>`);
  }
  if (m.unbooked && m.owed === 0n) rows.push(`<div class="pvrow"><div><b>${esc(pt("va.you.syncH"))}</b><span class="note">${esc(pt("va.you.sync"))}</span></div><button id="pvsync" ${busy || noSend() ? "disabled" : ""}>${esc(pt("va.sync"))}</button></div>`);
  const big = m.shares === 0n ? `<div class="note">${esc(pt(rows.length ? "va.you.noShares" : "va.you.none"))}</div>`
    : `<div class="pvbig">${esc(usd(usdNum(w.v, worth(w, m.shares))))}</div><div class="pvbigsub">${esc(pt("va.you.shares", { n: sh(w, m.shares), at }))}</div>`;
  return `<section class="card pvyou">${h}${big}${rows.length ? `<div class="pvrows">${rows.join("")}</div>` : ""}${msgs.you ? `<div class="note pmsg">${msgs.you}</div>` : ""}</section>`;
}

/** How far that sentence can be trusted (black-box 12-03 #06, #11): the plan's age, and whether the queue it read can
 *  still change (entries can be taken back until the user deadline; the vault decides from the final queue). */
function planNote() {
  if (!plan) return "";
  const now = chainNow(), age = Math.max(0, now - plan.at), a = age < 60 ? pt("vx.ago0") : pt("vx.agoM", { m: Math.floor(age / 60) });
  const txt = plan.final ? pt("va.planPlaced", { age: a }) : now >= plan.userCutoff ? pt("va.planGap", { age: a }) : pt("va.planQueue", { age: a });
  return `<p class="note pvplan">${esc(txt)}${age > 300 ? ` <span class="warn">${esc(pt("va.planOld", { m: Math.floor(age / 60) }))}</span>` : ""}</p>`;
}

/** The vault's exposure and why, in one sentence: the plan's action for this close in our words, or, without a plan,
 *  where its money is now. */
function whyLine(w: VaultView) {
  const n = KN[kind], pv = plan?.vaults[n];
  if (pv) {
    const L = Number(plan!.others.long), S = Number(plan!.others.short), r = L + S > 0 ? Math.abs(L - S) / (L + S) : 0;
    const streak = n === "stable" ? plan!.streak.long : plan!.streak.short;
    return pt(`va.why.${n}.${pv.action}${pv.action === "wait" && streak < 1 ? "0" : ""}`, { amt: `${tok(pv.amount)} ${TOK}`, pct: pct(r, 0), closes: streak === 1 ? pt("va.closes1") : pt("va.closesN", { n: streak }), tier: pt(n === "stable" ? "tier.S1" : "tier.L1"), sym: SYM });
  }
  const inPool = w.inPool + w.entering + w.feeTok > 0n;
  return pt(inPool ? `va.why.${n}.inNoPlan` : `va.why.${n}.outNoPlan`, { tier: pt(n === "stable" ? "tier.S1" : "tier.L1") });
}

function vaultCard(w: VaultView) {
  const n = KN[kind], v = w.v, px = pxOf(), P = vs!.pool;
  const tile = (label: string, value: string, sub: string) => `<div class="ptile"><span>${esc(label)}</span><b>${esc(value)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  const first = v.totalShares === 0n;
  const priceTile = w.navPerUnit == null ? tile(pt("va.px"), "—", pt("va.err.insolvent"))
    : tile(pt("va.px"), usd4(w.navPerUnit), first ? pt("va.pxFirst") : pt("va.pxSince", { pct: (Math.abs(w.navPerUnit - 1) < 0.00005 ? "" : w.navPerUnit > 1 ? "+" : "−") + pct(Math.abs(w.navPerUnit - 1), 2) }));
  const nav = w.nav ?? 0n;
  const totalTile = tile(pt("va.total"), usd(usdNum(v, nav)), nav === 0n ? pt(v.pendingUsdc + v.pendingStock > 0n ? "va.totalFirst" : "va.totalEmpty") : v.capUsd > 0n ? pt("va.cap", { usd: usd(usdNum(v, v.capUsd)) }) : pt("va.totalSub"));
  const expTile = tile(pt("va.exp"), xOf(w.exposure), nav === 0n ? pt("va.expEmpty") : pt("va.expSub", { sym: SYM, x: String(Number(w.exposure.toFixed(2))) }));
  // its money in the pool, and the funding that position earns or pays at today's sides
  const t = P.tiers[v.tier], tierName = t ? pt(`tier.${t.isLong ? "L" : "S"}${t.c}`) : "?";
  let L = 0, S = 0; for (const x of P.tiers) { if (x.isLong) L += x.c * Number(x.held); else S += x.c * Number(x.held); }
  const fd = L + S > 0 ? (P.fundingBps / 1e4) * ((L - S) / (L + S)) : 0;
  const posTok = w.inPool + w.feeTok, posUsd = (Number(posTok) / 1e8) * px;
  const crowded = fd > 0 ? !!t?.isLong : fd < 0 ? !t?.isLong : false;
  const rate = t ? Math.abs(fd) * t.c * w.matched : 0, perDay = posUsd * rate * (crowded ? -1 : 1);
  const rows: [string, string][] = [];
  rows.push([pt("va.inPool"), posTok > 0n ? esc(pt("va.inPoolVal", { n: tok(posTok), tok: TOK, usd: usd(posUsd), tier: tierName, pct: pct(w.matched, 0) })) : esc(pt("va.inPoolNone"))]);
  if (w.entering > 0n || w.exiting > 0n) rows.push([pt("va.moving"), esc([w.entering > 0n ? pt("va.movingIn", { n: tok(w.entering), tok: TOK }) : "", w.exiting > 0n ? pt("va.movingOut", { n: tok(w.exiting), tok: TOK }) : ""].filter(Boolean).join(" · "))]);
  rows.push([pt("va.funding"), posTok === 0n ? esc(pt("va.fundingOut")) : rate === 0 ? esc(pt("va.fundingNone")) : esc(pt(perDay >= 0 ? "va.fundingGet" : "va.fundingPay", { usd: usd(Math.abs(perDay)), pct: pct(rate, 3) }))]);
  rows.push([pt("va.fees"), esc(w.authority === P.treasury ? pt("va.feesTreasury", { usd: usd((Number(w.feeTok) / 1e8) * px) }) : pt("va.feesFree", { pct: pct(P.feeBps / 1e4, 1) }))]);
  const pendUsd = v.pendingUsdc + usdOf(v, v.pendingStock, P.lastValue);
  rows.push([pt("va.queue"), esc(pendUsd === 0n && v.queuedShares === 0n ? pt("va.queueNone") : pt("va.queueVal", { inn: usd(usdNum(v, pendUsd)), out: sh(w, v.queuedShares) }))]);
  rows.push([pt("va.owed"), esc(v.owedUsdc === 0n ? pt("va.owedNone") : pt("va.owedVal", { usd: usd(usdNum(v, v.owedUsdc)) }))]);
  const reason = plan?.vaults[n]?.reason;
  return `<section class="card pvv"><div class="pmkh"><h2>${esc(pt(`va.name.${n}`))}</h2>${v.paused ? `<span class="pill warnp">${esc(pt("va.paused"))}</span>` : ""}</div>
    <div class="ptiles">${priceTile}${totalTile}${expTile}</div>
    <p class="pvwhy">${esc(whyLine(w))}</p>${planNote()}
    <dl class="pkv pvkv">${rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${val}</dd>`).join("")}</dl>
    <details class="pdecay"><summary>${esc(pt("va.how"))}</summary><div class="note">${pt(`va.howVault.${n}`, { tok: esc(TOK) })}${reason ? `<br>${esc(pt("va.keeperSays", { r: reason }))}` : ""}</div></details>
    ${limits(w)}<p class="note pvsafe"><a href="/docs#vaults">${esc(pt("va.safeLink"))}</a></p>
  </section>`;
}

/** The share price at each close it was priced at, as a line (one series: the title names it) with a tooltip per point. */
function chart(w: VaultView, pts: { t: number; px: number; label: string }[]) {
  if (pts.length < 2) return "";
  // drawn at the width it is shown (phones too), so its 11 px labels stay 11 px
  const W = innerWidth < 700 ? Math.max(260, innerWidth - 72) : 600, H = innerWidth < 700 ? 130 : 150, padL = 56, padR = 12, padT = 10, padB = 24;
  const lo = Math.min(...pts.map((p) => p.px)), hi = Math.max(...pts.map((p) => p.px)), span = hi - lo || Math.max(0.0001, hi * 0.001);
  const x = (i: number) => padL + (i / (pts.length - 1)) * (W - padL - padR), y = (v: number) => padT + (1 - (v - lo) / span) * (H - padT - padB);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.px).toFixed(1)}`).join("");
  const dots = pts.length <= 40 ? pts.map((p, i) => `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(p.px).toFixed(1)}" r="4"/>`).join("") : "";
  const hits = pts.map((p, i) => `<rect class="hit" data-tip="${esc(p.label)}" x="${(x(i) - (W - padL - padR) / pts.length / 2).toFixed(1)}" y="0" width="${((W - padL - padR) / pts.length).toFixed(1)}" height="${H}"><title>${esc(p.label)}</title></rect>`).join("");
  return `<figure class="pvchart" aria-label="${esc(pt("va.chartLabel", { name: pt(`va.name.${KN[kind]}`) }))}"><svg viewBox="0 0 ${W} ${H}" role="img">
    <line class="ax" x1="${padL}" x2="${W - padR}" y1="${y(lo).toFixed(1)}" y2="${y(lo).toFixed(1)}"/><line class="ax" x1="${padL}" x2="${W - padR}" y1="${y(hi).toFixed(1)}" y2="${y(hi).toFixed(1)}"/>
    <text x="${padL - 6}" y="${(y(hi) + 4).toFixed(1)}" text-anchor="end">${esc(usd4(hi))}</text><text x="${padL - 6}" y="${(y(lo) + 4).toFixed(1)}" text-anchor="end">${esc(usd4(lo))}</text>
    <text x="${padL}" y="${H - 6}">${esc(pts[0].label.split(" · ")[0])}</text><text x="${W - padR}" y="${H - 6}" text-anchor="end">${esc(pts[pts.length - 1].label.split(" · ")[0])}</text>
    <path class="ln" d="${path}"/>${dots}${hits}</svg><figcaption class="pvtip" id="pvtip">${esc(pt("va.chartHint"))}</figcaption></figure>`;
}

function historyCard(w: VaultView) {
  const h = hist[kind], a = acts[kind] ?? new Map<number, string[]>();
  const title = `<h2>${esc(pt("va.h.title"))}</h2>`;
  if (!h) return `<section class="card pvhist">${title}<div class="note">…</div></section>`;
  const dateOf = (d: number) => { const c = closes.get(d) ?? (vs?.days.get(d) ? { cutoff: vs.days.get(d)!.cutoff, value: Number(vs.days.get(d)!.value) / 1e8 } : null); return c ? fmtDate(c.cutoff) : pt("h.dayN", { n: d }); };
  const priced = h.map((vd) => ({ vd, px: vd.totalShares > 0n ? perUnit(w.v, vd.nav, vd.totalShares) : 1 }));
  if (!priced.length && !a.size) {
    const first = w.v.openDays[0];
    return `<section class="card pvhist">${title}<div class="note">${esc(first ? pt("va.h.noneYet", { time: fmtTime(closeDayOf(first)?.cutoff ?? 0) }) : pt("va.h.none"))}</div></section>`;
  }
  const pts = priced.map(({ vd, px }) => ({ t: vd.pricedAtDay, px, label: `${dateOf(vd.pricedAtDay)} · ${usd4(px)}` }));
  // one row per close where it was priced or moved in the pool, newest first
  const days = [...new Set([...priced.map((p) => p.vd.pricedAtDay), ...a.keys()])].filter((d) => d <= (vs?.pool.lastSettled ?? d)).sort((x, y) => y - x).slice(0, 40);
  const byDay = new Map(priced.map((p, i) => [p.vd.pricedAtDay, { ...p, prev: priced[i - 1]?.px }]));
  const rows = days.map((d) => {
    const p = byDay.get(d), c = closes.get(d), chg = p && p.prev ? p.px / p.prev - 1 : null;
    const inn = p ? usdNum(w.v, priced.filter((q) => q.vd.pricedAtDay === d).reduce((s, q) => s + q.vd.depUsd, 0n)) : 0;
    const out = p ? usdNum(w.v, priced.filter((q) => q.vd.pricedAtDay === d).reduce((s, q) => s + q.vd.usdcOut, 0n)) : 0;
    return `<tr><td data-l="">${esc(dateOf(d))}</td><td class="num" data-l="${esc(pt("va.h.close", { tok: TOK }))}">${c ? esc(usd(c.value)) : "—"}</td>
      <td class="num" data-l="${esc(pt("va.h.px"))}">${p ? esc(usd4(p.px)) : `<span class="note">${esc(pt("va.h.notPriced"))}</span>`}${chg != null ? ` <span class="note">${esc((chg >= 0 ? "+" : "−") + pct(Math.abs(chg), 2))}</span>` : ""}</td>
      <td class="num" data-l="${esc(pt("va.h.flows"))}">${p ? esc(pt("va.h.flowsVal", { inn: usd(inn), out: usd(out) })) : "—"}</td>
      <td data-l="${esc(pt("va.h.did"))}">${esc((a.get(d) ?? []).join(" · ") || pt("va.h.didNothing"))}</td></tr>`;
  }).join("");
  return `<section class="card pvhist">${title}<p class="note">${esc(pt("va.h.sub"))}</p>${chart(w, pts)}
    <div class="ptbl"><table><thead><tr><th>${esc(pt("va.h.date"))}</th><th class="num">${esc(pt("va.h.close", { tok: TOK }))}</th><th class="num">${esc(pt("va.h.px"))}</th><th class="num">${esc(pt("va.h.flows"))}</th><th>${esc(pt("va.h.did"))}</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

/** The limits this vault runs under now, read from the vault, folded away: what they mean (the keeper, the desk) is on
 *  the docs page's "Vaults: safety" (/docs#vaults). */
function limits(w: VaultView) {
  const v = w.v;
  const rows: [string, string][] = [
    [pt("va.lim.bound"), pt("va.lim.boundVal", { b: pct(v.tradeBoundBps / 1e4, 0) })],
    [pt("va.lim.cap"), pt("va.lim.capVal", { t: pct(v.turnoverBps / 1e4, 0) })],
    ...(kind === STOCK ? [[pt("va.lim.exp"), pt("va.lim.expVal", { s: pct(v.exposureSlackBps / 1e4, 0) })] as [string, string]] : [])];
  return `<details class="pdecay pvlim"><summary>${esc(pt("va.lim.title"))}</summary><dl class="pkv pvkv">${rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join("")}</dl></details>`;
}

/** The close a request sent now is priced at, and a note when this close's window has just ended (the gap). */
function requestInfo() {
  if (!vs) return null;
  const P = vs.pool, now = chainNow(), d = requestDay(P, vs.days, now);
  let gap = "";
  for (let k = P.lastSettled + 1; k <= P.lastScheduled; k++) {
    const day = vs.days.get(k);
    if (day && day.state === 1 && day.cutoff - P.userLeadSecs <= now && now < day.cutoff && P.userLeadSecs > 0) gap = pt("va.gap", { t1: fmtTime(day.cutoff), when: deadlineText(day.cutoff - P.userLeadSecs) });
  }
  return { d, gap };
}

function actionCard(w: VaultView) {
  const v = w.v, n = KN[kind], m = members[kind], P = vs!.pool;
  const ri = requestInfo(), d = ri?.d ?? null, cd = d ? closeDayOf(d.day) ?? d : null;
  const seg = `<div class="pvseg" role="tablist">${(["deposit", "withdraw"] as const).map((x) => `<button role="tab" aria-selected="${mode === x}" class="${mode === x ? "on" : ""}" data-mode="${x}"${busy ? " disabled" : ""}>${esc(pt(`va.${x}`))}</button>`).join("")}</div>`;
  const when = d && cd ? `<div class="note">${esc(pt(mode === "deposit" ? "va.pricedAt" : "va.paidAt", { time: fmtTime(cd.cutoff) }))}${P.userLeadSecs > 0 ? `<br>${esc(pt("vx.until", { when: deadlineText(d.cutoff - P.userLeadSecs) }))}` : ""}</div>` : "";
  const gap = ri?.gap ? `<div class="note pwarn">${esc(ri.gap)}</div>` : "";
  let body = "", problem = "", can = false, label = "";
  if (mode === "deposit") {
    const u = parseUnits(usdcStr, v.usdcDecimals) ?? 0n, s = kind === STOCK ? parseUnits(stockStr, 8) ?? 0n : 0n;
    const val = u + usdOf(v, s, P.lastValue);
    const box = (id: string, str: string, unit: string, bal: bigint | null, balTxt: string) => `<label class="pamt"><span>${esc(pt("va.amount", { unit }))} <small class="note">${bal != null ? esc(pt("ord.balance", { n: balTxt, tok: unit })) : ""}</small></span>
      <span class="pin"><input id="${id}" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(str)}"${busy ? " disabled" : ""}><span class="unit">${esc(unit)}</span>${bal != null && bal > 0n ? `<button class="ghost" data-max="${id}"${busy ? " disabled" : ""}>${esc(pt("ord.max"))}</button>` : ""}</span></label>`;
    body = box("pvusdc", usdcStr, "USDC", m ? m.usdcBal : null, m ? usdNum(v, m.usdcBal).toLocaleString("en-US", { maximumFractionDigits: 2 }) : "")
      + (kind === STOCK ? box("pvstock", stockStr, TOK, m ? m.stockBal : null, m ? tok(m.stockBal) : "") : "");
    const pend = v.pendingUsdc + usdOf(v, v.pendingStock, P.lastValue), room = v.capUsd > 0n ? v.capUsd - v.lastNav - pend : null;
    const pendOther = m?.dep && d && m.dep.day !== d.day ? closeDayOf(m.dep.day) : null;
    const bad = amountWhy(usdcStr, v.usdcDecimals) || (kind === STOCK ? amountWhy(stockStr, 8) : "");
    problem = !session ? pt("ord.connect") : v.paused ? pt("va.err.paused") : bad ? bad
      : !d ? pt("va.err.noDay") : pendOther ? pt("va.err.pendDep", { time: fmtTime(pendOther.cutoff) })
      : s > 0n && P.lastValue === 0n ? pt("perr.NoPrice")
      : m && (u > m.usdcBal || s > m.stockBal) ? pt("ord.tooBig") : val > 0n && val < 10n ** BigInt(v.usdcDecimals) ? pt("va.err.min")
      : room != null && val > room ? pt("va.err.cap", { usd: usd(usdNum(v, room > 0n ? room : 0n)) }) : w.nav == null ? pt("va.err.insolvent") : "";
    can = !problem && val > 0n && !!m && !busy && !noSend();
    label = val > 0n ? pt("va.depositBtn", { usd: usd(usdNum(v, val)) }) : pt("va.deposit");
    body += val > 0n && !problem ? `<div class="pvprev"><span>${esc(pt("va.depPrev", { usd: usd(usdNum(v, val)), n: w.navPerUnit ? (usdNum(v, val) / w.navPerUnit).toLocaleString("en-US", { maximumFractionDigits: 2 }) : "?" }))}</span></div>` : "";
    if (TESTNET && m && m.usdcBal === 0n && (kind === STABLE || m.stockBal === 0n)) body += `<div class="note">${pt("va.toFaucet")}</div>`;
    if (kind === STOCK) body += `<div class="note">${esc(pt("va.paidUsdc.stock", { tok: TOK }))}</div>`;
  } else {
    const mine = m?.shares ?? 0n, value = worth(w, mine);
    const usdWant = wBy === "usd" ? parseUnits(wUsdStr, v.usdcDecimals) : null;
    const shares = wBy === "pct" ? (wPct >= 100 ? mine : (mine * BigInt(wPct)) / 100n) : usdWant == null || value === 0n ? 0n : usdWant >= value ? mine : (usdWant * mine) / value;
    body = `<div class="pvwmode"><span class="note">${esc(pt("va.by"))}</span>${(["pct", "usd"] as const).map((b) => `<button class="${wBy === b ? "primary" : ""}" data-by="${b}"${busy ? " disabled" : ""}>${esc(pt(`va.by.${b}`))}</button>`).join("")}</div>`
      + (wBy === "pct" ? `<div class="pvpcts">${[25, 50, 75, 100].map((p) => `<button class="${wPct === p ? "on" : ""}" data-pct="${p}"${busy ? " disabled" : ""}>${p}%</button>`).join("")}</div>`
        : `<label class="pamt"><span>${esc(pt("va.wAmount"))} <small class="note">${m ? esc(pt("va.wHave", { usd: usd(usdNum(v, value)) })) : ""}</small></span><span class="pin"><input id="pvwusd" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(wUsdStr)}"${busy ? " disabled" : ""}><span class="unit">USD</span></span></label>`);
    const pendOther = m?.red && d && m.red.day !== d.day ? closeDayOf(m.red.day) : null;
    const bad = wBy === "usd" ? amountWhy(wUsdStr, v.usdcDecimals) : "";
    problem = !session ? pt("ord.connect") : mine === 0n ? pt("va.err.noShares") : bad ? bad
      : !d ? pt("va.err.noDay") : pendOther ? pt("va.err.pendRed", { time: fmtTime(pendOther.cutoff) }) : "";
    can = !problem && shares > 0n && !busy && !noSend();
    label = pt("va.withdrawBtn");
    body += shares > 0n && !problem ? `<div class="pvprev"><span>${esc(pt("va.wPrev", { n: sh(w, shares), usd: usd(usdNum(v, worth(w, shares))) }))}</span></div>` : "";
    body += `<div class="note">${esc(kind === STOCK ? pt("va.paidUsdc.stock", { tok: TOK }) : pt("va.paidUsdc.stable"))}</div>`;
  }
  return `<section class="card pord pvact"><h2>${esc(pt(`va.act.${n}`))}</h2>${seg}${gap}${body}${problem ? `<div class="note warn">${esc(problem)}</div>` : ""}${when}
    <button class="primary big" id="pvgo" ${can ? "" : "disabled"}>${esc(label)}</button>${msgs.act ? `<div class="note pmsg">${msgs.act}</div>` : ""}</section>`;
}

function render() {
  const root = document.getElementById("perp")!;
  const keep = document.activeElement instanceof HTMLInputElement ? { id: document.activeElement.id, pos: document.activeElement.selectionStart } : null;
  const hero = `<section class="phero"><h1>${pt("va.h1")}</h1><p>${esc(pt("va.intro"))}</p>${TESTNET ? `<a class="btn pfaucetcta" href="/faucet">${esc(pt("va.faucetCta"))}</a>` : ""}</section>`;
  const tabs = `<div class="pvtabs" role="tablist">${KN.map((n, k) => `<button role="tab" aria-selected="${k === kind}" class="pvtab${k === kind ? " on" : ""}" data-kind="${k}"${busy ? " disabled" : ""}><b>${esc(pt(`va.name.${n}`))}</b><small>${esc(pt(`va.tag.${n}`, { sym: SYM, tok: TOK }))}</small></button>`).join("")}</div>`;
  if (!pool) { root.innerHTML = hero + `<div class="note">${esc(pt("va.noPool"))}</div>`; return; }
  if (!vs) {
    root.innerHTML = hero + tabs + (loadErr ? `<div class="card pwarn perr" title="${esc(loadErr)}"><p>${esc(pt("err.readPools"))}</p><button class="ghost" id="pretry">${esc(pt("err.retry"))}</button></div>` : `<div class="note">${esc(pt("va.loading"))}</div>`);
    bind(); return;
  }
  const w = viewOf(kind);
  if (!w) { root.innerHTML = hero + tabs + `<div class="card"><p class="note">${esc(pt("va.notYet"))}</p></div>`; bind(); return; }
  const stale = loadErr && lastOkAt ? `<div class="card pwarn perr" title="${esc(loadErr)}"><p>${esc(pt("err.stale", { time: new Date(lastOkAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) }))}</p><button class="ghost" id="pretry">${esc(pt("err.retry"))}</button></div>` : "";
  root.innerHTML = hero + tabs + stale + `<div class="pgrid">${youCard(w)}${actionCard(w)}${vaultCard(w)}${historyCard(w)}</div>`;
  bind();
  if (keep?.id) { const el = document.getElementById(keep.id); if (el instanceof HTMLInputElement) { el.focus(); if (keep.pos != null) el.setSelectionRange(keep.pos, keep.pos); } }
}

// ---------------------------------------------------------------- actions
async function run(key: string, fn: () => Promise<string>) {
  if (busy) return;
  busy = true; msgs[key] = esc(pt("ord.sending")); render();
  try { msgs[key] = await fn(); }
  catch (e: any) { msgs[key] = e?.unconfirmed ? esc(pt("ord.notConfirmed")) + txLink(e.txid) : `<span class="warn">${esc(pt("err", { err: errText(e) }))}</span>`; }
  finally { busy = false; await refresh(); }
}
/** Re-reads the vault, the member and the day a request now belongs to, right before sending. */
async function fresh(k: Kind) {
  const v = await loadVaults(pool!);
  await loadOpenDays(pool!, v.pool, v.days);
  const w = (k === STABLE ? v.stable : v.stock);
  if (!w || !session) throw new Error(pt("va.notYet"));
  const mv = await loadMember(w, session.address), d = requestDay(v.pool, v.days, v.now);
  const cd = d ? await closeOf(pool!, d.day, v.days) : null;
  return { v, w, mv, d, cd };
}

function bind() {
  document.querySelectorAll<HTMLButtonElement>("button[data-kind]").forEach((b) => (b.onclick = () => {
    const k = Number(b.dataset.kind) as Kind; if (k === kind || busy) return;
    kind = k; usdcStr = stockStr = wUsdStr = ""; wPct = 0; delete msgs.act; delete msgs.you;
    const u = new URL(location.href); u.searchParams.set("v", KN[k]); history.replaceState(null, "", u);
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
    const w = viewOf(kind), m = members[kind]; if (!w || !m || busy) return;
    const str = (raw: bigint, dec: number) => { const s = raw.toString().padStart(dec + 1, "0"); const f = s.slice(-dec).replace(/0+$/, ""); return s.slice(0, -dec) + (f ? "." + f : ""); };
    if (b.dataset.max === "pvusdc") usdcStr = str(m.usdcBal, w.v.usdcDecimals); else stockStr = str(m.stockBal, 8);
    render();
  }));
  // the chart's tooltip line: the point under the pointer (or finger)
  const tip = document.getElementById("pvtip");
  if (tip) document.querySelectorAll<SVGRectElement>(".pvchart rect.hit").forEach((r) => { r.onpointerenter = () => { tip.textContent = r.dataset.tip ?? ""; }; });
  const go = document.getElementById("pvgo");
  if (go) go.onclick = () => {
    // the form and the vault as they are at the click (audit 12-03, Base I13/I15): switching between deposit and
    // withdraw, or editing an amount while the wallet asks, never changes what is sent; the panel is off until done
    const F = { k: kind, mode, usdcStr, stockStr, wBy, wPct, wUsdStr }, s = session;
    run("act", async () => {
      if (!s?.send) throw new Error(pt("ord.connect"));
      const f = await fresh(F.k);
      if (!f.d || !f.cd) throw new Error(pt("va.err.noDay"));
      if (F.mode === "deposit") {
        const u = parseUnits(F.usdcStr, f.w.v.usdcDecimals) ?? 0n, st = F.k === STOCK ? parseUnits(F.stockStr, 8) ?? 0n : 0n;
        // checked again on what was just read: a request of another close still waiting, the wallet's balance
        if (f.mv.dep && f.mv.dep.day !== f.d.day) { const c = closeDayOf(f.mv.dep.day); throw new Error(pt("va.err.pendDep", { time: c ? fmtTime(c.cutoff) : "?" })); }
        if (u > f.mv.usdcBal || st > f.mv.stockBal) throw new Error(pt("ord.tooBig"));
        const sig = await s.send(await depositIx(f.w, f.mv, s.publicKey, f.d.day, u, st));
        usdcStr = stockStr = "";
        return esc(pt("va.sentDep", { time: fmtTime(f.cd.cutoff) })) + txLink(sig);
      }
      const mine = f.mv.shares, value = payout(f.w.nav, f.w.v.totalShares, mine);
      const want = F.wBy === "usd" ? parseUnits(F.wUsdStr, f.w.v.usdcDecimals) : null;
      const shares = F.wBy === "pct" ? (F.wPct >= 100 ? mine : (mine * BigInt(F.wPct)) / 100n) : want == null || value === 0n ? 0n : want >= value ? mine : sharesFor(f.w.nav, f.w.v.totalShares, want);
      if (shares <= 0n) throw new Error(pt("va.err.noShares"));
      if (f.mv.red && f.mv.red.day !== f.d.day) { const c = closeDayOf(f.mv.red.day); throw new Error(pt("va.err.pendRed", { time: c ? fmtTime(c.cutoff) : "?" })); }
      const sig = await s.send(await withdrawIx(f.w, f.mv, s.publicKey, f.d.day, shares));
      wPct = 0; wUsdStr = "";
      return esc(pt("va.sentRed", { time: fmtTime(f.cd.cutoff) })) + txLink(sig);
    });
  };
  const cl = document.getElementById("pvclaim");
  if (cl) cl.onclick = () => run("you", async () => {
    const s = session; if (!s?.send) throw new Error(pt("ord.connect"));
    const k = kind, f = await fresh(k), amt = f.mv.owed;
    const sig = await s.send(await claimIx(f.w, f.mv, s.publicKey));
    return esc(pt("va.claimed", { usd: usd(usdNum(f.w.v, amt)) })) + txLink(sig);
  });
  const sy = document.getElementById("pvsync");
  if (sy) sy.onclick = () => run("you", async () => {
    const s = session; if (!s?.send) throw new Error(pt("ord.connect"));
    const f = await fresh(kind);
    const sig = await s.send(await syncIx(f.w, f.mv, s.publicKey));
    return esc(pt("va.synced")) + txLink(sig);
  });
}

// ---------------------------------------------------------------- boot
mountShell("vault");
document.title = `SharePot · ${pt("va.title")}`;
onSession((s) => { session = s; members[0] = members[1] = null; refresh(); });
onHealth(() => render());
render();
refresh();
setInterval(() => { if (!busy && document.visibilityState === "visible") refresh(); }, 30_000);
// the request window moves with the clock: re-draw each minute so "until …" and the gap note stay true
setInterval(() => { if (!busy && document.visibilityState === "visible") render(); }, 60_000);
