// Which members' rows a site's bounded vault-event index keeps — shared by the Solana site (server/solana-perp/site.mjs)
// and the Base site (server/evm/perp-site.mjs), whose indexes are bounded the same way (audit 2026-12-02 清單外 C, fix
// review FR-6; audit 2026-12-03 whitebox-app #4):
//   - each address keeps its newest `perAddress` rows;
//   - when all members' rows are over `total`, the allowance per address shrinks until they fit (water-filling: the
//     longest histories lose their oldest rows first) — but never below `floor` rows per address: with more distinct
//     addresses than `total` the old rule cut everyone to 0 (50,001 addresses with a $1 deposit each wiped every
//     member's history). Below the floor, whole addresses are evicted instead, the NEWEST first (by the time of their
//     first row): a flood of fresh addresses evicts itself, a member who was there before keeps `floor` rows.
// Pure: rows in index order (oldest first), `userOf(row)` = the member's address or null for a row that is not a
// member's. Returns a Set of the indexes of member rows to drop.
export function memberRowsToDrop(rows, userOf, { perAddress = 200, total = 50_000, floor = 20 } = {}) {
  const byUser = new Map();   // address → its row indexes, oldest first
  rows.forEach((r, i) => { const u = userOf(r); if (u == null) return; if (!byUser.has(u)) byUser.set(u, []); byUser.get(u).push(i); });
  const drop = new Set();
  const keepNewest = (idx, n) => { for (let k = 0; k < idx.length - n; k++) drop.add(idx[k]); };
  const counts = [...byUser.values()].map((idx) => Math.min(idx.length, perAddress));
  const sum = counts.reduce((a, n) => a + n, 0);
  let m = perAddress;
  if (sum > total) {
    const sorted = [...counts].sort((x, y) => x - y);
    let room = total;
    for (let i = 0; i < sorted.length; i++) { const left = sorted.length - i; if (sorted[i] * left > room) { m = Math.floor(room / left); break; } room -= sorted[i]; }
  }
  if (m >= floor) { for (const idx of byUser.values()) keepNewest(idx, Math.min(m, perAddress)); return drop; }
  // the floor: addresses by the time they first appeared, oldest first, each with `floor` rows, until `total`
  let used = 0;
  for (const idx of [...byUser.values()].sort((a, b) => a[0] - b[0])) {
    const n = Math.min(idx.length, floor);
    if (used + n <= total) { used += n; keepNewest(idx, n); } else for (const i of idx) drop.add(i);
  }
  return drop;
}
