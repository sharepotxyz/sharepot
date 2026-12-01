#!/usr/bin/env bash
# Builds the SharePot Perp site on Solana (solana.sharepot.xyz) into web/dist-solana-perp: the network, program and
# pools come from server/solana-perps.json (or SOLANA_PERPS_FILE), entry SOLANA_PERP_NET (devnet). The browser talks
# to the entry's public `rpc` (VITE_SPERP_RPC overrides it).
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
if (!process.env.VITE_SPERP_RPC) console.log("export VITE_SPERP_RPC=" + q(c.rpc));
')"
cd web
npx tsc --noEmit
npx vite build -c vite.sperp.config.ts --logLevel warn
echo "built web/${VITE_OUT_DIR:-dist-solana-perp} for $NET: pools $VITE_SPERPS, rpc $VITE_SPERP_RPC"
