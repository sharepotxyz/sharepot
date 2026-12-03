#!/usr/bin/env bash
# Tokyo root crontab, every 2 minutes: the SharePot vaults keeper on Solana devnet. This host holds other projects'
# real-money keys, so the keeper does NOT run as root (audit 2026-12-02 fix review FR-5): it runs as the unprivileged
# system user `vaultkeeper`, whose home /srv/vault-keeper holds everything it may touch — the reviewed app copy (app/,
# root-owned, read-only to it), its keys (keys/: keeper, desk, the faucet for the desk's top-ups and the devnet RPC URL,
# 600, its own; set up by scripts/solana-vault-keeper-setup.sh), its data (data/) and its alert spool (spool/). It
# never gets root's ssh key, the Telegram config or any access to /root. This wrapper, as root:
#   1. runs the keeper as that user with an empty environment (env -i, only the names it needs, the RPC URL read from
#      a file) under `timeout`;
#   2. then validates what the keeper wrote and publishes it to the site's data dir on the VPS with root's ssh key,
#      and forwards the keeper's alerts from its spool to Telegram through this host's notifier
#      (scripts/solana-vault-publish.py, which opens nothing through a link and passes no text through a shell);
#   3. alerts itself (through the notifier) when it cannot run the keeper at all.
# Installed by hand (deploy/solana-vault.md): this file and solana-vault-publish.py go to /root/stocklana/, the line of
# deploy/crontab-solana-vault.txt to root's crontab. It logs to LOG itself (trimmed to its last 5 MB past 20 MB) and
# prints no key and no RPC URL. The *_BIN / KEEPER_* / SITE_* / PUBLISH_* variables exist for its sandbox test only.
set -uo pipefail
NET=devnet CHAIN=solana-devnet
U=${KEEPER_USER:-vaultkeeper} H=${KEEPER_HOME:-/srv/vault-keeper}
NODE=${KEEPER_NODE:-/opt/node22/bin/node}
LOG=${KEEPER_LOG:-/root/stocklana/logs/vault-keeper-solana-devnet.log}
LOCK=${KEEPER_LOCK:-/root/stocklana/locks/vault-keeper-solana-devnet.lock}
OUT=${PUBLISH_DIR:-/root/stocklana/vault-publish}
PUB=${PUBLISH_PY:-$(dirname "$(readlink -f "$0")")/solana-vault-publish.py}
RUNUSER=${RUNUSER_BIN:-/usr/sbin/runuser}
NOTIFY=${NOTIFY_BIN:-/root/stocklana/tg-notify.sh}
SITE=${SITE_HOST:-sharepot@207.180.222.242} SITE_KEY=${SITE_KEY:-/root/.ssh/sharepot_ops} SITE_DIR=${SITE_DIR:-data}
SCP=${SCP_BIN:-scp} SSH=${SSH_BIN:-ssh}
mkdir -p "$(dirname "$LOG")" "$(dirname "$LOCK")"
exec >>"$LOG" 2>&1
if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 20000000 ]; then tail -c 5000000 "$LOG" > "$LOG.tmp" && mv -f "$LOG.tmp" "$LOG"; exec >>"$LOG" 2>&1; fi
exec 9>"$LOCK"; flock -n 9 || { echo "$(date -u +%FT%TZ) previous run still going; skipped"; exit 0; }
say() { echo "$(date -u +%FT%TZ) [vault wrapper] $*"; }
# the wrapper's own trouble goes straight to the notifier (throttled there per key)
refuse() { say "$1; not running"; "$NOTIFY" "SharePot [$NET] · Vaults $CHAIN: the keeper cannot run" "$1 (the root cron wrapper on Tokyo refused to start it; see /root/stocklana/logs/vault-keeper-$CHAIN.log)" "vaultkeeper:wrapper-$CHAIN" >/dev/null 2>&1 || true; exit 2; }
id -u "$U" >/dev/null 2>&1 || refuse "no user $U (run scripts/solana-vault-keeper-setup.sh)"
[ -x "$NODE" ] || refuse "no node runtime at $NODE (run scripts/solana-vault-keeper-setup.sh)"
[ -f "$H/app/server/solana-vault/keeper.mjs" ] && [ -f "$H/app/idl/sharepot_vault.json" ] || refuse "no keeper code in $H/app (deploy-solana-perp.sh copies the reviewed code there)"
for f in vault-keeper.json vault-desk.json faucet.json devnet-rpc; do [ -s "$H/keys/$f" ] || refuse "$H/keys/$f is missing (run scripts/solana-vault-keeper-setup.sh)"; done
[ -f "$PUB" ] || refuse "no $PUB next to the wrapper"
RPC=$(grep -o 'https\?://[^ ]*' "$H/keys/devnet-rpc" 2>/dev/null | head -1)
cd "$H/app" || refuse "cannot enter $H/app"
# 1. the keeper, as $U, with nothing of root's environment; `timeout` runs as $U too, so it can stop node
"$RUNUSER" -u "$U" -- /usr/bin/timeout -k 5 125 /usr/bin/env -i HOME="$H" PATH=/usr/bin:/bin LANG=C.UTF-8 \
  SOLANA_PERP_NET=$NET CLUSTER=$NET CLUSTER_RPC_FILE="$H/keys/devnet-rpc" DATA_DIR="$H/data" \
  VAULT_KEEPER_KEY_FILE="$H/keys/vault-keeper.json" VAULT_DESK_KEY_FILE="$H/keys/vault-desk.json" FAUCET_KEYPAIR="$H/keys/faucet.json" \
  NOTIFY_SPOOL="$H/spool/alerts.jsonl" NOTIFY_STATE="$H/data/notify-state.json" TELEGRAM_CONFIG=/nonexistent VAULT_RUN_DEADLINE_SECS=100 \
  "$NODE" "$H/app/server/solana-vault/keeper.mjs" 2>&1 | while IFS= read -r l; do if [ -n "$RPC" ]; then printf '%s\n' "${l//"$RPC"/<rpc>}"; else printf '%s\n' "$l"; fi; done
rc=${PIPESTATUS[0]}
# 2. as root: what it wrote goes to the site, its alerts to Telegram — after its run, never inside its gap work
timeout -k 5 60 python3 -I "$PUB" --home "$H" --net "$NET" --out "$OUT" --site "$SITE" --key "$SITE_KEY" --site-dir "$SITE_DIR" \
  --scp "$SCP" --ssh "$SSH" --notify "$NOTIFY" --timeout 10
say "keeper exit $rc"
exit "$rc"
