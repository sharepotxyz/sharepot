// SharePot Perp on Solana: the frame every page shares (vite.sperp.config.ts resolves "./perp-shell" here) — a copy of
// perp-shell.ts with the Solana parts: wallets over Wallet Standard (Phantom, Solflare …) plus the browser test wallet,
// SOL for fees, the site's faucet (/api/faucet: SOL and test tokens in one claim), Solana explorer links, and the
// chain switch with this site marked. Keep the rest in step with perp-shell.ts.
import { connectWallet, devWallet, listWallets, type Session } from "./sperp-wallet";
import { setLang } from "./i18n";
import { PLANGS, POOLS, PL, TESTNET, addrLink, ataOf, errText, esc, geo, noSend, pt, tok, txLink } from "./sperp-core";
import { connection, isB58 } from "./sperp-chain";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ICON_BASE, ICON_GLOBE, ICON_ROBINHOOD, iconSolana } from "./perp-icons";

const LOGO = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="16" fill="#5b4bdb"/><g fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round"><path d="M24 23c-4-4 4-7 0-11"/><path d="M40 23c-4-4 4-7 0-11"/></g><rect x="6" y="30" width="52" height="8" rx="4" fill="#fff"/><path d="M12 30h40v8a16 16 0 0 1-16 16h-8a16 16 0 0 1-16-16z" fill="#fff"/><path d="M17 36h13v13.5a11 11 0 0 1-13-11z" fill="#ffd166"/><path d="M47 36H34v13.5a11 11 0 0 0 13-11z" fill="#f2545b"/></svg>`;
export type PageName = "pool" | "vault" | "history" | "me" | "faucet" | "docs";
// the faucet only on a test network: a mainnet build has no link to it
const PAGES: [PageName, string, string][] = ([["pool", "/", "nav.pool"], ["vault", "/vault", "nav.vault"], ["history", "/history", "nav.history"], ["me", "/me", "nav.me"], ["faucet", "/faucet", "nav.faucet"], ["docs", "/docs", "nav.docs"]] as [PageName, string, string][]).filter(([k]) => k !== "faucet" || TESTNET);
// The same product family on the other chains (the four-range daily pools): one-way links, see the docs.
// Every chain the product family runs on, as marks: this one (no link) and the others (the four-range daily pools,
// one-way links, see the docs). A new chain is one more entry here.
type Chain = { key: string; name: string; href: string | null; icon: () => string };
const CHAINS: Chain[] = [
  { key: "sol", name: "Solana", href: null, icon: iconSolana },
  { key: "base", name: "Base", href: "https://base.sharepot.xyz", icon: () => ICON_BASE },
  { key: "rh", name: "Robinhood", href: "https://robinhood.sharepot.xyz", icon: () => ICON_ROBINHOOD },
];
const HERE = CHAINS.find((c) => !c.href)!;

// ---------------------------------------------------------------- site API flags
/** /api/health: whether this site has a faucet, and which wallets are ours (demo bots, the treasury); the vaults' test
 *  USDC mint and the pool's user lead (seconds before each bell when ordinary requests stop), null until known. */
export const health: { faucet: boolean; demoWallets: string[]; treasury: string | null; usdcMint: string | null; userLeadSecs: number | null; vaults: { kind: number; vault: string; authority: string }[] } =
  { faucet: false, demoWallets: [], treasury: null, usdcMint: null, userLeadSecs: null, vaults: [] };
/** "bot" / "treasury" when `addr` is one of ours, else null (base58 keys compare exactly). */
/** "stable" / "stock" when `addr` is one of the vaults (its account or its Authority, the perp position's owner), else
 *  null: the same export as perp-shell's (the shared /me page asks it; the vaults are fee-free, 2026-12-04). */
