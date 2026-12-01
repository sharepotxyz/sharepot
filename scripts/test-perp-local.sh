#!/usr/bin/env bash
# SharePot Perp: native engine tests (any clock), then an end-to-end run on a fresh local validator with only the
# perp program loaded. Own ports and ledger, so it can run beside scripts/test-local.sh. Leaves nothing running.
# Build first: anchor build -p sharepot_perp
set -euo pipefail
export PATH=/root/stocklana/tools/node22/bin:/root/.cargo/bin:/root/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
PROGRAM_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
WALLET=/root/stocklana/secrets/localnet-admin.json
LEDGER=/root/stocklana/ledger-perp-test
RPC_PORT=18899
RPC=http://127.0.0.1:$RPC_PORT

cargo test -p sharepot-perp --offline --lib

rm -rf "$LEDGER"
# Same reasoning as test-local.sh: a CPU-starved validator's clock lags and jumps, and these days are seconds long.
nice -n -10 solana-test-validator --reset --quiet --ledger "$LEDGER" --mint "$(solana-keygen pubkey "$WALLET")" \
  --rpc-port "$RPC_PORT" --faucet-port 19900 --gossip-port 18001 --dynamic-port-range 18002-18030 \
  --bpf-program "$PROGRAM_ID" target/deploy/sharepot_perp.so > /root/stocklana/logs/validator-perp.log 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  solana -u "$RPC" cluster-version >/dev/null 2>&1 && break
  sleep 1
done

ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$WALLET" npx ts-mocha -p ./tsconfig.json -t 300000 tests/sharepot-perp.ts
