#!/usr/bin/env bash
# One-off and idempotent, as root on the Tokyo host (the lead runs it; deploy/base-vault.md): makes the unprivileged
# user the Base vault keeper and its desk run as — `vaultkeeper-base`, its own, not the Solana keeper's `vaultkeeper`
# (audit 2026-12-03 whitebox-app #1: neither keeper may read the other chain's keys) — and everything it may touch:
#   $KEEPER_HOME                   root:vaultkeeper-base 750  its home
#     app/                         root:root 755             the reviewed code (deploy-base.sh copies it; read-only to it)
#     keys/                        root:vaultkeeper-base 750 base-vault-keeper.key, base-vault-desk.key, alpaca-data.env
#                                                            (Alpaca's paper data key: the desk's second price) and
#                                                            base-sepolia-rpc (only if the secrets folder has
#                                                            base-sepolia-rpc: a private RPC), each vaultkeeper-base 600
#     data/  spool/                vaultkeeper-base 700      its plan/history/status/streaks/in-flight, its alert spool
#   the node runtime               root 755                  shared with the Solana keeper, read-only; made if missing
#   <operator folder>/vault-publish-base  root 700           where the wrapper stages what it publishes
# NOT the platform seed key (root's side restocks the desk with it), never the deployer's or the pools' admin key. It also
# puts the user into /etc/cron.deny and /etc/at.deny. Then it checks, both ways, that vaultkeeper-base cannot read the
# Solana keeper's keys and vaultkeeper cannot read the Base ones, and that the user cannot read any path of the deny
# list (root's ssh key, the Telegram config, the seed, the deployer, the pools' admin, operator and guardian keys and
# every other key on the host). It prints paths and yes/no only, never a key or an RPC URL. Run it again after a key
# changes: it copies what differs. A copy of the Base keys left in the Solana keeper's home by an earlier version is
# removed. This host's paths — both keepers' homes, the node runtime, the secrets folder, the operator folder and the
# deny list — come from the operator's env file (outside the repo: deploy/ops-env.md).
#   bash scripts/base-vault-keeper-setup.sh
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
. "$(dirname "$0")/ops-env.sh"
ops_env SHAREPOT_OPS_DIR SHAREPOT_SECRETS_DIR SHAREPOT_KEEPER_NODE_DIR SHAREPOT_BASE_KEEPER_HOME SHAREPOT_SOLANA_KEEPER_HOME SHAREPOT_BASE_KEEPER_DENY_READ
U=vaultkeeper-base H=$SHAREPOT_BASE_KEEPER_HOME NODE_SRC=$SHAREPOT_OPS_DIR/tools/node22 NODE_DST=$SHAREPOT_KEEPER_NODE_DIR
SOL_U=vaultkeeper SOL_H=$SHAREPOT_SOLANA_KEEPER_HOME
SEC=$SHAREPOT_SECRETS_DIR; E=$SEC/evm RPC_SRC=$SEC/base-sepolia-rpc PUB=$SHAREPOT_OPS_DIR/vault-publish-base
read -ra DENY <<< "$SHAREPOT_BASE_KEEPER_DENY_READ"
if id -u "$U" >/dev/null 2>&1; then echo "user $U: exists"; else useradd --system --user-group --home-dir "$H" --no-create-home --shell /usr/sbin/nologin "$U"; echo "user $U: created"; fi
install -d -o root -g "$U" -m 0750 "$H"
install -d -o root -g root -m 0755 "$H/app" "$H/app/server" "$H/app/evm" "$H/app/idl"
install -d -o root -g "$U" -m 0750 "$H/keys"
install -d -o "$U" -g "$U" -m 0700 "$H/data" "$H/spool"
install -d -o root -g root -m 0700 "$PUB"
copy() {   # copy <source> <name>: into keys/, vaultkeeper 600, only when it differs; never shows the content
  local src=$1 dst="$H/keys/$2"
  if [ ! -s "$src" ]; then echo "MISSING: $src (create it first: deploy/base-vault.md step 1)"; return 1; fi
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then echo "key copy: $dst (up to date)"; else install -o "$U" -g "$U" -m 0600 "$src" "$dst"; echo "key copy: $dst (copied)"; fi
}
ok=0
copy "$E/base-vault-keeper.key" base-vault-keeper.key || ok=1
copy "$E/base-vault-desk.key" base-vault-desk.key || ok=1
if [ -s "$RPC_SRC" ]; then copy "$RPC_SRC" base-sepolia-rpc || ok=1; else rm -f "$H/keys/base-sepolia-rpc"; echo "rpc: the public one of chains.json (no $RPC_SRC)"; fi
# Alpaca's paper data key, market data only (deploy/alpaca.md); the Solana setup copies the same file
copy "$SEC/alpaca-data.env" alpaca-data.env || ok=1
for f in base-vault-seed.key deployer.key deployer.env deployer.keystore.json perp-admin.key vault-keeper.json vault-desk.json; do if [ -e "$H/keys/$f" ]; then rm -f "$H/keys/$f"; echo "removed: $H/keys/$f (never this user's)"; fi; done
# an earlier version put the Base keys into the Solana keeper's home: they go
for f in base-vault-keeper.key base-vault-desk.key base-sepolia-rpc; do if [ -e "$SOL_H/keys/$f" ]; then rm -f "$SOL_H/keys/$f"; echo "removed: $SOL_H/keys/$f (the Base keeper's own user holds it now)"; fi; done
for f in /etc/cron.deny /etc/at.deny; do
  if [ -f "$f" ] && grep -qx "$U" "$f"; then echo "$f: lists $U"; else (umask 022; echo "$U" >> "$f"); echo "$f: $U added"; fi
