#!/usr/bin/env bash
# The demo replay pool end to end on a fresh local validator (scripts/solana-replay-local.mjs): the SPY pool and the
# replay pool on one program, the job's `replay` mode with its on-demand clock (an idle day's close REP_IDLE_SECS out,
# moved to REP_DAY_SECS, 30 s, after the first request), the site and a browser, two wallets that enter through the
# blink, see the close come and settle at the recorded file's value, exit and withdraw, the bots, and the job's daily
# budget. Every key is a throwaway one made here (the validator's mint included). Own ports (REP_PORT_BASE, default 22000: RPC 22899, site
# 22045) and ledger (REP_DIR, default /tmp/sperp-replay-local); leaves nothing running. About 8 minutes.
#   anchor build -p sharepot_perp && scripts/solana-replay-local.sh
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
unset NODE_CHANNEL_FD
cd "$(dirname "$0")/.."
PROGRAM_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
BASE=${REP_PORT_BASE:-22000}
export REP_DIR="${REP_DIR:-/tmp/sperp-replay-local}"
rm -rf "$REP_DIR"; mkdir -p "$REP_DIR"
solana-keygen new --no-bip39-passphrase --silent --force -o "$REP_DIR/admin.json" >/dev/null
export REP_ADMIN="$REP_DIR/admin.json" REP_RPC="http://127.0.0.1:$((BASE + 899))" REP_SITE_PORT="${REP_SITE_PORT:-$((BASE + 45))}"
nice -n -10 solana-test-validator --reset --quiet --ledger "$REP_DIR/ledger" --mint "$(solana-keygen pubkey "$REP_ADMIN")" \
  --rpc-port $((BASE + 899)) --faucet-port $((BASE + 950)) --gossip-port $((BASE + 1)) --dynamic-port-range $((BASE + 2))-$((BASE + 30)) \
  --bpf-program "$PROGRAM_ID" target/deploy/sharepot_perp.so > "$REP_DIR/validator.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do solana -u "$REP_RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
node scripts/solana-replay-local.mjs
