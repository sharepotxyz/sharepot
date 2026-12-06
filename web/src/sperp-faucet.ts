// SharePot Perp on Solana — the test-network faucet (/faucet): one claim a day per wallet gives a little devnet SOL for
// fees and test stock tokens of every pool, in one transaction sent by the site (/api/faucet); a second button gives
// test USDC for the vaults (/api/faucet {token: "usdc"}), shown once the site names the vaults' USDC mint. Test networks only.
import { POOLS, TESTNET, ataOf, errText, esc, noSend, pt, tok, tokenList } from "./sperp-core";
import { askFaucet, health, mountShell, onHealth, onSession, refreshWallet } from "./sperp-shell";
import type { Session } from "./sperp-wallet";
import { connection } from "./sperp-chain";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

let session: Session | null = null;
let bals: (bigint | null)[] = POOLS.map(() => null), sol: bigint | null = null, busy = false, msg = "", done = false;
/** The test USDC row: its balance, its own message and whether today's claim is used. */
let usdc: bigint | null = null, uBusy = false, uMsg = "", uDone = false;
/** A wallet was just connected and its balances are being read. */
let reading = false;
const TODAY_LIMIT = /already received test (tokens|USDC) today/i;

async function refresh() {
  const s = session;
  if (!s) { bals = POOLS.map(() => null); sol = null; usdc = null; render(); return; }
  try {
    const usdcOf = async () => { const m = health.usdcMint; if (!m) return null; const i = await connection.getAccountInfo(new PublicKey(m)); if (!i) return null;
      try { return BigInt((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(new PublicKey(m), new PublicKey(s.address), false, i.owner), "confirmed")).value.amount); } catch { return 0n; } };
    const [l, u, ...bs] = await Promise.all([connection.getBalance(new PublicKey(s.address), "confirmed"), usdcOf().catch(() => null),
      ...POOLS.map(async (p) => { try { return BigInt((await connection.getTokenAccountBalance(await ataOf(p, s.address), "confirmed")).value.amount); } catch { return 0n; } })]);
    if (session === s) { sol = BigInt(l); bals = bs; usdc = u; }
  } catch {}
  if (session === s) reading = false;
  render(); refreshWallet();
}

function render() {
  const root = document.getElementById("perp")!;
  if (!TESTNET) { root.innerHTML = `<section class="phero"><h1>${esc(pt("fc.h1"))}</h1></section><div class="note">${esc(pt("fc.mainnet"))}</div>`; return; }
  const head = `<section class="phero"><h1>${esc(pt("fc.h1"))}</h1><p>${esc(pt("faucet.p", { tok: tokenList() }))}</p></section>`;
  const steps = `<div class="fcard"><ol class="fsteps"><li>${pt("fc.s1", { test: esc(pt("wallet.test")) })}</li><li>${esc(pt("fc.s2", { tok: tokenList() }))}</li><li>${pt("fc.s4")}</li>${health.usdcMint ? `<li>${pt("fc.s5")}</li>` : ""}</ol></div>`;
  const have = (v: string | null) => (v == null ? (reading ? `<span class="note">${esc(pt("fc.reading"))}</span>` : "") : `<span class="note">${esc(pt("fc.bal", { v }))}</span>`);
  const action = !session
    ? `<div class="fcard"><div class="note">${esc(pt("fc.connect"))}</div><button class="primary" id="fconnect">${esc(pt("wallet.connect"))}</button></div>`
    : `<div class="fcard">
      <div><div class="tlabel"><span>${esc(pt("fc.eth"))}</span>${have(sol == null ? null : `${(Number(sol) / 1e9).toFixed(4)} SOL`)}</div></div>
      ${POOLS.map((p, i) => `<div><div class="tlabel"><span>${esc(pt("fc.tok", { tok: p.tokenSymbol }))}</span>${have(bals[i] == null ? null : `${tok(bals[i]!)} ${p.tokenSymbol}`)}</div></div>`).join("")}
      <div class="prow fprowtop">${health.faucet ? `<button class="primary" id="pclaim" ${!session || busy || noSend() || done ? "disabled" : ""}>${esc(pt("faucet.claim", { tok: tokenList() }))}</button>` : `<span class="note">${esc(pt("fc.mainnet"))}</span>`}</div>
      ${msg ? `<div class="note pmsg fmsg">${msg}</div>` : ""}
      ${bals.some((b) => b != null && b > 0n) ? `<a class="btn primary" href="/">${esc(pt("fc.toPool"))}</a>` : ""}
    </div>${health.usdcMint ? `<div class="fcard">
      <div><div class="tlabel"><span>${esc(pt("fc.usdc"))}</span>${have(usdc == null ? null : `${(Number(usdc) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`)}</div><div class="note">${esc(pt("fc.usdcWhy"))}</div></div>
      <div class="prow">${health.faucet ? `<button class="primary" id="pusdc" ${!session || uBusy || noSend() || uDone ? "disabled" : ""}>${esc(pt("fc.usdcBtn"))}</button>` : `<span class="note">${esc(pt("fc.mainnet"))}</span>`}</div>
      ${uMsg ? `<div class="note pmsg fmsg">${uMsg}</div>` : ""}
      ${usdc != null && usdc > 0n ? `<a class="btn" href="/vault">${esc(pt("fc.toVault"))}</a>` : ""}
    </div>` : ""}`;
  root.innerHTML = head + `<div class="fwrap">${steps}<div class="fcol">${action}</div></div>`;
  const c = document.getElementById("fconnect");
  if (c) c.onclick = (e) => { e.stopPropagation(); window.scrollTo({ top: 0 }); document.getElementById("pwbtn")?.click(); };
  const b = document.getElementById("pclaim");
  if (b) b.onclick = async () => {
    if (busy || !session) return;
    busy = true; msg = esc(pt("ord.sending")); render();
    try { msg = await askFaucet(session.address); done = true; }
    catch (e: any) { if (TODAY_LIMIT.test(errText(e))) { done = true; msg = esc(pt("faucet.today")); } else msg = `<span class="warn">${esc(pt("err", { err: errText(e) }))}</span>`; }
    finally { busy = false; setTimeout(refresh, 1500); render(); }
  };
  const u = document.getElementById("pusdc");
  if (u) u.onclick = async () => {
    if (uBusy || !session) return;
    uBusy = true; uMsg = esc(pt("ord.sending")); render();
    try { uMsg = await askFaucet(session.address, "usdc"); uDone = true; }
    catch (e: any) { if (TODAY_LIMIT.test(errText(e))) { uDone = true; uMsg = esc(pt("faucet.today")); } else uMsg = `<span class="warn">${esc(pt("err", { err: errText(e) }))}</span>`; }
    finally { uBusy = false; setTimeout(refresh, 1500); render(); }
  };
}

mountShell("faucet");
document.title = `SharePot Perp · ${pt("fc.h1")}`;
// the page shows the wallet at once (its balances say "reading…" until they arrive: on a public RPC that can take
// seconds, black-box 12-03 #03), not the "connect a wallet" card until then
onSession((s) => { session = s; reading = !!s; msg = ""; done = false; uMsg = ""; uDone = false; bals = POOLS.map(() => null); sol = null; usdc = null; render(); refresh(); });
onHealth(() => { render(); if (health.usdcMint) refresh(); });
render();
setInterval(() => { if (!busy && document.visibilityState === "visible") refresh(); }, 30_000);

