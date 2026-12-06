#!/usr/bin/env bash
# Builds the SharePot Perp site on Solana (solana.sharepot.xyz) into web/dist-solana-perp: the network, program and
# pools come from server/solana-perps.json (or SOLANA_PERPS_FILE), entry SOLANA_PERP_NET (devnet). The browser talks
# to the entry's public `rpc` (VITE_SPERP_RPC overrides it). The demo replay pools (`replayPools`) go to
# VITE_SPERP_REPLAYS with their day length and the first and last date of the recorded file they replay.
#   SOLANA_PERP_NET=devnet scripts/build-solana-perp.sh
set -euo pipefail
cd "$(dirname "$0")/.."
NET="${SOLANA_PERP_NET:-devnet}"
FILE="${SOLANA_PERPS_FILE:-server/solana-perps.json}"
eval "$(NET="$NET" FILE="$FILE" node -e '
const c = JSON.parse(require("fs").readFileSync(process.env.FILE, "utf8"))[process.env.NET];
if (!c) { console.error("no " + process.env.NET + " in " + process.env.FILE); process.exit(1); }
const q = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
const pools = (c.pools ?? []).map((p) => ({ symbol: p.symbol, tokenSymbol: p.tokenSymbol, pool: p.pool, mint: p.mint }));
console.log("export VITE_SPERP_CLUSTER=" + q(c.cluster ?? process.env.NET));
console.log("export VITE_SPERP_PROGRAM_ID=" + q(c.programId));
console.log("export VITE_SPERPS=" + q(JSON.stringify(pools)));
const fs = require("fs"), replays = (c.replayPools ?? []).map((p) => {
  const f = String(p.replay?.fixture ?? "server/fixtures/spy-replay.json"), s = JSON.parse(fs.readFileSync(f, "utf8")).sessions;
  return { symbol: p.symbol, name: p.name, tokenSymbol: p.tokenSymbol ?? "SPYx", pool: p.pool, mint: p.mint, daySecs: Number(p.replay?.daySecs ?? 300), idleSecs: Number(p.replay?.idleSecs ?? 86400), file: f, sessions: s.length - 1, from: s[1].date, to: s[s.length - 1].date };
});
console.log("export VITE_SPERP_REPLAYS=" + q(JSON.stringify(replays)));
if (!process.env.VITE_SPERP_RPC) console.log("export VITE_SPERP_RPC=" + q(c.rpc));
')"
cd web
npx tsc --noEmit
npx vite build -c vite.sperp.config.ts --logLevel warn
echo "built web/${VITE_OUT_DIR:-dist-solana-perp} for $NET: pools $VITE_SPERPS, demo replay pools $VITE_SPERP_REPLAYS, rpc $VITE_SPERP_RPC"
