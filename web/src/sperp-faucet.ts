// SharePot Perp on Solana — the test-network faucet (/faucet): one claim a day per wallet gives a little devnet SOL for
// fees and test stock tokens of every pool, in one transaction sent by the site (/api/faucet). Test networks only.
import { POOLS, TESTNET, ataOf, errText, esc, noSend, pt, tok, tokenList } from "./sperp-core";
import { askFaucet, health, mountShell, onHealth, onSession, refreshWallet } from "./sperp-shell";
import type { Session } from "./sperp-wallet";
import { connection } from "./sperp-chain";
import { PublicKey } from "@solana/web3.js";

let session: Session | null = null;
let bals: (bigint | null)[] = POOLS.map(() => null), sol: bigint | null = null, busy = false, msg = "", done = false;
const TODAY_LIMIT = /already received test tokens today/i;

async function refresh() {
  const s = session;
  if (!s) { bals = POOLS.map(() => null); sol = null; render(); return; }
  try {
    const [l, ...bs] = await Promise.all([connection.getBalance(new PublicKey(s.address), "confirmed"),
      ...POOLS.map(async (p) => { try { return BigInt((await connection.getTokenAccountBalance(await ataOf(p, s.address), "confirmed")).value.amount); } catch { return 0n; } })]);
    if (session === s) { sol = BigInt(l); bals = bs; }
  } catch {}
  render(); refreshWallet();
}

function render() {
  const root = document.getElementById("perp")!;
  if (!TESTNET) { root.innerHTML = `<section class="phero"><h1>${esc(pt("fc.h1"))}</h1></section><div class="note">${esc(pt("fc.mainnet"))}</div>`; return; }
  const head = `<section class="phero"><h1>${esc(pt("fc.h1"))}</h1><p>${esc(pt("faucet.p", { tok: tokenList() }))}</p></section>`;
  const steps = `<div class="fcard"><ol class="fsteps"><li>${pt("fc.s1", { test: esc(pt("wallet.test")) })}</li><li>${esc(pt("fc.s2", { tok: tokenList() }))}</li><li>${pt("fc.s4")}</li></ol></div>`;
  const have = (v: string | null) => (v == null ? "" : `<span class="note">${esc(pt("fc.bal", { v }))}</span>`);
  const action = !session
    ? `<div class="fcard"><div class="note">${esc(pt("fc.connect"))}</div><button class="primary" id="fconnect">${esc(pt("wallet.connect"))}</button></div>`
    : `<div class="fcard">
      <div><div class="tlabel"><span>${esc(pt("fc.eth"))}</span>${have(sol == null ? null : `${(Number(sol) / 1e9).toFixed(4)} SOL`)}</div></div>
      ${POOLS.map((p, i) => `<div><div class="tlabel"><span>${esc(pt("fc.tok", { tok: p.tokenSymbol }))}</span>${have(bals[i] == null ? null : `${tok(bals[i]!)} ${p.tokenSymbol}`)}</div></div>`).join("")}
      <div class="prow" style="margin-top:8px">${health.faucet ? `<button class="primary" id="pclaim" ${!session || busy || noSend() || done ? "disabled" : ""}>${esc(pt("faucet.claim", { tok: tokenList() }))}</button>` : `<span class="note">${esc(pt("fc.mainnet"))}</span>`}</div>
      ${msg ? `<div class="note pmsg" style="margin-top:0">${msg}</div>` : ""}
      ${bals.some((b) => b != null && b > 0n) ? `<a class="btn primary" href="/" style="text-align:center">${esc(pt("fc.toPool"))}</a>` : ""}
    </div>`;
  root.innerHTML = head + `<div class="fwrap">${steps}${action}</div>`;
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
}

mountShell("faucet");
document.title = `SharePot Perp · ${pt("fc.h1")}`;
onSession((s) => { session = s; msg = ""; done = false; bals = POOLS.map(() => null); sol = null; refresh(); });
onHealth(() => render());
render();
setInterval(() => { if (!busy && document.visibilityState === "visible") refresh(); }, 30_000);

