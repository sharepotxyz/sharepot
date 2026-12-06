// SharePot Perp — daily closes (/history): one stock at a time (tabs; ?s=<SYMBOL>), its live pool's every scheduled day,
// newest first, with the close it settled on, where that price came from (Yahoo, Nasdaq's second opinion, Chainlink on
// Base mainnet), what moved between the sides, the funding, the transactions, and a button that hashes the evidence file
// in the browser and compares it with the hash on-chain. Below, the stock's older (retired) pools, each folded in a
// section of its own: every pool numbers its own days from 1 and keeps its own evidence, so a day and its file are always
// asked for by the pool's address (/api/days?pool=, /api/evidence/<address>/<day>), never by the symbol alone (judge
// review 2026-12-06: Check on an older pool's row fetched the live pool's file of the same day number). ?pool=<address>
// of an older pool opens the page on its stock with that pool's section open (and #day-N scrolls to its day N).
import { ALL_POOLS, LOCALE, POOLS, addrLink, api, bindPoolTabs, esc, pickedPool, poolTabs, short, type Pool, fmtDate, fmtTime, left, pct, pt, spct, tok, txLink, usd, PROPOSED, SETTLED, SKIPPED, SCHEDULED } from "./perp-core";
import { mountShell } from "./perp-shell";
import * as ext from "./perp-ext";

type Sess = { date: string; close: number; prevClose: number; prevDate: string; dividend: number; movePpm: number | null; nasdaq: boolean | null; nasdaqClose: number | null; nasdaqNote: string | null;
  /** the official-close rule and Alpaca's SIP close when it matched (days from 2026-12-03; absent before) */ official?: string | null; alpacaClose?: number | null };
type Day = {
  day: number; date: string; cutoff: number; state: number; value: string; proposedAt: number; evidenceHash: string; disputeEnds: number | null; rejected: number; rolledTo: number | null;
  proposeTx: string | null; settleTx: string | null; settledAt: number | null; prevValue: string | null; longExp: string | null; shortExp: string | null; moved: string | null; funding: string | null;
  evidence: { sessions: Sess[]; close: number | null; chainlink: { diffBps: number; price: number; updatedAt: number; feed: string } | null; sources: string[] } | null;
};
type Days = { at: number; symbol: string; tokenSymbol: string; pool: string; retired?: boolean; explorer: string; feed: string | null; disputeWindowSecs: number; indexedAt: number | null; days: Day[] };
/** An older pool of the stock shown: its days (null until read) and the last read's error. */
type Older = { pool: Pool; data: Days | null; err: string; busy: boolean };

