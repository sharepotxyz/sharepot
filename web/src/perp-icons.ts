// The chain switch in the top bar of both SharePot Perp sites (perp-shell.ts on Base, sperp-shell.ts on Solana): the two
// sites and their marks: Base's own circle mark; Solana's from simple-icons (CC0 path data, https://simpleicons.org). Each mark is a bare <svg> at 1em, coloured by the caller's CSS.
const svg = (viewBox: string, inner: string) => `<svg viewBox="${viewBox}" width="1em" height="1em" aria-hidden="true" focusable="false">${inner}</svg>`;
export const ICON_BASE = svg("0 0 111 111", `<path fill="#0052ff" d="M54.921 110.034C85.359 110.034 110.034 85.402 110.034 55.017C110.034 24.6319 85.359 0 54.921 0C26.0432 0 2.35281 22.1714 0 50.3923H72.8467V59.6416H3.9565e-07C2.35281 87.8625 26.0432 110.034 54.921 110.034Z"/>`);
// a function: each copy needs its own gradient id (a gradient inside a hidden copy does not paint the visible one)
let solN = 0;
export const iconSolana = () => { const id = `solg${++solN}`; return svg("0 0 24 24", `<defs><linearGradient id="${id}" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#9945ff"/><stop offset="1" stop-color="#14f195"/></linearGradient></defs><path fill="url(#${id})" d="m23.8764 18.0313-3.962 4.1393a.9201.9201 0 0 1-.306.2106.9407.9407 0 0 1-.367.0742H.4599a.4689.4689 0 0 1-.2522-.0733.4513.4513 0 0 1-.1696-.1962.4375.4375 0 0 1-.0314-.2545.4438.4438 0 0 1 .117-.2298l3.9649-4.1393a.92.92 0 0 1 .3052-.2102.9407.9407 0 0 1 .3658-.0746H23.54a.4692.4692 0 0 1 .2523.0734.4531.4531 0 0 1 .1697.196.438.438 0 0 1 .0313.2547.4442.4442 0 0 1-.1169.2297zm-3.962-8.3355a.9202.9202 0 0 0-.306-.2106.941.941 0 0 0-.367-.0742H.4599a.4687.4687 0 0 0-.2522.0734.4513.4513 0 0 0-.1696.1961.4376.4376 0 0 0-.0314.2546.444.444 0 0 0 .117.2297l3.9649 4.1394a.9204.9204 0 0 0 .3052.2102c.1154.049.24.0744.3658.0746H23.54a.469.469 0 0 0 .2523-.0734.453.453 0 0 0 .1697-.1961.4382.4382 0 0 0 .0313-.2546.4444.4444 0 0 0-.1169-.2297zM.46 6.7225h18.7815a.9411.9411 0 0 0 .367-.0742.9202.9202 0 0 0 .306-.2106l3.962-4.1394a.4442.4442 0 0 0 .117-.2297.4378.4378 0 0 0-.0314-.2546.453.453 0 0 0-.1697-.196.469.469 0 0 0-.2523-.0734H4.7596a.941.941 0 0 0-.3658.0745.9203.9203 0 0 0-.3052.2102L.1246 5.9687a.4438.4438 0 0 0-.1169.2295.4375.4375 0 0 0 .0312.2544.4512.4512 0 0 0 .1692.196.4689.4689 0 0 0 .2518.0739z"/>`); };
/** A globe, for the language picker. */
export const ICON_GLOBE = `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>`;

/** The SharePot Perp sites the chain switch offers (only these two: 2026-12-06), in its order. */
export type PerpSite = { key: "base" | "sol"; name: string; origin: string; icon: () => string };
export const PERP_SITES: PerpSite[] = [
  { key: "base", name: "Base", origin: "https://base.sharepot.xyz", icon: () => ICON_BASE },
  { key: "sol", name: "Solana", origin: "https://solana.sharepot.xyz", icon: iconSolana },
];
// every page exists on both sites; a path the other site lacks opens its home
const SITE_PAGES = new Set(["/", "/vault", "/history", "/me", "/faucet", "/docs"]);
/** The other site's link from this page: the same page there, in the page's language when it is not English (each site
 *  keeps the choice in a cookie of its own, so it travels in the address). */
export const siteHref = (s: PerpSite, lang: string) => s.origin + (SITE_PAGES.has(location.pathname) ? location.pathname : "/") + (lang && lang !== "en" ? `?lang=${encodeURIComponent(lang)}` : "");
/** The switch's content: this site shown selected, the other a link (each with its mark and name). */
export const siteSwitch = (here: PerpSite["key"], lang: string, title: string, esc: (v: unknown) => string) => `<div class="pchaingrid" role="group" aria-label="${esc(title)}">${PERP_SITES.map((c) => c.key === here
  ? `<span class="pchain on ${c.key}" aria-current="page">${c.icon()}<span>${esc(c.name)}</span></span>`
  : `<a class="pchain ${c.key}" href="${esc(siteHref(c, lang))}">${c.icon()}<span>${esc(c.name)}</span></a>`).join("")}</div>`;
