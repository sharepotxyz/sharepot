#!/usr/bin/env bash
# Deploy the program to devnet from the dedicated deployer wallet, then bootstrap mock xStocks, the faucet and config.
# Peak need is ~5.1 SOL (upload buffer + program data, 360 KB each); ~2.5 SOL stays locked as program rent, the buffer
# is refunded, and the bootstrap spends ~0.75 SOL (proposer 0.2, faucet 0.5, mint/account rent).
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR SHAREPOT_SECRETS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
SEC=$SHAREPOT_SECRETS_DIR
DEPLOYER=$SEC/devnet-deployer.json
# RPC carries an API key: never echo it; mask it in any output. Read from $DEVNET_RPC or devnet-rpc in the secrets folder.
RPC=${DEVNET_RPC:-$(cat "$SEC/devnet-rpc" 2>/dev/null)}
[ -n "$RPC" ] || { echo "set DEVNET_RPC or write the URL to $SEC/devnet-rpc"; exit 1; }
mask() { sed -E 's#https?://[^ ]+#<rpc>#g'; }

BAL=$(solana balance -k "$DEPLOYER" -u "$RPC" 2>&1 | awk '{print $1}')
echo "deployer $(solana-keygen pubkey "$DEPLOYER") balance: $BAL SOL"
if ! awk -v b="$BAL" 'BEGIN { exit !(b + 0 >= 5.1) }'; then echo "need at least 5.1 SOL for the deploy peak — fund the deployer first"; exit 1; fi

if solana program show 8TzdVXpqa52o3fBvYynSxHTWP4zuWfZmTvSkpdLT9rWW -u "$RPC" >/dev/null 2>&1; then
  echo "program already deployed — upgrading"
fi
solana program deploy target/deploy/sharepot.so --program-id target/deploy/sharepot-keypair.json -k "$DEPLOYER" -u "$RPC" --use-rpc 2>&1 | mask

mkdir -p "$SEC/devnet" && chmod 700 "$SEC/devnet"
ANCHOR_PROVIDER_URL="$RPC" ANCHOR_WALLET="$DEPLOYER" SHAREPOT_SECRETS="$SEC/devnet" FAUCET_FUND_SOL=0.5 \
  npx ts-node -P tsconfig.json scripts/devnet-setup.ts 2>&1 | mask
solana balance -k "$DEPLOYER" -u "$RPC" 2>&1 | mask
