// SharePot Perp on Solana: helpers for the site's activity rows.
/** The amount a cancel took back, from its refund: the program keeps floor(amount x feeBps / 10000) and pays the rest
 *  (the treasury pays no fee). The event carries only the refund, so the page's "fee" (amount - refund) needs this
 *  (black-box 12-01: a 0.001 fee showed as "fee -0.999"). null while the pool's fee rate is not known yet. */
export function cancelGross(refund, feeBps, exempt) {
  if (refund == null) return null;
  const r = BigInt(refund);
  if (exempt || feeBps === 0) return r.toString();
  if (feeBps == null) return null;
  const b = BigInt(feeBps);
  let a = (r * 10000n + (10000n - b) - 1n) / (10000n - b) + 1n;   // the largest amount that can refund r, then down
  for (let k = 0; k < 4; k++, a--) if (a - (a * b) / 10000n === r) return a.toString();
  return null;
}
