#!/usr/bin/env bash
# SharePot Perp: native engine tests (any clock), then an end-to-end run on a fresh local validator with only the
# perp program loaded, then the 12-03 layout migration on another fresh validator (the old program loaded
# upgradeable, upgraded in place to the current build). Own ports and ledger, so it can run beside
# scripts/test-local.sh; PERP_PORT_BASE (default 18000) moves all its ports, PERP_LEDGER / PERP_LOG its ledger and
# log (so a second checkout can run it at the same time), WALLET the local key (scripts/local-wallet.sh). Ledger and
# log go to the operator folder when this host has one, else under $TMPDIR. Leaves nothing running.
# Build first: anchor build -p sharepot_perp (the old program is built by scripts/build-perp-v1.sh if missing)
set -euo pipefail
# this host's paths when its operator env file is there (deploy/ops-env.md); a machine without one needs none
. "$(dirname "$0")/ops-env.sh"; ops_env
export PATH=${SHAREPOT_OPS_DIR:+$SHAREPOT_OPS_DIR/tools/node22/bin:}$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
PROGRAM_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
. scripts/local-wallet.sh
WORK=${SHAREPOT_OPS_DIR:-${TMPDIR:-/tmp}/sharepot}
LEDGER=${PERP_LEDGER:-$WORK/ledger-perp-test}
LOG=${PERP_LOG:-$WORK/logs/validator-perp.log}
mkdir -p "$(dirname "$LOG")"
BASE=${PERP_PORT_BASE:-18000}
RPC_PORT=$((BASE + 899))
RPC=http://127.0.0.1:$RPC_PORT

cargo test -p sharepot-perp --lib
scripts/build-perp-v1.sh

VPID=
stop() { [ -n "$VPID" ] && { kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true; }; VPID=; }
trap stop EXIT
start() { # extra validator args...
  rm -rf "$LEDGER"
  # Same reasoning as test-local.sh: a CPU-starved validator's clock lags and jumps, and these days are seconds long.
  nice -n -10 solana-test-validator --reset --quiet --ledger "$LEDGER" --mint "$(solana-keygen pubkey "$WALLET")" \
    --rpc-port "$RPC_PORT" --faucet-port $((BASE + 1900)) --gossip-port $((BASE + 1)) --dynamic-port-range $((BASE + 2))-$((BASE + 30)) \
    "$@" > "$LOG" 2>&1 &
  VPID=$!
  for _ in $(seq 1 60); do
    solana -u "$RPC" cluster-version >/dev/null 2>&1 && break
    sleep 1
  done
}

start --bpf-program "$PROGRAM_ID" target/deploy/sharepot_perp.so
ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$WALLET" npx ts-mocha -p ./tsconfig.json -t 300000 tests/sharepot-perp.ts
stop

start --upgradeable-program "$PROGRAM_ID" target/deploy-v1/sharepot_perp.so "$(solana-keygen pubkey "$WALLET")"
ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$WALLET" npx ts-mocha -p ./tsconfig.json -t 300000 tests/sharepot-perp-migrate.ts