const addrKey = (p: Pool) => p.address.toLowerCase();
/** The live pool of `p`'s stock (p itself when it is live, or when its stock has no live pool). */
const liveOf = (p: Pool | null) => (p && p.retired ? POOLS.find((x) => x.symbol === p.symbol) ?? p : p);
const picked = pickedPool();
let pool: Pool | null = liveOf(picked);
let data: Days | null = null, err = "";
let older: Older[] = [], olderAt = 0;
/** The older pools' sections the visitor has open (by address), kept across redraws; the one ?pool= named starts open. */
const opened = new Set<string>(picked && picked !== pool ? [addrKey(picked)] : []);
/** The pool whose day #day-N in the address names, scrolled to once its days are drawn (null: done or none). */
let scrollTo: { k: string; day: number } | null = (() => { const m = /^#day-(\d{1,6})$/.exec(location.hash); return m && picked ? { k: addrKey(picked), day: Number(m[1]) } : null; })();
const checks: Record<string, string> = {};   // "<pool address>:<day>" -> result line (HTML)
const checkKey = (p: Pool, day: number) => `${addrKey(p)}:${day}`;
/** The evidence file of `day` in pool `p`, by its address (one of the build's or the site's own pools, never the visitor's text). */
const evidenceUrl = (p: Pool, day: number) => `/api/evidence/${encodeURIComponent(p.address)}/${day}`;
const daysOf = async (p: Pool) => {
  const d = await api<Days>(`/days?pool=${encodeURIComponent(p.address)}`);
  if (!Array.isArray((d as any)?.days)) throw new Error("unexpected response from /api/days");   // HTML, {} or [] (audit 11-22 F033)
  return d;
};
/** The older pools of the stock shown, as the site lists them now (a pool /api/health adds later joins the list). */
function syncOlder() {
  const want = pool ? ALL_POOLS.filter((p) => p.retired && p !== pool && p.symbol === pool!.symbol) : [];
  older = want.map((p) => older.find((o) => o.pool === p) ?? { pool: p, data: null, err: "", busy: false });
}

function pill(d: Day, now: number) {
  if (d.state === SETTLED) return `<span class="pill ok">${esc(pt("h.settled"))}</span>`;
  if (d.state === PROPOSED) return `<span class="pill warnp">${esc(pt("h.inDispute"))}</span>`;
  if (d.state === SKIPPED) return `<span class="pill">${esc(pt("h.skipped"))}</span>`;
  return d.cutoff > now ? `<span class="pill">${esc(pt("h.next"))}</span>` : `<span class="pill warnp">${esc(pt("h.waiting"))}</span>`;
}

function dayCard(p: Pool, d: Day, prevSettled: Day | undefined, now: number) {
  const v = Number(d.value) / 1e8, ev = d.evidence, TOK = p.tokenSymbol, k = checkKey(p, d.day);
  const rows: string[] = [];
  const row = (k: string, val: string) => rows.push(`<dt>${esc(pt(k))}</dt><dd>${val}</dd>`);
  if (d.state === SCHEDULED && d.cutoff > now) row("h.closesAt", esc(pt("h.closesAtVal", { time: fmtTime(d.cutoff), left: left(d.cutoff, now) })) + (ext.deadlineNote(d.cutoff, now, p) ? `<br><span class="note">${esc(ext.deadlineNote(d.cutoff, now, p))}</span>` : ""));
  if (d.state === SCHEDULED && d.cutoff <= now) row("h.status", esc(pt("h.waitingNote")));
  if (d.state === SKIPPED) row("h.status", esc(pt("h.skippedNote", { day: d.rolledTo ?? "?" })));
  if (ev?.sessions?.length) {
    for (const s of ev.sessions) {
      row("h.close", `<b>${usd(s.close)}</b> <span class="note">${esc(pt("h.closeOf", { date: s.date }))}${s.dividend ? " · " + esc(pt("h.dividend", { d: usd(s.dividend) })) : ""}</span>`);
      const alt = ext.sourceRow(p, s);   // a demo pool: the recorded session it replayed
      if (alt) rows.push(`<dt>${esc(alt.label)}</dt><dd>${alt.html}</dd>`);
      else row("h.nasdaq", s.nasdaq === true ? `<span class="gain">✓</span> ${esc(pt("h.nasdaqAgreed", { close: usd(s.nasdaqClose ?? s.close) }))}` : s.nasdaq === false ? esc(pt("h.nasdaqSameRange"))
        : s.alpacaClose != null ? `<span class="gain">✓</span> ${esc(pt("h.alpacaAgreed", { close: usd(s.alpacaClose) }))}` : esc(pt("h.nasdaqNone")));
    }
  }
  if (ev?.chainlink) row("h.chainlink", `${usd(ev.chainlink.price)} · ${esc(pt("h.chainlinkDiff", { pct: pct(ev.chainlink.diffBps / 1e4, 2) }))} ${addrLink(ev.chainlink.feed, pt("h.feed"), "https://basescan.org")}`);
  if (d.state === PROPOSED || d.state === SETTLED) {
    const base = d.prevValue ? Number(d.prevValue) / 1e8 : prevSettled ? Number(prevSettled.value) / 1e8 : 0;
    row("h.value", `${v.toLocaleString("en-US", { maximumFractionDigits: 8 })}${base ? ` <span class="${v >= base ? "gain" : "drop"}">${esc(spct(v / base - 1))}</span>` : ` <span class="note">${esc(pt("h.first"))}</span>`}`);
  }
  if (d.state === PROPOSED && d.disputeEnds) row("h.dispute", esc(pt("h.disputeUntil", { time: fmtTime(d.disputeEnds), left: left(d.disputeEnds, now) })));
  if (d.state === SETTLED) {
    const L = Number(d.longExp ?? 0) / 1e8, S = Number(d.shortExp ?? 0) / 1e8, up = d.prevValue ? Number(d.value) > Number(d.prevValue) : false;
    const px = Number(d.value) / 1e8, usd0 = (x: number) => "$" + Math.round(x * px).toLocaleString("en-US");
    row("h.sides", esc(pt("h.sidesVal", { l: L.toLocaleString("en-US", { maximumFractionDigits: 2 }), s: S.toLocaleString("en-US", { maximumFractionDigits: 2 }), tok: TOK, lu: usd0(L), su: usd0(S) })));
    const moved = BigInt(d.moved ?? "0"), fund = BigInt(d.funding ?? "0");
    row("h.moved", moved > 0n ? esc(pt(up ? "h.movedUp" : "h.movedDown", { n: tok(moved, 6), tok: TOK })) : esc(pt(d.prevValue ? "h.movedNone" : "h.movedFirst")));
    row("h.funding", fund > 0n ? esc(pt(L > S ? "h.fundLongs" : "h.fundShorts", { n: tok(fund, 6), tok: TOK })) : esc(pt("h.fundNone")));
  }
  if (d.rejected) row("h.rejected", esc(pt("h.rejectedVal", { n: d.rejected })));
  const links = [d.proposeTx ? txLink(d.proposeTx, pt("h.txProposed")) : "", d.settleTx ? txLink(d.settleTx, pt(d.state === SKIPPED ? "h.txSkipped" : "h.txSettled")) : ""].filter(Boolean).join(" ·");
  const hasHash = /^0x[0-9a-fA-F]{64}$/.test(d.evidenceHash) && !/^0x0{64}$/.test(d.evidenceHash);
  const evidence = hasHash ? `<div class="pevid"><div><span class="note">${esc(pt("h.hash"))}</span> <code class="mono">${esc(d.evidenceHash.slice(0, 10) + "…" + d.evidenceHash.slice(-8))}</code></div>
      <div class="prow">${ev ? `<button data-check="${esc(k)}">${esc(pt("h.check"))}</button><a class="btn" href="${esc(evidenceUrl(p, d.day))}" target="_blank" rel="noopener">${esc(pt("h.file"))}</a>` : `<span class="note">${esc(pt("h.noFile"))}</span>`}${(ev?.sources ?? []).slice(0, 2).map((u) => `<a class="btn" href="${esc(u)}" target="_blank" rel="noopener nofollow">${esc(pt("h.source", { host: new URL(u).hostname }))}</a>`).join("")}</div>
      ${checks[k] ? `<div class="pmsg">${checks[k]}</div>` : ""}</div>` : "";
  // the live pool's days keep their old ids (#day-N); an older pool's carry its address too
  const id = p === pool ? `day-${d.day}` : `day-${d.day}-${addrKey(p).slice(0, 10)}`;
  return `<section class="card pday" id="${esc(id)}" data-k="${esc(k)}"><div class="pdayh"><h2>${esc(fmtDate(d.cutoff))}</h2>${pill(d, now)}<span class="note">${esc(pt("h.dayN", { n: d.day }))}</span></div>
    ${rows.length ? `<dl class="pkv">${rows.join("")}</dl>` : ""}${links ? `<div class="note ptx">${links}</div>` : ""}${evidence}</section>`;
}

const cardsOf = (p: Pool, d: Days, now: number) => { const settled = d.days.filter((x) => x.state === SETTLED); return d.days.map((x) => dayCard(p, x, settled.find((y) => y.day < x.day), now)).join(""); };
const dayMonth = (ts: number) => new Date(ts * 1000).toLocaleDateString(LOCALE, { day: "numeric", month: "short", timeZone: "America/New_York" });

/** The stock's older pools, newest first (each folded; the summary says how many closes it settled, when, and how many
 *  proposals were rejected). Nothing on a stock that never had another pool. */
function olderHtml(now: number) {
  if (!older.length || !pool) return "";
  const first = (o: Older) => (o.data?.days.length ? Math.min(...o.data.days.map((d) => d.cutoff)) : -1);
  const rows = [...older].sort((a, b) => first(b) - first(a)).map((o) => {
    const k = addrKey(o.pool), settled = o.data?.days.filter((d) => d.state === SETTLED) ?? [];
    const rej = o.data?.days.reduce((n, d) => n + (d.rejected || 0), 0) ?? 0;
    const sum = o.data
      ? (settled.length > 1 ? pt("h.oldSumN", { n: settled.length, from: dayMonth(settled[settled.length - 1].cutoff), to: dayMonth(settled[0].cutoff) }) : settled.length ? pt("h.oldSum1", { date: dayMonth(settled[0].cutoff) }) : pt("h.oldSum0"))
        + (rej ? " · " + pt("h.oldRej", { n: rej }) : "")
      : o.err ? pt("h.bad") : pt("h.loading");
    const body = o.data ? `<p class="note">${esc(pt("h.oldContract"))} ${addrLink(o.pool.address)}</p>${cardsOf(o.pool, o.data, now)}` : `<div class="note">${esc(o.err ? pt("h.bad") : pt("h.loading"))}</div>`;
    return `<details class="pold1" data-old="${esc(k)}"${opened.has(k) ? " open" : ""}><summary><b>${esc(pt("h.oldPool"))} <span class="mono">${esc(short(o.pool.address))}</span></b><span class="note">${esc(sum)}</span></summary><div class="phist">${body}</div></details>`;
  });
  return `<section class="pold" id="older"><h2>${esc(pt("h.oldTitle", { sym: pool.symbol }))}</h2><p class="note">${esc(pt("h.oldNote"))}</p>${rows.join("")}</section>`;
}

function render() {
  const root = document.getElementById("perp")!;
  // the pool shown was retired meanwhile (the site's lists arrived): show its stock's live pool, the old one below
  if (pool?.retired && liveOf(pool) !== pool) { opened.add(addrKey(pool)); pool = liveOf(pool); data = null; err = ""; olderAt = 0; load(); }
  syncOlder();
  const jump = older.length && pool ? `<p class="note pold-jump"><a href="#older">${esc(pt("h.oldJump", { sym: pool.symbol }))}</a></p>` : "";
  const intro = `<section class="phero"><h1>${esc(pt("h.title"))}</h1><p>${esc(pt("h.intro"))}</p></section>` + (pool ? poolTabs(pool) + ext.poolNote(pool) : "") + jump;
  if (!data || !pool || data.pool.toLowerCase() !== addrKey(pool)) {
    root.innerHTML = intro + (err ? `<div class="card pwarn perr" title="${esc(err)}"><p>${esc(pt("h.bad"))}</p><button class="ghost" id="pretry">${esc(pt("err.retry"))}</button></div>` : `<div class="note">${esc(pt("h.loading"))}</div>`);
    bindPoolTabs(switchPool); const rb = document.getElementById("pretry"); if (rb) rb.onclick = () => { err = ""; render(); load(); };
    return;
  }
  const now = Date.now() / 1000, cards = cardsOf(pool, data, now);
  root.innerHTML = intro + `<div class="phist">${cards || `<div class="note">${esc(pt("h.none"))}</div>`}</div>`
    + olderHtml(now) + `<p class="note">${esc(pt("h.updated", { time: fmtTime(data.at) }))}</p>`;
  root.querySelectorAll<HTMLButtonElement>("button[data-check]").forEach((b) => (b.onclick = () => check(b.dataset.check!)));
  root.querySelectorAll<HTMLDetailsElement>("details[data-old]").forEach((el) => el.addEventListener("toggle", () => { const k = el.dataset.old!; if (el.open) opened.add(k); else opened.delete(k); }));
  bindPoolTabs(switchPool);
  if (scrollTo) {
    const want = scrollTo, el = root.querySelector<HTMLElement>(`[data-k="${CSS.escape(`${want.k}:${want.day}`)}"]`);
    const loaded = want.k === addrKey(pool) || !!older.find((o) => addrKey(o.pool) === want.k)?.data;
    if (el) { scrollTo = null; el.scrollIntoView({ block: "start" }); } else if (loaded) scrollTo = null;   // no such day: give up
  }
}

function switchPool(p: Pool) {
  if (p === pool) return;
  pool = p; data = null; err = ""; older = []; olderAt = 0; scrollTo = null; opened.clear();
  for (const k of Object.keys(checks)) delete checks[k];
  render(); load();
}

/** The pool and the day a Check button names: the live pool shown or one of its stock's older pools. */
function dayOf(k: string): { p: Pool; d: Day } | null {
  const i = k.lastIndexOf(":"), a = k.slice(0, i), day = Number(k.slice(i + 1));
  const src = pool && addrKey(pool) === a ? { p: pool, days: data?.days } : (() => { const o = older.find((x) => addrKey(x.pool) === a); return o ? { p: o.pool, days: o.data?.days } : null; })();
  const d = src?.days?.find((x) => x.day === day);
  return src && d ? { p: src.p, d } : null;
}

/** Hash the evidence file exactly as served and compare it with the hash the pool stored on-chain. */
async function check(k: string) {
  const hit = dayOf(k), shown = pool; if (!hit) return;
  checks[k] = esc(pt("h.checking")); render();
  try {
    const r = await fetch(evidenceUrl(hit.p, hit.d.day));
    if (!r.ok) throw new Error(`${pt("h.file")}: HTTP ${r.status}`);   // a missing file is not a mismatch
    const buf = await r.arrayBuffer();
    if (shown !== pool) return;
    const h = "0x" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
    checks[k] = h.toLowerCase() === hit.d.evidenceHash.toLowerCase()
      ? `<span class="gain">✓ ${esc(pt("h.match"))}</span> <code class="mono">${esc(h.slice(0, 10) + "…" + h.slice(-8))}</code>`
      : `<span class="drop">✗ ${esc(pt("h.mismatch"))}</span> <code class="mono">${esc(h)}</code>`;
  } catch (e: any) { checks[k] = `<span class="drop">${esc(pt("err", { err: String(e?.message ?? e) }))}</span>`; }
  render();
}

/** The live pool's days every time; the older pools' every 5 minutes (they change only while their holders leave). */
async function load() {
  const p = pool; if (!p) return render();
  syncOlder();
  const due = Date.now() - olderAt > 5 * 60_000; if (due) olderAt = Date.now();
  for (const o of older) if (!o.busy && (due || (!o.data && !o.err))) {
    o.busy = true;
    daysOf(o.pool).then((d) => { o.data = d; o.err = ""; }, (e) => { o.err = String(e?.message ?? e); }).then(() => { o.busy = false; if (p === pool) render(); });
  }
  try {
    const d = await daysOf(p);
    if (p !== pool) return; data = d; err = "";
  } catch (e: any) { if (p === pool) err = String(e?.message ?? e); }
  render();
}

mountShell("history");
document.title = `SharePot Perp · ${pt("h.title")}`;
render();
load();
ext.onExtra(() => render());
setInterval(() => { if (document.visibilityState === "visible") load(); }, 60_000);
