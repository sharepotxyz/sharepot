#!/usr/bin/env bash
# Tokyo root crontab, every 2 minutes: the SharePot vaults keeper on Solana devnet. The keeper does NOT run as root
# (audit 2026-12-02 fix review FR-5: the keeper user must not be able to read any other key on the host): it runs as the
# unprivileged system user `vaultkeeper`, whose home (KEEPER_HOME) holds everything it may touch — the reviewed app copy (app/,
# root-owned, read-only to it), its keys (keys/: the keeper's and the desk's and the devnet RPC URL, 600, its own; set
# up by scripts/solana-vault-keeper-setup.sh), its data (data/) and its alert spool (spool/). It never gets root's ssh
# key, the Telegram config, the faucet key or any access to /root. This wrapper, as root:
#   1. runs the keeper as that user with an empty environment (env -i, only the names it needs, the RPC URL read from
#      a file) under `timeout`, in a cgroup scope with limits;
#   2. then tops the vault desk up from the faucet key (desk-restock.mjs, from the chain alone, capped per day),
#      validates what the keeper wrote and publishes it to the site's data dir on the VPS with root's ssh key, and
#      forwards (a few of) the keeper's alerts from its spool to Telegram through this host's notifier
#      (scripts/solana-vault-publish.py, which opens nothing through a link and passes no text through a shell);
#   3. alerts itself (through the notifier) when it cannot run the keeper, its lock is stuck or the keeper left
#      processes behind.
# Installed by hand (deploy/solana-vault.md): this file and solana-vault-publish.py go to the operator folder, the line of
# deploy/crontab-solana-vault.txt to root's crontab. It logs to LOG itself (trimmed to its last 5 MB past 20 MB) and
# prints no key and no RPC URL. The *_BIN / KEEPER_* / SITE_* / PUBLISH_* / ROOT_* variables exist for its sandbox test only.
# This host's paths are not in the repo: the keeper's home, its node runtime, the secrets folder and the site's ssh login
# and key come from the operator's env file (root's own, outside the repo: deploy/ops-env.md); without them it refuses
# (and alerts). Its log, lock, staging folder and notifier are in the operator folder (SHAREPOT_OPS_DIR; without the
# file, the folder this wrapper is installed in).
# Round 3 (fix review R3-2/3/4/5/7): the keeper's process gets nothing of root's — not the lock's fd, not root's
# environment (env -i wraps the whole command, `timeout` included) — runs in its own cgroup scope with memory, task and
# CPU limits (systemd-run; prlimit when there is no systemd), and anything of the keeper user still alive after the
# run is killed; a lock held for more than 3 runs alerts instead of "skipping" quietly; the desk's top-ups are done
# here, as root, with the faucet key the keeper user no longer holds (server/solana-vault/desk-restock.mjs).
set -uo pipefail
NET=devnet CHAIN=solana-devnet
OPS_ENV=${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env} OPS_ENV_BAD=
if [ -e "$OPS_ENV" ]; then
  if [ -f "$OPS_ENV" ] && [ -O "$OPS_ENV" ] && [ -z "$(find "$OPS_ENV" -maxdepth 0 -perm /022 2>/dev/null)" ]; then . "$OPS_ENV"
  else OPS_ENV_BAD="$OPS_ENV is not a file of root's own that only root can write: not read"; fi
