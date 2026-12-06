#!/usr/bin/env bash
# SharePot vaults on Base, end to end on a local anvil chain with the real contracts (forge: evm/script/DeployPerp.s.sol
# for a version 1 pool that is then retired, evm/script/DeployVaults.s.sol for the three version 2 pools, the mock USDC
# and the vaults), the real daily job and its verifier (server/evm/perp.mjs on a fake fast calendar), the init script
# (scripts/base-vault-init.mjs: config, setup dry run / for real / again, seed), the keeper with its desk
# (server/evm-vault), root's desk restock and the site (server/evm/perp-site.mjs: health, plan, history, events,
# activity, CSP), with scripted users and members: the stable vault enters the most crowded pool first after the
# streak (one NAV for all pools), the stock vault enters Long 2x where shorts are crowded (never both in), a user is
# refused in the gap while the vaults act, a member's withdrawal is paid right after the close, an exit from the
# retired pool is still settled (and the job leaves the pool once it is empty); then (days 10–11) the platform's top-ups
# (`seed --top-up`: dry run, sent, never twice, USDC and stock, the stable vault, refusals) and the keeper on a network
# entry of its own read from a settings file (Base Sepolia's thresholds: streaks counted again at 3 %, a lead that shows
# first in the queue waits a close, then the stock vault fills the long side within 1x, the stable vault out). Keys are
# anvil's public test mnemonic; alerts go to a spool; nothing leaves this host. Own ports (anvil 56545, site 56543),
# leaves nothing running. Results in $E2E_DIR (default /tmp/bvault-e2e): results.json and every process's log. ~7
# minutes on an idle host (25 under a heavy load).
#   bash scripts/base-vault-e2e.sh
#   E2E_EVM_DIR=<another checkout's evm/> bash scripts/base-vault-e2e.sh   (the contracts of a given commit)
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.foundry/bin:$PATH
cd "$(dirname "$0")/.."
export E2E_DIR="${E2E_DIR:-/tmp/bvault-e2e}"
rm -rf "$E2E_DIR"; mkdir -p "$E2E_DIR"
export E2E_RPC_PORT="${E2E_RPC_PORT:-56545}" E2E_PORT="${E2E_PORT:-56543}"
export E2E_RPC="http://127.0.0.1:$E2E_RPC_PORT"
# chain time starts at 2030-01-01T00:00:00Z: the fake calendar's sessions are 6 hours long from there (the pools keep
# cutoffs at least 6 h apart)
export E2E_T0=1893456000
anvil --port "$E2E_RPC_PORT" --accounts 20 --timestamp "$E2E_T0" --silent > "$E2E_DIR/anvil.log" 2>&1 &
APID=$!
trap 'kill "$APID" 2>/dev/null; wait "$APID" 2>/dev/null || true' EXIT
timeout 20 bash -c "until cast block-number --rpc-url $E2E_RPC >/dev/null 2>&1; do sleep 0.2; done"
node scripts/base-vault-e2e.mjs