export const vaultKind = (addr: string) => { const v = health.vaults.find((x) => x.vault === addr || x.authority === addr); return v ? (v.kind === 0 ? "stable" : "stock") : null; };
export const oursKind = (addr: string) => (health.demoWallets.includes(addr) ? "bot" : health.treasury && health.treasury === addr ? "treasury" : null);
const healthListeners: (() => void)[] = [];
export const onHealth = (fn: () => void) => { healthListeners.push(fn); };
// A few tries: until it answers, nothing can be sent (geo.known stays false).
async function loadHealth(tries = 4): Promise<any> {
  for (let i = 0; ; i++) {
    try { const r = await fetch("/api/health", { cache: "no-store" }); if (r.ok) return await r.json(); } catch {}
    if (i + 1 >= tries) return null;
    await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
  }
}
loadHealth().then((h) => {
  if (!h) return;
  geo.known = true; geo.blocked = h.blocked === true;
  health.faucet = !!h?.faucet;
  health.demoWallets = Array.isArray(h?.demoWallets) ? h.demoWallets.filter(isB58) : [];
  health.treasury = isB58(h?.treasury) ? h.treasury : null;
  health.usdcMint = isB58(h?.usdcMint) ? h.usdcMint : null;
  health.userLeadSecs = Number.isSafeInteger(h?.userLeadSecs) && h.userLeadSecs >= 0 ? h.userLeadSecs : null;
  health.vaults = (Array.isArray(h?.vaults) ? h.vaults : []).filter((v: any) => v && (v.kind === 0 || v.kind === 1) && isB58(v.vault) && isB58(v.authority)).map((v: any) => ({ kind: v.kind, vault: v.vault, authority: v.authority }));
  healthListeners.forEach((f) => f());
  if (health.usdcMint) refreshWallet();
}).catch(() => {});
/** Asks the site's faucet for SOL for fees and test tokens for `addr` (one transaction); the result line (HTML). */
export async function askFaucet(addr: string, token?: "usdc"): Promise<string> {
  const r = await fetch("/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(token ? { address: addr, token } : { address: addr }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  setTimeout(refreshWallet, 500);
  return esc(pt("faucet.sent", { what: (Array.isArray(j.sent) ? j.sent : []).join(" + ") })) + txLink(j.tx);
}

// ---------------------------------------------------------------- wallet session
let session: Session | null = null;
/** SOL for fees (lamports) and each pool's stock token (POOLS order), null = not read yet. */
let eth: bigint | null = null, stockBals: (bigint | null)[] = POOLS.map(() => null), usdcBal: bigint | null = null;
/** The top bar's dropdowns: at most one is open; opening one closes the others. */
type MenuName = "wallet" | "nav" | "lang" | "chain";
let open: MenuName | null = null;
const isOpen = (m: MenuName) => open === m;
function toggleMenu(m: MenuName) { open = open === m ? null : m; renderMenus(); }
function renderMenus() { renderWallet(); renderNavMenu(); renderLangMenu(); renderChainMenu(); }
const WALLET_KEY = "sharepot.perp.wallet", TEST_WALLET = "Test wallet (browser)";
const listeners: ((s: Session | null) => void)[] = [];
export const getSession = () => session;
/** Called on every connect / disconnect — and at once if a wallet is already connected (mountShell reconnects the last
 *  wallet before the page has registered its listener). */
export const onSession = (fn: (s: Session | null) => void) => { listeners.push(fn); if (session) fn(session); };
/** The connected wallet's SOL for fees, in lamports (null = not read yet). */
export const walletEth = () => eth;
function setSession(s: Session | null) {
  session = s; if (open === "wallet") open = null; eth = null; stockBals = POOLS.map(() => null); usdcBal = null;
  try { s ? localStorage.setItem(WALLET_KEY, s.label) : localStorage.removeItem(WALLET_KEY); } catch {}
  renderWallet(); refreshWallet();
  listeners.forEach((f) => { try { f(s); } catch (e) { console.error(e); } });
}
export async function refreshWallet() {
  if (!session) { renderWallet(); return; }
  const s = session, a = s.address;
  const tokBal = async (ata: PublicKey) => { try { const r = await connection.getTokenAccountBalance(ata, "confirmed"); return BigInt(r.value.amount); } catch (err: any) { return /could not find account|Invalid param/i.test(String(err?.message ?? err)) ? 0n : null; } };
  const usdcAta = async () => { const m = health.usdcMint; if (!m) return null; const i = await connection.getAccountInfo(new PublicKey(m)); return i ? getAssociatedTokenAddressSync(new PublicKey(m), new PublicKey(a), false, i.owner) : null; };
  const [e, u, ...bs] = await Promise.all([connection.getBalance(new PublicKey(a), "confirmed").then(BigInt).catch(() => null),
    usdcAta().then((x) => (x ? tokBal(x) : null)).catch(() => null),
    ...POOLS.map(async (p) => tokBal(await ataOf(p, a)))]);
  if (session !== s) return;   // switched wallets meanwhile
  if (e != null) eth = e;
  if (u != null) usdcBal = u;
  bs.forEach((b, i) => { if (b != null) stockBals[i] = b; });
  renderWallet();
}
function renderWallet() {
  const el = document.getElementById("pwallet"); if (!el) return;
  if (!session) {
    const ws = listWallets();
    el.innerHTML = `<button class="primary wbtn" id="pwbtn" aria-expanded="${isOpen("wallet")}">${esc(pt("wallet.connect"))}</button>${isOpen("wallet") ? `<div class="menu" id="pwmenu"><div class="mh">${esc(pt("wallet.pick"))}</div>${ws.map((w, i) => `<button data-i="${i}">${esc(w.name)}</button>`).join("")}${TESTNET ? `<button id="pwdev">${esc(pt("wallet.test"))}</button>` : ""}${ws.length ? "" : `<div class="note" style="padding:6px">${esc(pt("wallet.none"))}</div>`}</div>` : ""}`;
    el.querySelectorAll<HTMLButtonElement>("button[data-i]").forEach((b) => (b.onclick = async () => { try { setSession(await connectWallet(ws[Number(b.dataset.i)])); } catch (e) { alert(errText(e)); } }));
    const d = el.querySelector<HTMLButtonElement>("#pwdev"); if (d) d.onclick = () => setSession(devWallet());
  } else {
    // the button is the address only; what the wallet holds is in its menu
    const a = session.address, bal = (v: bigint | null, f: (x: bigint) => string) => (v == null ? "…" : f(v));
    el.innerHTML = `<button class="wbtn" id="pwbtn" aria-expanded="${isOpen("wallet")}"><span class="dot"></span><span class="mono">${esc(a.slice(0, 6) + "…" + a.slice(-4))}</span></button>${isOpen("wallet") ? `<div class="menu" id="pwmenu">
      <div class="mh">${esc(session.label === TEST_WALLET ? pt("wallet.test") : session.label)}</div>
      ${POOLS.map((p, i) => `<div class="pwbal"><span>${esc(p.tokenSymbol)}${TESTNET ? ` <small>${esc(pt("wallet.testTok"))}</small>` : ""}</span><b>${esc(bal(stockBals[i], (x) => tok(x)))}</b></div>`).join("")}
      ${health.usdcMint ? `<div class="pwbal"><span>USDC${TESTNET ? ` <small>${esc(pt("wallet.testTok"))}</small>` : ""}</span><b>${esc(bal(usdcBal, (x) => (Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })))}</b></div>` : ""}
      <div class="pwbal"><span>SOL <small>${esc(pt("wallet.forFees"))}</small></span><b>${esc(bal(eth, (x) => (Number(x) / 1e9).toFixed(4)))}</b></div>
      ${TESTNET ? `<a class="mi" href="/faucet">${esc(pt("wallet.faucet"))}</a>` : ""}<hr>
      <button id="pwcopy">${esc(pt("wallet.copy"))}</button>${session.exportKey ? `<button id="pwexport">${esc(pt("wallet.export"))}</button>` : ""}<a class="mi" href="/me">${esc(pt("nav.me"))}</a><button id="pwdis">${esc(pt("wallet.disconnect"))}</button></div>` : ""}`;
    const cp = el.querySelector<HTMLButtonElement>("#pwcopy"); if (cp) cp.onclick = async (e) => { e.stopPropagation(); try { await navigator.clipboard.writeText(a); cp.textContent = pt("wallet.copied"); } catch { cp.textContent = a; } };
    const dis = el.querySelector<HTMLButtonElement>("#pwdis"); if (dis) dis.onclick = async () => { await session?.disconnect(); setSession(null); };
    const ex = el.querySelector<HTMLButtonElement>("#pwexport"); if (ex) ex.onclick = () => { open = null; renderMenus(); openKeyBox(); };
  }
  el.querySelector<HTMLButtonElement>("#pwbtn")!.onclick = (e) => { e.stopPropagation(); toggleMenu("wallet"); if (isOpen("wallet")) refreshWallet(); };
}

// ---------------------------------------------------------------- top bar
const langOptions = () => PLANGS.map(([k, n]) => `<option value="${k}"${k === PL ? " selected" : ""}>${esc(n)}</option>`).join("");
// the chains as their marks only (name on hover and for screen readers), this one ringed; wraps as the list grows
const chainGrid = () => `<div class="pchaingrid" role="group" title="${esc(pt("nav.chainsTitle"))}">${CHAINS.map((c) => c.href
  ? `<a class="pchain ${esc(c.key)}" href="${esc(c.href)}" aria-label="${esc(c.name)}" title="${esc(c.name)}">${c.icon()}</a>`
  : `<span class="pchain on ${esc(c.key)}" aria-label="${esc(c.name)}" title="${esc(c.name)}" aria-current="page">${c.icon()}</span>`).join("")}</div>`;
/** The chain picker behind the current chain's mark (narrow screens have the marks in ☰ instead). */
function renderChainMenu() {
  const box = document.getElementById("pchainbox"); if (!box) return;
  box.querySelector(".menu")?.remove();
  if (isOpen("chain")) { const m = document.createElement("div"); m.className = "menu pchainmenu"; m.innerHTML = chainGrid(); box.appendChild(m); }
  box.querySelector("#pchainbtn")?.setAttribute("aria-expanded", String(isOpen("chain")));
}
/** The language picker behind the globe button (narrow screens have it in ☰ instead). */
function renderLangMenu() {
  const box = document.getElementById("plangbox"); if (!box) return;
  box.querySelector(".menu")?.remove();
  if (isOpen("lang")) {
    const m = document.createElement("div"); m.className = "menu plangmenu";
    m.innerHTML = PLANGS.map(([k, n]) => `<button data-lang="${esc(k)}"${k === PL ? ' class="on" aria-current="true"' : ""}>${esc(n)}</button>`).join("");
    m.querySelectorAll<HTMLButtonElement>("button[data-lang]").forEach((b) => (b.onclick = () => setLang(b.dataset.lang!)));
    box.appendChild(m);
  }
  box.querySelector("#plangbtn")?.setAttribute("aria-expanded", String(isOpen("lang")));
}
let activePage: PageName = "pool";
function renderNavMenu() {
  const box = document.getElementById("pnavbox"); if (!box) return;
  box.querySelector(".menu")?.remove();
  if (isOpen("nav")) {
    const m = document.createElement("div"); m.className = "menu navmenu";
    m.innerHTML = PAGES.map(([k, href, key]) => `<a class="mi${k === activePage ? " cta" : ""}" href="${href}">${esc(pt(key))}</a>`).join("")
      // language and chains: here only on screens where the bar hides them (perp.css .pmextra)
      + `<div class="pmextra"><div class="langrow" style="padding:4px 6px"><select class="langsel" aria-label="${esc(pt("lang.label"))}" style="width:100%;max-width:none">${langOptions()}</select></div><div style="padding:4px 6px">${chainGrid()}</div></div>`;
    const ls = m.querySelector<HTMLSelectElement>("select")!; ls.onclick = (e) => e.stopPropagation(); ls.onchange = () => setLang(ls.value);
    box.appendChild(m);
  }
  box.querySelector("#pnavbtn")?.setAttribute("aria-expanded", String(isOpen("nav")));
}
document.addEventListener("click", (e) => {
  if (!open) return;
  const box = document.getElementById({ wallet: "pwallet", nav: "pnavbox", lang: "plangbox", chain: "pchainbox" }[open]);
  if (!box || !box.contains(e.target as Node)) { open = null; renderMenus(); }
});

export function mountShell(page: PageName) {
  activePage = page;
  const top = document.getElementById("ptop")!;
  top.className = "topbar";
  top.innerHTML = `<div class="container tb">
    <a class="brand" href="/">${LOGO}<span>SharePot <small class="pbrand">Perp</small></span></a>
    <nav class="tb-right">
      ${PAGES.map(([k, href, key]) => `<a class="navlink${k === page ? " on" : ""}" href="${href}"${k === page ? ' aria-current="page"' : ""}>${esc(pt(key))}</a>`).join("")}
      <div class="navmorebox" id="pnavbox"><button class="navmore" id="pnavbtn" aria-label="${esc(pt("nav.menu"))}" aria-expanded="false">☰</button></div>
      <div class="pchainbox" id="pchainbox"><button class="piconbtn pchainbtn" id="pchainbtn" aria-label="${esc(pt("nav.chain"))}: ${esc(HERE.name)}" title="${esc(pt("nav.chain"))}: ${esc(HERE.name)}" aria-expanded="false">${HERE.icon()}<span class="pcaret" aria-hidden="true">▾</span></button></div>
      <div class="plangbox" id="plangbox"><button class="piconbtn" id="plangbtn" aria-label="${esc(pt("lang.label"))}" title="${esc(pt("lang.label"))}: ${esc(PLANGS.find(([k]) => k === PL)?.[1] ?? PL)}" aria-expanded="false">${ICON_GLOBE}</button></div>
      <span class="netbadge" title="${esc(TESTNET ? pt("net.test") : pt("net.main"))}"><span class="nbfull">${esc(TESTNET ? pt("net.test") : pt("net.main"))}</span><span class="nbshort">${esc(TESTNET ? pt("net.testShort") : pt("net.mainShort"))}</span></span>
      <div id="pwallet" class="walletbox"></div>
    </nav></div>`;
  document.getElementById("plangbtn")!.onclick = (e) => { e.stopPropagation(); toggleMenu("lang"); };
  document.getElementById("pchainbtn")!.onclick = (e) => { e.stopPropagation(); toggleMenu("chain"); };
  document.getElementById("pnavbtn")!.onclick = (e) => { e.stopPropagation(); toggleMenu("nav"); };
  // footer: what this is, who controls the token, the contracts (folded away), the links
  const foot = document.getElementById("pfoot");
  if (foot) foot.innerHTML = `<p>${esc(pt("foot"))}</p>
    <p>${pt("foot.issuer")}</p>
    <details class="pdecay pfootd"><summary>${esc(pt("foot.contracts"))}</summary>${POOLS.map((p) => `<p class="pfootc"><b>${esc(p.symbol)}</b> ${esc(pt("foot.pool"))} ${addrLink(p.address)} · ${esc(pt("foot.token", { tok: p.tokenSymbol }))} ${addrLink(p.token)}</p>`).join("")}</details>
    <p class="social"><a href="https://sharepot.xyz">sharepot.xyz</a> · <a href="https://base.sharepot.xyz">${esc(pt("foot.base"))}</a> · <a href="https://x.com/sharepotxyz" target="_blank" rel="noopener">X @sharepotxyz</a> · <a href="https://github.com/sharepotxyz/sharepot/tree/solana-perp" target="_blank" rel="noopener">GitHub</a> · <a href="mailto:hello@sharepot.xyz">hello@sharepot.xyz</a> · <a href="#" id="pfootfb">${esc(pt("fb.button"))}</a></p>`;
  const ffb = document.getElementById("pfootfb"); if (ffb) ffb.onclick = (e) => { e.preventDefault(); openFeedback(); };
  mountFeedback();
  renderWallet();
  // reconnect the last wallet
  try {
    const last = localStorage.getItem(WALLET_KEY);
    if (last === TEST_WALLET) { if (TESTNET) setSession(devWallet()); }   // never a browser key wallet on a mainnet build
    else if (last) setTimeout(async () => { const w = listWallets().find((x) => x.name === last); if (w) try { setSession(await connectWallet(w)); } catch {} }, 300);
  } catch {}
  setInterval(() => { if (document.visibilityState === "visible") refreshWallet(); }, 60_000);
}

// ---------------------------------------------------------------- the test wallet's backup
/** The browser test wallet lives only in this browser's storage: clearing it loses the wallet and what it holds. This
 *  box shows its secret key so it can be kept, behind a warning, only after a second click; the key is put in the page
 *  only then, is never logged or sent, and leaves the page with the box. */
function openKeyBox() {
  const s = session; if (!s?.exportKey || document.getElementById("pkeybox")) return;
  const box = document.createElement("div"); box.id = "pkeybox"; box.className = "fbbox pkeybox"; box.setAttribute("role", "dialog"); box.setAttribute("aria-labelledby", "pkeyh");
  box.innerHTML = `<div class="fbhead"><b id="pkeyh">${esc(pt("wallet.exportTitle"))}</b><button class="ghost" id="pkeyx" aria-label="${esc(pt("fb.close"))}">✕</button></div>
    <p class="note warn pkeywarn">${esc(pt("wallet.exportWarn"))}</p><p class="note">${esc(pt("wallet.exportHow"))}</p>
    <div class="pkeyout" id="pkeyout"></div>
    <div class="fbrow"><button class="ghost" id="pkeyclose">${esc(pt("fb.close"))}</button><button class="primary" id="pkeyshow">${esc(pt("wallet.exportShow"))}</button></div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector<HTMLButtonElement>("#pkeyx")!.onclick = close;
  box.querySelector<HTMLButtonElement>("#pkeyclose")!.onclick = close;
  const show = box.querySelector<HTMLButtonElement>("#pkeyshow")!;
  box.querySelector<HTMLButtonElement>("#pkeyclose")!.focus();   // not "show": a stray Enter must not reveal it
  show.onclick = () => {
    if (session !== s) return close();   // another wallet meanwhile
    const out = box.querySelector<HTMLDivElement>("#pkeyout")!;
    out.innerHTML = `<textarea id="pkeytext" class="mono" rows="3" readonly spellcheck="false" autocomplete="off" aria-label="${esc(pt("wallet.exportTitle"))}"></textarea><button id="pkeycopy">${esc(pt("wallet.exportCopy"))}</button>`;
    const ta = out.querySelector<HTMLTextAreaElement>("#pkeytext")!;
    ta.value = s.exportKey!();
    ta.onfocus = () => ta.select();
    const cp = out.querySelector<HTMLButtonElement>("#pkeycopy")!;
    cp.onclick = async () => { try { await navigator.clipboard.writeText(ta.value); cp.textContent = pt("wallet.copied"); } catch { ta.focus(); ta.select(); } };
    show.remove();
  };
}

// ---------------------------------------------------------------- feedback
function mountFeedback() {
  if (document.getElementById("fbbtn")) return;
  const btn = document.createElement("button"); btn.id = "fbbtn"; btn.className = "fbbtn"; btn.setAttribute("aria-label", pt("fb.button"));
  btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h16v11H8l-4 4z"/></svg><span>${esc(pt("fb.button"))}</span>`;
  document.body.appendChild(btn);
  btn.onclick = () => openFeedback();
}
/** The feedback box: from the floating button (wide screens) or the footer link (every width). */
export function openFeedback() {
    if (document.getElementById("fbbox")) return;
    const box = document.createElement("div"); box.id = "fbbox"; box.className = "fbbox";
    box.innerHTML = `<div class="fbhead"><b>${esc(pt("fb.head"))}</b><button class="ghost" id="fbx" aria-label="${esc(pt("fb.close"))}">✕</button></div>
      <textarea id="fbmsg" rows="5" maxlength="4000" placeholder="${esc(pt("fb.msgPh"))}"></textarea>
      <input id="fbcontact" maxlength="200" placeholder="${esc(pt("fb.contactPh"))}">
      <input id="fbweb" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
      <div class="fbrow"><span class="note" id="fbnote">${pt("fb.orEmail")}</span><button class="primary" id="fbsend">${esc(pt("fb.send"))}</button></div>`;
    document.body.appendChild(box);
    const $ = <T extends HTMLElement>(id: string) => box.querySelector<T>("#" + id)!;
    const msg = $<HTMLTextAreaElement>("fbmsg"), send = $<HTMLButtonElement>("fbsend"), note = $("fbnote");
    msg.focus();
    $("fbx").onclick = () => box.remove();
    send.onclick = async () => {
      if (msg.value.trim().length < 5) { note.textContent = pt("fb.tooShort"); return; }
      send.disabled = true; send.textContent = pt("fb.sending");
      try {
        const r = await fetch("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: msg.value, contact: $<HTMLInputElement>("fbcontact").value, website: $<HTMLInputElement>("fbweb").value, page: location.pathname + location.search, wallet: session ? session.address : null }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ?? "HTTP " + r.status);
        box.innerHTML = `<div class="fbhead"><b>${esc(pt("fb.thanks"))}</b></div><div class="note">${esc(pt("fb.thanksNote"))}</div>`;
        setTimeout(() => box.remove(), 2500);
      } catch (e) { note.textContent = pt("fb.fail", { err: errText(e) }); send.disabled = false; send.textContent = pt("fb.send"); }
    };
}

/** Pages that send transactions: false for visitors the server flagged (and nothing is sent without a wallet). */
export const canSend = () => !!session && !noSend();
