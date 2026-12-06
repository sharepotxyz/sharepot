#!/usr/bin/env bash
# SharePot vaults: native engine tests (vault and perp), then an end-to-end run on a fresh local validator with both
# programs loaded (tests/sharepot-vault.ts). Own ports and ledger, so it runs beside test-local.sh and
# test-perp-local.sh. Leaves nothing running.
# Build first: anchor build -p sharepot_perp && anchor build -p sharepot_vault
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR SHAREPOT_SECRETS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
PERP_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
VAULT_ID=6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd
WALLET=$SHAREPOT_SECRETS_DIR/localnet-admin.json
LEDGER=$SHAREPOT_OPS_DIR/ledger-vault-test
RPC_PORT=28899
RPC=http://127.0.0.1:$RPC_PORT

if [ -z "${SKIP_NATIVE:-}" ]; then
  cargo test -p sharepot-vault --offline --lib
  cargo test -p sharepot-perp --offline --lib
fi

mkdir -p "$SHAREPOT_OPS_DIR/logs"
rm -rf "$LEDGER"
# Like test-perp-local.sh: a CPU-starved validator's clock lags and jumps, and the member windows here are seconds long.
nice -n -10 solana-test-validator --reset --quiet --ledger "$LEDGER" --mint "$(solana-keygen pubkey "$WALLET")" \
  --rpc-port "$RPC_PORT" --faucet-port 29900 --gossip-port 28001 --dynamic-port-range 28002-28030 \
  --bpf-program "$PERP_ID" target/deploy/sharepot_perp.so \
  --bpf-program "$VAULT_ID" target/deploy/sharepot_vault.so > "$SHAREPOT_OPS_DIR/logs/validator-vault.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true; rm -rf "$LEDGER"' EXIT

for _ in $(seq 1 60); do
  solana -u "$RPC" cluster-version >/dev/null 2>&1 && break
  sleep 1
done

ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$WALLET" npx ts-mocha -p ./tsconfig.json -t 600000 tests/sharepot-vault.ts