fi
HERE=$(dirname "$(readlink -f "$0")"); OPS=${SHAREPOT_OPS_DIR:-$HERE}
U=${KEEPER_USER:-vaultkeeper} H=${KEEPER_HOME:-${SHAREPOT_SOLANA_KEEPER_HOME:-}}
NODE=${KEEPER_NODE:-${SHAREPOT_KEEPER_NODE_DIR:+$SHAREPOT_KEEPER_NODE_DIR/bin/node}}
LOG=${KEEPER_LOG:-$OPS/logs/vault-keeper-solana-devnet.log}
LOCK=${KEEPER_LOCK:-$OPS/locks/vault-keeper-solana-devnet.lock}
OUT=${PUBLISH_DIR:-$OPS/vault-publish}
PUB=${PUBLISH_PY:-$HERE/solana-vault-publish.py}
RUNUSER=${RUNUSER_BIN:-/usr/sbin/runuser} SYSRUN=${SYSTEMD_RUN_BIN:-/usr/bin/systemd-run} PKILL=${PKILL_BIN:-/usr/bin/pkill}
NOTIFY=${NOTIFY_BIN:-$OPS/tg-notify.sh}
SITE=${SITE_HOST:-${SHAREPOT_SITE_HOST:-}} SITE_KEY=${SITE_KEY:-${SHAREPOT_SITE_KEY:-}} SITE_DIR=${SITE_DIR:-data}
SCP=${SCP_BIN:-scp} SSH=${SSH_BIN:-ssh}
SEC=${SHAREPOT_SECRETS_DIR:-}
D=${ROOT_SECRETS:-${SEC:+$SEC/devnet}} ROOT_RPC=${ROOT_RPC_FILE:-${SEC:+$SEC/devnet-rpc}}
mkdir -p "$(dirname "$LOG")" "$(dirname "$LOCK")"
exec >>"$LOG" 2>&1
if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 20000000 ]; then tail -c 5000000 "$LOG" > "$LOG.tmp" && mv -f "$LOG.tmp" "$LOG"; exec >>"$LOG" 2>&1; fi
say() { echo "$(date -u +%FT%TZ) [vault wrapper] $*"; }
alert() { "$NOTIFY" "SharePot [$NET] · Vaults $CHAIN: $1" "$2" "vaultkeeper:$CHAIN-wrapper-$3" >/dev/null 2>&1 || true; }
exec 9>"$LOCK"
if ! flock -n 9; then
  # another run holds it: normal for a slow one; for more than 3 runs it is stuck, and that must not stay quiet
  since=$(cat "$LOCK.started" 2>/dev/null || echo 0); case "$since" in ''|*[!0-9]*) since=0;; esac
  age=$(( $(date +%s) - since ))
  if [ "$since" -gt 0 ] && [ "$age" -gt 400 ]; then say "the lock has been held for ${age} s: stuck"; alert "the keeper's lock is stuck" "The wrapper's lock ($LOCK) has been held for $((age / 60)) min, so no keeper run starts. Look at what holds it: fuser -v $LOCK" lock; else say "previous run still going; skipped"; fi
  exit 0
fi
date +%s > "$LOCK.started"
# the wrapper's own trouble goes straight to the notifier (throttled there per key)
refuse() { say "$1; not running"; alert "the keeper cannot run" "$1 (the root cron wrapper on Tokyo refused to start it; see $LOG)" refuse; exit 2; }
[ -z "$OPS_ENV_BAD" ] || refuse "$OPS_ENV_BAD"
need() { [ -n "$2" ] || refuse "$1 is not set (this host's paths come from $OPS_ENV: deploy/ops-env.md)"; }
need SHAREPOT_SOLANA_KEEPER_HOME "$H"; need SHAREPOT_KEEPER_NODE_DIR "$NODE"; need SHAREPOT_SITE_HOST "$SITE"; need SHAREPOT_SITE_KEY "$SITE_KEY"
need SHAREPOT_SECRETS_DIR "$D"; need SHAREPOT_SECRETS_DIR "$ROOT_RPC"
id -u "$U" >/dev/null 2>&1 || refuse "no user $U (run scripts/solana-vault-keeper-setup.sh)"
[ -x "$NODE" ] || refuse "no node runtime at $NODE (run scripts/solana-vault-keeper-setup.sh)"
[ -f "$H/app/server/solana-vault/keeper.mjs" ] && [ -f "$H/app/idl/sharepot_vault.json" ] && [ -f "$H/app/server/solana-perps.json" ] || refuse "no keeper code in $H/app (deploy-solana-perp.sh copies the reviewed code there)"
for f in vault-keeper.json vault-desk.json devnet-rpc; do [ -s "$H/keys/$f" ] || refuse "$H/keys/$f is missing (run scripts/solana-vault-keeper-setup.sh)"; done
[ -e "$H/keys/faucet.json" ] && refuse "$H/keys/faucet.json must not be there any more (run scripts/solana-vault-keeper-setup.sh: the root side restocks the desk)"
[ -f "$PUB" ] || refuse "no $PUB next to the wrapper"
RPC=$(grep -o 'https\?://[^ ]*' "$H/keys/devnet-rpc" 2>/dev/null | head -1)
cd "$H/app" || refuse "cannot enter $H/app"
# 1. the keeper, as $U, in an empty environment, without the lock's fd; its output is cut at 2 MB a run
KEEPER=(/usr/bin/timeout -k 5 125 /usr/bin/prlimit --nproc=256 --nofile=1024 --fsize=67108864 --core=0 --
  /usr/bin/env -i HOME="$H" PATH=/usr/bin:/bin LANG=C.UTF-8
  SOLANA_PERP_NET=$NET CLUSTER=$NET CLUSTER_RPC_FILE="$H/keys/devnet-rpc" DATA_DIR="$H/data"
  VAULT_KEEPER_KEY_FILE="$H/keys/vault-keeper.json" VAULT_DESK_KEY_FILE="$H/keys/vault-desk.json" ALPACA_ENV_FILE="$H/keys/alpaca-data.env"
  NOTIFY_SPOOL="$H/spool/alerts.jsonl" NOTIFY_STATE="$H/data/notify-state.json" TELEGRAM_CONFIG=/nonexistent VAULT_RUN_DEADLINE_SECS=100
  "$NODE" "$H/app/server/solana-vault/keeper.mjs")
