// What the perp pools' independent verifier (server/evm/perp.mjs and server/solana-perp/perp.mjs, `verify`, on the
// Tokyo host) does with its own recomputation of a proposed day, on every run until the day settles. Shared so the
// two chains decide the same way.
//   "verified"      it recomputed the proposed value exactly
//   "reject"        the proposal is wrong: another value, or the sources now contradict it (`conflict`: Nasdaq's
//                   official close published on another cent, or two sources listing a dividend the value lacks or
//                   another amount) — even when the proposal matched on an earlier run: Nasdaq publishes hours after
//                   a 30-min proposal, inside the dispute window, and a value it contradicts must not settle; or it
//                   never matched and the window's last REJECT_UNVERIFIED_SECS have come (fail closed)
//   "wrong"         as "reject", without a guardian key on this host: alert a human with the deadline
//   "quiet"         cannot recompute right now (a source is late or down), nothing alarming, and this proposal already
//                   matched: log only
//   "unverifiable"  cannot recompute and it matters: alert (once per proposal, throttled)
/** `r` = valueFor's result; `proposed` = the on-chain value (bigint); `matched` = this host matched this very proposal
 *  before; `windowEnd` = proposedAt + dispute window; `canReject` = the guardian key is here. */
export function verifyAction({ r, proposed, matched, now, windowEnd, canReject, rejectUnverifiedSecs }) {
  const reject = (why) => ({ act: canReject ? "reject" : "wrong", why });
  if (r.ok) return r.value === proposed ? { act: "verified" } : reject(`MISMATCH: proposed ${proposed}, recomputed ${r.value}`);
  if (r.conflict) return reject(`the sources now contradict it${matched ? " (it matched on an earlier run)" : ""}: ${r.reason}`);
  if (!r.alert && matched) return { act: "quiet" };
  if (canReject && !matched && now >= windowEnd - rejectUnverifiedSecs) return { act: "reject", why: `could not be recomputed before the dispute window's last hour (${r.reason})` };
  return { act: "unverifiable" };
}
