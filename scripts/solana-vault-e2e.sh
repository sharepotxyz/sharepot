#!/usr/bin/env bash
# SharePot vaults on Solana, end to end on a fresh local validator with both programs: the perp daily job on a fake fast
# calendar (60-second trading days, fake closes), scripts/solana-vault-init.mjs (dry run, then for real, then again: it
# must find nothing to do), the vault keeper with its desk, the real site (web pages built against this chain; faucet,
# health, /api/vault-plan, the indexes, /api/vault-history) and the demo bots, with scripted members and users: the
# stable vault enters after longs are ahead >= 20 % for 3 closes, a user is refused in the gap while it acts, a member's
# withdrawal is paid right after the close, an exit claimed behind the vault's back is swept and resolved, the stock
# vault enters once shorts are crowded (never both in), the plan and the history are checked against the chain, and
# /vault is opened in a headless browser (desktop English, 375 px Chinese). Own ports (rpc 48899, faucet 49900, gossip
# 48001, 48002-48030, site 45046) and ledger (ledger-vault-e2e in the operator folder, or $E2E_DIR/ledger on a machine
# without one); leaves nothing running. ~16 minutes; results in $E2E_DIR (default /tmp/svault-e2e): results.json, every
# process's log, shots/.
# Needs puppeteer, which is not a dependency of the repo (it downloads a Chrome): `npm i --no-save puppeteer` in the
# repo root, or PUPPETEER_FROM=<any file inside a project that has it> (on our host the ops env's SHAREPOT_PUPPETEER_FROM).
# WALLET sets the local key (scripts/local-wallet.sh).
# The programs load at their fixed ids, so the build needs no program keypair: the real one is used when
# VAULT_PROGRAM_KEYPAIR (or the operator's secrets folder) has it, else anchor makes a throwaway one.
#   scripts/solana-vault-e2e.sh            builds both programs first (nice -n 10)
#   SKIP_BUILD=1 scripts/solana-vault-e2e.sh
#   SKIP_BUILD=1 E2E_PERP_SO=<file> E2E_VAULT_SO=<file> scripts/solana-vault-e2e.sh   with given program builds
#   E2E_WAIT_SCALE=3 scripts/solana-vault-e2e.sh   on a loaded host (the validator's clock runs slow): every wait ×3
set -euo pipefail
# this host's paths when its operator env file is there (deploy/ops-env.md); a machine without one needs none
. "$(dirname "$0")/ops-env.sh"; ops_env
export SHAREPOT_PUPPETEER_FROM=${SHAREPOT_PUPPETEER_FROM:-}
export PATH=${SHAREPOT_OPS_DIR:+$SHAREPOT_OPS_DIR/tools/node22/bin:}$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
PERP_ID=HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X
VAULT_ID=6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd
. scripts/local-wallet.sh
VAULT_PROGRAM_KEYPAIR=${VAULT_PROGRAM_KEYPAIR:-${SHAREPOT_SECRETS_DIR:+$SHAREPOT_SECRETS_DIR/sharepot-vault-program.json}}
if [ -z "${SKIP_BUILD:-}" ]; then
  # anchor build puts a program keypair next to the .so (only for building; never printed)
  if [ -n "$VAULT_PROGRAM_KEYPAIR" ] && [ -f "$VAULT_PROGRAM_KEYPAIR" ] && [ ! -f target/deploy/sharepot_vault-keypair.json ]; then
    (umask 077; mkdir -p target/deploy; cp "$VAULT_PROGRAM_KEYPAIR" target/deploy/sharepot_vault-keypair.json)
  fi
  nice -n 10 anchor build -p sharepot_perp
  nice -n 10 anchor build -p sharepot_vault
fi
export E2E_DIR="${E2E_DIR:-/tmp/svault-e2e}"
rm -rf "$E2E_DIR"; mkdir -p "$E2E_DIR"
LEDGER=${SHAREPOT_OPS_DIR:+$SHAREPOT_OPS_DIR/ledger-vault-e2e}; LEDGER=${LEDGER:-$E2E_DIR/ledger}
rm -rf "$LEDGER"
export E2E_RPC=http://127.0.0.1:48899 E2E_ADMIN="$WALLET" E2E_PORT="${E2E_PORT:-45046}" E2E_PERP_ID="$PERP_ID" E2E_VAULT_ID="$VAULT_ID"
# --limit-ledger-size: the default 10,000 shreds purges a slow run's early transactions (the site's index cursor and the
# checks that read old transactions then find nothing)
solana-test-validator --reset --quiet --ledger "$LEDGER" --mint "$(solana-keygen pubkey "$WALLET")" --limit-ledger-size 500000 \
  --rpc-port 48899 --faucet-port 49900 --gossip-port 48001 --dynamic-port-range 48002-48030 \
  --bpf-program "$PERP_ID" "${E2E_PERP_SO:-target/deploy/sharepot_perp.so}" \
  --bpf-program "$VAULT_ID" "${E2E_VAULT_SO:-target/deploy/sharepot_vault.so}" > "$E2E_DIR/validator.log" 2>&1 &
VPID=$!
trap 'kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null || true; rm -rf "$LEDGER"' EXIT
for _ in $(seq 1 60); do solana -u "$E2E_RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
node scripts/solana-vault-e2e.mjs
