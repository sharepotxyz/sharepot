// SharePot Perp on Solana — how it works (/docs): perp-docs.ts with the Solana text (sperp-i18n/docs.<lang>.json over
// the Base page's perp-i18n/docs.<lang>.json) and the program and pool accounts in place of the Base contracts.
import { ALL_POOLS, DEMO_POOLS, POOLS, PL, addrLink, demoDay, esc, poolLabel, pt, symbolList, tokenList } from "./sperp-core";
import { PROGRAM_ID, explorerAddr } from "./sperp-chain";
const RETIRED = ALL_POOLS.filter((p) => p.retired);
import { health, mountShell, onHealth } from "./sperp-shell";
import en from "./perp-i18n/docs.en.json";
import zhTW from "./perp-i18n/docs.zh-TW.json";
import solEn from "./sperp-i18n/docs.en.json";
import solZhTW from "./sperp-i18n/docs.zh-TW.json";

const dict: Record<string, string> = { ...en, ...solEn, ...(({ "zh-TW": { ...zhTW, ...solZhTW } } as Record<string, Record<string, string>>)[PL] ?? {}) };
// {sym}/{tok}: the stock of the worked examples (the first pool); {list}/{toks}: every pool's stock / token
const vars = { sym: esc(POOLS[0]?.symbol ?? ""), tok: esc(POOLS[0]?.tokenSymbol ?? ""), list: esc(symbolList()), toks: esc(tokenList()) };
const dt = (k: string) => (dict[k] ?? k).replace(/\{(\w+)\}/g, (m, v) => (v in vars ? (vars as any)[v] : m));
// "vaults": the vaults' safety rules, the keeper's plan and what the keys cannot do (the vault page links here, #vaults)
const SECTIONS = ["why", "tiers", "day", "money", "check", "trust", "vaults", "try", "contracts", "faq"];

function render() {
  // d.contracts.token names {tok}: filled per pool here, not with the examples' stock
  const tokLabel = (t: string) => esc((dict["d.contracts.token"] ?? "{tok}").replace(/\{tok\}/g, t));
  const prog = PROGRAM_ID.toBase58();
  const contracts = `<dl class="pkv"><dt>${esc(dt("d.contracts.program"))}</dt><dd>${addrLink(prog, prog)}</dd></dl><p><a href="${esc(explorerAddr(prog))}" target="_blank" rel="noopener">${esc(dt("d.contracts.verified"))}</a></p>`
    + POOLS.map((p) => `<h3>${esc(p.symbol)}</h3><dl class="pkv"><dt>${esc(dt("d.contracts.pool"))}</dt><dd>${addrLink(p.address, p.address)}</dd><dt>${tokLabel(p.tokenSymbol)}</dt><dd>${addrLink(p.token, p.token)}</dd></dl>`).join("")
    // the demo replay pools: the same program and token, their own pool account
    + DEMO_POOLS.map((p) => `<h3>${esc(poolLabel(p))}</h3><p class="note">${esc(pt("demo.chip", { len: p.demo ? demoDay(p.demo) : "" }))}</p><dl class="pkv"><dt>${esc(dt("d.contracts.pool"))}</dt><dd>${addrLink(p.address, p.address)}</dd><dt>${tokLabel(p.tokenSymbol)}</dt><dd>${addrLink(p.token, p.token)}</dd></dl>`).join("")
    + (RETIRED.length ? `<p class="note">${esc(dt("d.contracts.old"))}</p><ul class="pours">${RETIRED.map((p) => `<li>${esc(p.symbol)} · ${addrLink(p.address, p.address)}</li>`).join("")}</ul>` : "") + `${dt("d.contracts.api")}
    ${health.demoWallets.length || health.testWallets.length || health.treasury ? `<h3>${esc(dt("d.ours.h"))}</h3><p>${dt("d.ours.b")}</p><ul class="pours">${health.treasury ? `<li>${addrLink(health.treasury, health.treasury)} · ${esc(dt("d.ours.treasury"))}</li>` : ""}${health.demoWallets.map((a) => `<li>${addrLink(a, a)} · ${esc(dt("d.ours.bot"))}</li>`).join("")}${health.testWallets.map((a) => `<li>${addrLink(a, a)} · ${esc(dt("d.ours.test"))}</li>`).join("")}</ul>` : ""}`;
  const body = (s: string) => (s === "contracts" ? contracts : dt(`d.${s}.b`));
  document.getElementById("perp")!.innerHTML = `<section class="phero"><h1>${esc(dt("d.title"))}</h1><p>${esc(dt("d.intro"))}</p></section>
    <nav class="card ptoc" aria-label="${esc(dt("d.toc"))}"><b>${esc(dt("d.toc"))}</b><ol>${SECTIONS.map((s) => `<li><a href="#${s}">${esc(dt(`d.${s}.h`))}</a></li>`).join("")}</ol></nav>
    ${SECTIONS.map((s) => `<section class="card pdoc" id="${s}"><h2>${esc(dt(`d.${s}.h`))}</h2>${body(s)}</section>`).join("")}`;
}

mountShell("docs");
document.title = `SharePot Perp · ${dt("d.title")}`;
render();
onHealth(() => render());
if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