done
if [ ! -x "$NODE_DST/bin/node" ]; then mkdir -p "$NODE_DST"; rsync -a --delete "$NODE_SRC/" "$NODE_DST/"; chown -R root:root "$NODE_DST"; chmod -R u+rwX,go+rX,go-w "$NODE_DST"; fi
echo "node runtime: $NODE_DST/bin/node ($("$NODE_DST/bin/node" --version))"
# what the keeper user must not reach: the operator env's deny list (paths that do not exist are reported as not readable)
for f in "${DENY[@]}"; do
  if runuser -u "$U" -- test -r "$f" 2>/dev/null; then echo "WARNING: $U can read $f"; ok=1; else echo "ok: $U cannot read $f"; fi
done
# the two keepers' users never read each other's keys (the Solana user may not exist on a host without it)
for f in "$SOL_H/keys/vault-keeper.json" "$SOL_H/keys/vault-desk.json" "$SOL_H/data"; do
  if runuser -u "$U" -- test -r "$f" 2>/dev/null; then echo "WARNING: $U can read $f"; ok=1; else echo "ok: $U cannot read $f"; fi
done
if id -u "$SOL_U" >/dev/null 2>&1; then
  for f in "$H/keys/base-vault-keeper.key" "$H/keys/base-vault-desk.key" "$H/data"; do
    if runuser -u "$SOL_U" -- test -r "$f" 2>/dev/null; then echo "WARNING: $SOL_U can read $f"; ok=1; else echo "ok: $SOL_U cannot read $f"; fi
  done
fi
if runuser -u "$U" -- test -w "$H/app/server" 2>/dev/null; then echo "WARNING: $U can write its own code"; ok=1; else echo "ok: $U cannot write $H/app"; fi
if runuser -u "$U" -- test -r "$H/keys/base-vault-keeper.key" 2>/dev/null; then echo "ok: $U reads its keys"; else echo "WARNING: $U cannot read its keys"; ok=1; fi
cron_msg=$(runuser -u "$U" -- crontab -l 2>&1 || true)
case "$cron_msg" in *"not allowed"*) echo "ok: $U cannot use crontab";; *) echo "WARNING: $U can use crontab"; ok=1;; esac
echo "next: deploy-base.sh fills $H/app with the Base keeper's code (deploy/base-vault.md); then the cron line (deploy/crontab-base-vault.txt)"
exit $ok
