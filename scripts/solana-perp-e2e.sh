#!/usr/bin/env bash
# SharePot Perp on Solana, end to end on a fresh local validator: the program, a mint with the xStocks extension set,
# the daily job (fake 90-second trading days and fake closes), the independent verifier with the guardian key, the
# site with its event index and faucet, the demo bots, and a browser (puppeteer) that claims from the faucet, enters,
# watches the closes settle, exits and withdraws — checking the numbers on screen against the program's own arithmetic.
# Own ports (19899, site 15045) and ledger; leaves nothing running. About 12 minutes.
# Needs puppeteer, which is not a dependency of the repo (it downloads a Chrome): `npm i --no-save puppeteer` in the
# repo root, or PUPPETEER_FROM=<any file inside a project that has it> (on our host the ops env's SHAREPOT_PUPPETEER_FROM).
# WALLET sets the local key (scripts/local-wallet.sh).
#   anchor build -p sharepot_perp && scripts/solana-perp-e2e.sh
set -euo pipefail
# this host's paths when its operator env file is there (deploy/ops-env.md); a machine without one needs none
. "$(dirname "$0")/ops-env.sh"; ops_env
export SHAREPOT_PUPPETEER_FROM=${SHAREPOT_PUPPETEER_FROM:-}
export PATH=${SHAREPOT_OPS_DIR:+$SHAREPOT_OPS_DIR/tools/node22/bin:}$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
PROGRAM_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
. scripts/local-wallet.sh
export E2E_DIR="${E2E_DIR:-/tmp/sperp-e2e}"
rm -rf "$E2E_DIR"; mkdir -p "$E2E_DIR"
LEDGER="$E2E_DIR/ledger"
export E2E_RPC=http://127.0.0.1:19899 E2E_ADMIN="$WALLET" E2E_PORT="${E2E_PORT:-15045}"
nice -n -10 solana-test-validator --reset --quiet --ledger "$LEDGER" --mint "$(solana-keygen pubkey "$WALLET")" \
  --rpc-port 19899 --faucet-port 19950 --gossip-port 19001 --dynamic-port-range 19002-19030 \
  --bpf-program "$PROGRAM_ID" target/deploy/sharepot_perp.so > "$E2E_DIR/validator.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do solana -u "$E2E_RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
node scripts/solana-perp-e2e.mjs
