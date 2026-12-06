#!/usr/bin/env bash
# One-off and idempotent, as root on the Tokyo host (the lead runs it; deploy/solana-vault.md 5b): makes the
# unprivileged user the vault keeper runs as (audit 2026-12-02 fix review FR-5: the keeper must not run as root, and
# its user must not be able to read any other key on the host) and everything it may touch, nothing more:
#   $KEEPER_HOME                root:vaultkeeper 750   its home
#     app/                      root:root 755          the reviewed code (deploy-solana-perp.sh copies it; read-only to it)
#     keys/                     root:vaultkeeper 750   copies of the keeper and desk keys, the devnet RPC URL and Alpaca's paper data key, each
#                                                      vaultkeeper 600 (it can read them, not add or swap files). Not the
#                                                      faucet key (fix review R3-5: root restocks the desk; a copy left by
#                                                      an earlier version is deleted)
#     data/  spool/             vaultkeeper 700        its plan/history/status/streaks, and its alert spool
#   the node runtime            root 755               a node 22 runtime it can run (the operator's is out of its reach)
#   <operator folder>/vault-publish  root 700          where the wrapper stages what it publishes
# It also puts the user into /etc/cron.deny and /etc/at.deny (no crontab or at job of its own: it runs only when the
# wrapper starts it; R3-4). Then checks that the user cannot read any path of the deny list (root's ssh key, the
# Telegram config, the faucet, the guardian/deployer keys and every other key on the host). It prints
# paths and yes/no only, never a key or the RPC URL. Run it again after a key changes: it copies what differs.
# This host's paths — the keeper's home, the node runtime, the secrets folder, the operator folder and the deny list —
# come from the operator's env file (outside the repo: deploy/ops-env.md).
#   bash scripts/solana-vault-keeper-setup.sh
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
. "$(dirname "$0")/ops-env.sh"
ops_env SHAREPOT_OPS_DIR SHAREPOT_SECRETS_DIR SHAREPOT_KEEPER_NODE_DIR SHAREPOT_SOLANA_KEEPER_HOME SHAREPOT_SOLANA_KEEPER_DENY_READ
U=vaultkeeper H=$SHAREPOT_SOLANA_KEEPER_HOME NODE_SRC=$SHAREPOT_OPS_DIR/tools/node22 NODE_DST=$SHAREPOT_KEEPER_NODE_DIR
SEC=$SHAREPOT_SECRETS_DIR; D=$SEC/devnet RPC_SRC=$SEC/devnet-rpc PUB=$SHAREPOT_OPS_DIR/vault-publish
read -ra DENY <<< "$SHAREPOT_SOLANA_KEEPER_DENY_READ"
if id -u "$U" >/dev/null 2>&1; then echo "user $U: exists"; else useradd --system --user-group --home-dir "$H" --no-create-home --shell /usr/sbin/nologin "$U"; echo "user $U: created"; fi
install -d -o root -g "$U" -m 0750 "$H"
install -d -o root -g root -m 0755 "$H/app" "$H/app/server" "$H/app/idl"
install -d -o root -g "$U" -m 0750 "$H/keys"
install -d -o "$U" -g "$U" -m 0700 "$H/data" "$H/spool"
install -d -o root -g root -m 0700 "$PUB"
copy() {   # copy <source> <name>: into keys/, vaultkeeper 600, only when it differs; never shows the content
  local src=$1 dst="$H/keys/$2"
  if [ ! -s "$src" ]; then echo "MISSING: $src (create it first: deploy/solana-vault.md step 2)"; return 1; fi
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then echo "key copy: $dst (up to date)"; else install -o "$U" -g "$U" -m 0600 "$src" "$dst"; echo "key copy: $dst (copied)"; fi
}
ok=0
copy "$D/vault-keeper.json" vault-keeper.json || ok=1
copy "$D/vault-desk.json" vault-desk.json || ok=1
if [ -e "$H/keys/faucet.json" ]; then rm -f "$H/keys/faucet.json"; echo "removed: $H/keys/faucet.json (root restocks the desk now)"; fi
copy "$RPC_SRC" devnet-rpc || ok=1
# Alpaca's paper data key, market data only (deploy/alpaca.md): the desk's second live price. Never a live trading key.
copy "$SEC/alpaca-data.env" alpaca-data.env || ok=1
# no crontab or at jobs of its own (files created if missing: on Debian/Ubuntu a deny file only denies who is in it)
for f in /etc/cron.deny /etc/at.deny; do
  if [ -f "$f" ] && grep -qx "$U" "$f"; then echo "$f: lists $U"; else (umask 022; echo "$U" >> "$f"); echo "$f: $U added"; fi
done
# the node runtime, outside root's home
mkdir -p "$NODE_DST"
rsync -a --delete "$NODE_SRC/" "$NODE_DST/"
chown -R root:root "$NODE_DST"; chmod -R u+rwX,go+rX,go-w "$NODE_DST"
echo "node runtime: $NODE_DST/bin/node ($("$NODE_DST/bin/node" --version))"
# what the keeper user must not reach (the operator env's deny list)
for f in "${DENY[@]}"; do
  if runuser -u "$U" -- test -r "$f" 2>/dev/null; then echo "WARNING: $U can read $f"; ok=1; else echo "ok: $U cannot read $f"; fi
done
if runuser -u "$U" -- test -w "$H/app/server" 2>/dev/null; then echo "WARNING: $U can write its own code"; ok=1; else echo "ok: $U cannot write $H/app"; fi
if runuser -u "$U" -- test -r "$H/keys/vault-keeper.json" 2>/dev/null; then echo "ok: $U reads its keys"; else echo "WARNING: $U cannot read its keys"; ok=1; fi
# crontab -l exits 1 when refused: read its message first (under pipefail a pipe into grep would report that 1)
cron_msg=$(runuser -u "$U" -- crontab -l 2>&1 || true)
case "$cron_msg" in *"not allowed"*) echo "ok: $U cannot use crontab";; *) echo "WARNING: $U can use crontab"; ok=1;; esac
if command -v systemd-run >/dev/null && [ -d /run/systemd/system ]; then echo "limits: systemd scope (MemoryMax 768M, TasksMax 96, CPUQuota 100%) + prlimit"; else echo "limits: prlimit only (no systemd here)"; fi
echo "next: deploy-solana-perp.sh fills $H/app; then the cron line (deploy/crontab-solana-vault.txt)"
exit $ok
