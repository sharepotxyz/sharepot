#!/usr/bin/env bash
# The Solana Action (blink) end to end on a fresh local validator (scripts/solana-action-local.mjs): a wallet GETs the
# action, POSTs its account, signs the transaction the site returns with its own key and sees the entry land; refusals
# and the user lead too. Every key is a throwaway one made here (the validator's mint included). Own ports
# (ACT_PORT_BASE, default 21000: RPC 21899, site 21045) and ledger (ACT_DIR, default /tmp/sperp-action-local); leaves
# nothing running. About 2 minutes.
#   anchor build -p sharepot_perp && scripts/solana-action-local.sh
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
unset NODE_CHANNEL_FD
cd "$(dirname "$0")/.."
PROGRAM_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
BASE=${ACT_PORT_BASE:-21000}
export ACT_DIR="${ACT_DIR:-/tmp/sperp-action-local}"
rm -rf "$ACT_DIR"; mkdir -p "$ACT_DIR"
solana-keygen new --no-bip39-passphrase --silent --force -o "$ACT_DIR/admin.json" >/dev/null
export ACT_ADMIN="$ACT_DIR/admin.json" ACT_RPC="http://127.0.0.1:$((BASE + 899))" ACT_SITE_PORT="${ACT_SITE_PORT:-$((BASE + 45))}"
nice -n -10 solana-test-validator --reset --quiet --ledger "$ACT_DIR/ledger" --mint "$(solana-keygen pubkey "$ACT_ADMIN")" \
  --rpc-port $((BASE + 899)) --faucet-port $((BASE + 950)) --gossip-port $((BASE + 1)) --dynamic-port-range $((BASE + 2))-$((BASE + 30)) \
  --bpf-program "$PROGRAM_ID" target/deploy/sharepot_perp.so > "$ACT_DIR/validator.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do solana -u "$ACT_RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
node scripts/solana-action-local.mjs
