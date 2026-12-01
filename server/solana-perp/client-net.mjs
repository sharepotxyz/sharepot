// The network a client is counted as for the site's per-client daily limits (faucet, feedback). An IPv4 address is
// itself. An IPv6 address counts as its /64: one subscriber, one VPS or one phone usually holds a whole /64, so by its
// full address a single person could rotate the low 64 bits and claim the per-address quota again and again — sixty
// addresses of one /64 drain the faucet's daily total (audit 2026-12-01, F009).
import net from "node:net";

/** The 8 groups of a valid IPv6 address as numbers ("::", a zone id and a trailing dotted IPv4 handled). */
function v6Groups(s) {
  const halves = s.split("::");
  const part = (x) => {
    if (!x) return [];
    const g = x.split(":"), last = g[g.length - 1];
    if (last.includes(".")) { const o = last.split(".").map(Number); g.splice(-1, 1, ((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16)); }
    return g.map((h) => parseInt(h, 16));
  };
  const head = part(halves[0]), tail = halves.length > 1 ? part(halves[1]) : [];
  return halves.length > 1 ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail] : head;
}

/** "203.0.113.7" → "203.0.113.7"; "2001:db8:1:2::5" and "2001:db8:1:2:ffff::9" → "2001:db8:1:2::/64";
 *  "::ffff:203.0.113.7" (IPv4-mapped) → "203.0.113.7"; anything else is returned trimmed, as it was counted before. */
export function clientNet(ip) {
  const raw = String(ip ?? "").trim(), s = raw.toLowerCase().replace(/%.*$/, "");
  if (!net.isIPv6(s)) return raw;
  const g = v6Groups(s);
  if (g.length !== 8 || g.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return raw;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}
