#!/usr/bin/env bash
# Tokyo root crontab, every 2 minutes: the SharePot vaults keeper on Solana devnet (server/solana-vault/keeper.mjs).
# The keys that move vault money — the keeper's and the desk's — live only on this host, in /root/stocklana/secrets/
# devnet/ (audit 2026-12-02 清單外 D: a compromise of the public web server must not reach them); the desk restocks
# from the faucet key, which is here too. After every run the keeper copies its public files (vault-plan.json,
# vault-history.json, vault-status.json) into the site's data dir on the VPS (scp to temporary names + one ssh rename,
# /root/.ssh/sharepot_ops, BatchMode, short timeouts; a failed copy alerts and the keeper goes on). It runs the reviewed
# code deploy-solana-perp.sh copies to /root/stocklana/vault-app, never a working tree someone may be editing.
# Installed by hand (deploy/solana-vault.md): copy this file to /root/stocklana/solana-vault-keeper-cron.sh and add
# the line of deploy/crontab-solana-vault.txt to root's crontab. It logs to LOG itself (trimmed to its last 5 MB past
# 20 MB) and prints no key and no RPC URL.
set -uo pipefail
LOG=/root/stocklana/logs/vault-keeper-solana-devnet.log
mkdir -p /root/stocklana/locks /root/stocklana/logs
exec >>"$LOG" 2>&1
if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 20000000 ]; then tail -c 5000000 "$LOG" > "$LOG.tmp" && mv -f "$LOG.tmp" "$LOG"; exec >>"$LOG" 2>&1; fi
exec 9>/root/stocklana/locks/vault-keeper-solana-devnet.lock; flock -n 9 || { echo "$(date -u +%FT%TZ) previous run still going; skipped"; exit 0; }
APP=${KEEPER_APP:-/root/stocklana/vault-app}
cd "$APP" 2>/dev/null || { echo "$(date -u +%FT%TZ) no $APP yet (deploy-solana-perp.sh copies the reviewed code there): refusing to run a working tree"; exit 2; }
[ -f server/solana-vault/keeper.mjs ] && [ -f idl/sharepot_vault.json ] || { echo "$(date -u +%FT%TZ) $APP has no vault keeper yet (run deploy-solana-perp.sh)"; exit 2; }
export PATH=/root/stocklana/tools/node22/bin:$PATH
# the alerts' network is the keeper's (notify.mjs labels and throttles by it)
export SOLANA_PERP_NET=devnet CLUSTER=devnet
CLUSTER_RPC=$(grep -o 'https://[^ ]*' /root/stocklana/secrets/devnet-rpc 2>/dev/null | head -1); export CLUSTER_RPC=${CLUSTER_RPC:-https://api.devnet.solana.com}
D=/root/stocklana/secrets/devnet
export VAULT_KEEPER_KEY_FILE=$D/vault-keeper.json VAULT_DESK_KEY_FILE=$D/vault-desk.json FAUCET_KEYPAIR=$D/faucet.json
for f in "$VAULT_KEEPER_KEY_FILE" "$VAULT_DESK_KEY_FILE" "$FAUCET_KEYPAIR"; do [ -s "$f" ] || { echo "$(date -u +%FT%TZ) $f is missing; refusing to run"; exit 2; }; done
export DATA_DIR=/root/stocklana/vault-data
mkdir -p "$DATA_DIR"
export NOTIFY_EXEC=/root/stocklana/tg-notify.sh NOTIFY_STATE=$DATA_DIR/notify-state.json
# the site's host and data dir (relative to the sharepot user's home: ~/data = the site's DATA_DIR)
export VAULT_PUSH_HOST=sharepot@207.180.222.242 VAULT_PUSH_KEY=/root/.ssh/sharepot_ops VAULT_PUSH_DIR=data
export VAULT_RUN_DEADLINE_SECS=100
# 100 s deadline (log + alert, exit 3) + up to 20 s to flush its alerts; `timeout` is the backstop
timeout -k 5 125 node server/solana-vault/keeper.mjs 2>&1 | while IFS= read -r l; do printf '%s\n' "${l//"$CLUSTER_RPC"/<rpc>}"; done
exit "${PIPESTATUS[0]}"