if [ -d /run/systemd/system ] && [ -x "$SYSRUN" ] || [ -n "${SYSTEMD_RUN_BIN:-}" ]; then
  /usr/bin/env -i PATH=/usr/bin:/bin "$SYSRUN" --quiet --scope --collect --uid="$U" --gid="$U" -p MemoryMax=768M -p TasksMax=96 -p CPUQuota=100% -- "${KEEPER[@]}" 9>&- 2>&1
else
  /usr/bin/env -i PATH=/usr/bin:/bin "$RUNUSER" -u "$U" -- "${KEEPER[@]}" 9>&- 2>&1
fi | head -c 2000000 | while IFS= read -r l; do if [ -n "$RPC" ]; then printf '%s\n' "${l//"$RPC"/<rpc>}"; else printf '%s\n' "$l"; fi; done
rc=${PIPESTATUS[0]}
# nothing of the keeper user outlives its run (a detached child, a second process)
if "$PKILL" -KILL -u "$U" >/dev/null 2>&1; then say "killed what the keeper user had left running"; alert "the keeper left processes behind" "They were killed after its run; a keeper that leaves processes is not behaving as written." leftover; fi
# 2. as root: the desk's top-ups (the faucet key stays here), then what the keeper wrote goes to the site and its
#    alerts to Telegram — after its run, never inside its gap work
/usr/bin/env -i PATH=/usr/bin:/bin HOME=/root SOLANA_PERP_NET=$NET CLUSTER=$NET CLUSTER_RPC_FILE="$ROOT_RPC" FAUCET_KEYPAIR="$D/faucet.json" VAULT_DESK_KEY_FILE="$D/vault-desk.json" \
  RESTOCK_STATE="$OUT/desk-restock.json" NOTIFY_EXEC="$NOTIFY" NOTIFY_STATE="$OUT/notify-state.json" TELEGRAM_CONFIG=/nonexistent \
  /usr/bin/timeout -k 5 40 "$NODE" "$H/app/server/solana-vault/desk-restock.mjs" 2>&1 | head -c 100000
timeout -k 5 60 python3 -I "$PUB" --home "$H" --net "$NET" --out "$OUT" --config "$H/app/server/solana-perps.json" --site "$SITE" --key "$SITE_KEY" --site-dir "$SITE_DIR" \
  --scp "$SCP" --ssh "$SSH" --notify "$NOTIFY" --timeout "${PUBLISH_TIMEOUT:-45}"
say "keeper exit $rc"
exit "$rc"
