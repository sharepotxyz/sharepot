// /api/evidence/… on both perp sites (server/evm/perp-site.mjs, server/solana-perp/site.mjs): which pool's evidence
// file a request names. Three forms:
//   /api/evidence/<pool address>/<day>   any pool the site indexes, a retired one too (the history page asks this way:
//                                        a stock's older pools have their own days 1, 2, … and their own files)
//   /api/evidence/<SYMBOL>/<day>         the live pool of that stock (the address it had when it was the only form)
//   /api/evidence/<day>                  the first live pool (from when there was one pool)
// `bySymbol` maps a symbol to the live pool's site, `byAddress` a lowercased address to any pool's site, `first` is the
// first live pool's; `isAddress` tells this chain's addresses (0x… hex on Base, base58 on Solana) from symbols.
// Returns null when the path is not this route, else { site, day } with site null when the name is not one of ours.
const ROUTE = /^\/api\/evidence\/(?:([^/]{1,64})\/)?(\d{1,6})$/;
const SYMBOL = /^[A-Za-z]{1,6}$/;
export function evidenceTarget(pathname, { bySymbol, byAddress, first, isAddress }) {
  const m = ROUTE.exec(pathname);
  if (!m) return null;
  const name = m[1], day = Number(m[2]);
  if (name == null) return { site: first ?? null, day };
  if (isAddress(name)) return { site: byAddress.get(name.toLowerCase()) ?? null, day };
  if (SYMBOL.test(name)) return { site: bySymbol.get(name.toUpperCase()) ?? null, day };
  return { site: null, day };
}
