#!/usr/bin/env bash
# One-off and idempotent, as root on the Tokyo host (the lead runs it; deploy/base-vault.md): gives the unprivileged
# user `vaultkeeper` (made by scripts/solana-vault-keeper-setup.sh for the Solana keeper; made here the same way if it
# does not exist yet) what the Base vault keeper needs, nothing more:
#   /srv/vault-keeper/app/        root:root 755          the reviewed code, shared with the Solana keeper (deploy-base.sh
#                                                        adds server/evm-vault, server/evm, evm/abi to it; read-only to it)
#   /srv/vault-keeper/keys/       root:vaultkeeper 750   + base-vault-keeper.key, base-vault-desk.key (vaultkeeper 600),
#                                                        base-sepolia-rpc (only if /root/stocklana/secrets/base-sepolia-rpc
#                                                        exists: a private RPC; else the public one of chains.json) and
#                                                        alpaca-data.env (Alpaca's paper data key: the desk's second price)
#   /root/stocklana/vault-publish-base  root 700         where the wrapper stages what it publishes
# NOT the platform seed key (base-vault-seed.key: root's side restocks the desk with it) and never the deployer's or the
# pools' admin key. Then it checks that the user cannot read root's ssh key, the Telegram config, the seed, the deployer,
# the pools' admin, operator and guardian keys. It prints paths and yes/no only, never a key or an RPC URL. Run it again
# after a key changes: it copies what differs.
#   bash scripts/base-vault-keeper-setup.sh
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
U=vaultkeeper H=/srv/vault-keeper NODE_SRC=/root/stocklana/tools/node22 NODE_DST=/opt/node22
E=/root/stocklana/secrets/evm RPC_SRC=/root/stocklana/secrets/base-sepolia-rpc PUB=/root/stocklana/vault-publish-base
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
copy /root/stocklana/secrets/alpaca-data.env alpaca-data.env || ok=1
for f in base-vault-seed.key deployer.key deployer.env perp-admin.key; do if [ -e "$H/keys/$f" ]; then rm -f "$H/keys/$f"; echo "removed: $H/keys/$f (never the keeper user's)"; fi; done
for f in /etc/cron.deny /etc/at.deny; do
  if [ -f "$f" ] && grep -qx "$U" "$f"; then echo "$f: lists $U"; else (umask 022; echo "$U" >> "$f"); echo "$f: $U added"; fi
done
if [ ! -x "$NODE_DST/bin/node" ]; then mkdir -p "$NODE_DST"; rsync -a --delete "$NODE_SRC/" "$NODE_DST/"; chown -R root:root "$NODE_DST"; chmod -R u+rwX,go+rX,go-w "$NODE_DST"; fi
echo "node runtime: $NODE_DST/bin/node ($("$NODE_DST/bin/node" --version))"
# what the keeper user must not reach (paths that do not exist are reported as not readable)
for f in /root/.ssh/sharepot_ops /root/secrets/telegram.json "$E/base-vault-seed.key" "$E/base-vault-keeper.key" "$E/perp-admin.key" "$E/perp-guardian.key" "$E/perp-operator.key" \
         "$E/deployer.env" /root/stocklana/secrets/devnet-deployer.json /root/stocklana/secrets/alpaca-data.env /root/panel/.env; do
  if runuser -u "$U" -- test -r "$f" 2>/dev/null; then echo "WARNING: $U can read $f"; ok=1; else echo "ok: $U cannot read $f"; fi
done
if runuser -u "$U" -- test -w "$H/app/server" 2>/dev/null; then echo "WARNING: $U can write its own code"; ok=1; else echo "ok: $U cannot write $H/app"; fi
if runuser -u "$U" -- test -r "$H/keys/base-vault-keeper.key" 2>/dev/null; then echo "ok: $U reads its keys"; else echo "WARNING: $U cannot read its keys"; ok=1; fi
cron_msg=$(runuser -u "$U" -- crontab -l 2>&1 || true)
case "$cron_msg" in *"not allowed"*) echo "ok: $U cannot use crontab";; *) echo "WARNING: $U can use crontab"; ok=1;; esac
echo "next: deploy-base.sh fills $H/app with the Base keeper's code (deploy/base-vault.md); then the cron line (deploy/crontab-base-vault.txt)"
exit $ok
