#!/usr/bin/env bash
# Tokyo root crontab, every 2 minutes: the SharePot vaults keeper on Base Sepolia (server/evm-vault/keeper.mjs). The
# same pattern as the Solana keeper's wrapper (scripts/solana-vault-keeper-cron.sh, audit 2026-12-02 fix review FR-5 and
# round 3): the keeper user must not be able to read any other key on the host, so the keeper runs as an unprivileged
# system user — its OWN one, `vaultkeeper-base`, not the Solana keeper's `vaultkeeper` (audit 2026-12-03 whitebox-app #1:
# one user for both chains let a compromise of either keeper read the other chain's keeper and desk keys). Its home
# (KEEPER_HOME) holds everything it may touch: the reviewed app copy (app/, root-owned, read-only to it), its keys (keys/:
# base-vault-keeper.key, base-vault-desk.key, base-sepolia-rpc if a private RPC exists, alpaca-data.env — set up by
# scripts/base-vault-keeper-setup.sh), its data (data/) and its alert spool (spool/alerts.jsonl). It never gets root's ssh
# key, the Telegram config, the seed's or the deployer's key, the Solana keeper's files, or any access to /root. This
# wrapper, as root:
#   1. runs the keeper as that user with an empty environment (env -i, the RPC URL read from a file) under `timeout`, in
#      its own cgroup scope with limits, then kills whatever of that user is still running;
#   2. then, as root: tops the desk up (server/evm-vault/desk-restock.mjs: the mock USDC and the mock stocks are
#      public-mint, capped per call; the mints are sent from the platform seed key, evm/base-vault-seed.key in the
#      secrets folder, never the deployer's), validates what the keeper wrote and publishes it to the site's data
#      dir on the VPS with root's ssh key, and forwards (a few of) the keeper's alerts to Telegram through this host's
#      notifier (scripts/solana-vault-publish.py --kind evm: no link is followed, no text passes through a shell);
#   3. alerts itself (through the notifier) when it cannot run the keeper, its lock is stuck, the keeper left processes
#      behind, the keeper is killed by its timeout or exits with anything but 0 or 1, or exits 1 without having
#      recorded it (no vault-status.json / failing-vault.json written during the run) — audit 2026-12-03 R7: a keeper
#      that dies before it can record anything is still heard. An exit 1 the keeper recorded is its own to alert (its
#      failing streak, VAULT_FAIL_ALERT_SECS): never a second alert for the same cause here (fix review K5).
# Installed by hand (deploy/base-vault.md): this file and solana-vault-publish.py go to the operator folder, the line of
# deploy/crontab-base-vault.txt to root's crontab. It logs to LOG itself (trimmed to its last 5 MB past 20 MB) and
# prints no key and no RPC URL. The *_BIN / KEEPER_* / SITE_* / PUBLISH_* / ROOT_* variables exist for its sandbox test.
# This host's paths are not in the repo: the keeper's home, its node runtime, the secrets folder and the site's ssh login
# and key come from the operator's env file (root's own, outside the repo: deploy/ops-env.md); without them it refuses
# (and alerts). Its log, lock, staging folder and notifier are in the operator folder (SHAREPOT_OPS_DIR; without the
# file, the folder this wrapper is installed in).
set -uo pipefail
NET=base-sepolia CHAIN=base-sepolia
OPS_ENV=${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env} OPS_ENV_BAD=
if [ -e "$OPS_ENV" ]; then
  if [ -f "$OPS_ENV" ] && [ -O "$OPS_ENV" ] && [ -z "$(find "$OPS_ENV" -maxdepth 0 -perm /022 2>/dev/null)" ]; then . "$OPS_ENV"
  else OPS_ENV_BAD="$OPS_ENV is not a file of root's own that only root can write: not read"; fi
fi
HERE=$(dirname "$(readlink -f "$0")"); OPS=${SHAREPOT_OPS_DIR:-$HERE}
U=${KEEPER_USER:-vaultkeeper-base} H=${KEEPER_HOME:-${SHAREPOT_BASE_KEEPER_HOME:-}}
NODE=${KEEPER_NODE:-${SHAREPOT_KEEPER_NODE_DIR:+$SHAREPOT_KEEPER_NODE_DIR/bin/node}}
LOG=${KEEPER_LOG:-$OPS/logs/vault-keeper-base-sepolia.log}
LOCK=${KEEPER_LOCK:-$OPS/locks/vault-keeper-base-sepolia.lock}
OUT=${PUBLISH_DIR:-$OPS/vault-publish-base}
PUB=${PUBLISH_PY:-$HERE/solana-vault-publish.py}
RUNUSER=${RUNUSER_BIN:-/usr/sbin/runuser} SYSRUN=${SYSTEMD_RUN_BIN:-/usr/bin/systemd-run} PKILL=${PKILL_BIN:-/usr/bin/pkill}
NOTIFY=${NOTIFY_BIN:-$OPS/tg-notify.sh}
SITE=${SITE_HOST:-${SHAREPOT_SITE_HOST:-}} SITE_KEY=${SITE_KEY:-${SHAREPOT_SITE_KEY:-}} SITE_DIR=${SITE_DIR:-data}
SCP=${SCP_BIN:-scp} SSH=${SSH_BIN:-ssh}
SEC=${SHAREPOT_SECRETS_DIR:-}
D=${ROOT_SECRETS:-${SEC:+$SEC/evm}} ROOT_RPC=${ROOT_RPC_FILE:-${SEC:+$SEC/base-sepolia-rpc}}
mkdir -p "$(dirname "$LOG")" "$(dirname "$LOCK")"
exec >>"$LOG" 2>&1
if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 20000000 ]; then tail -c 5000000 "$LOG" > "$LOG.tmp" && mv -f "$LOG.tmp" "$LOG"; exec >>"$LOG" 2>&1; fi
say() { echo "$(date -u +%FT%TZ) [vault wrapper] $*"; }
alert() { "$NOTIFY" "SharePot [$NET] · Vaults $CHAIN: $1" "$2" "vaultkeeper:$CHAIN-wrapper-$3" >/dev/null 2>&1 || true; }
exec 9>"$LOCK"
if ! flock -n 9; then
  since=$(cat "$LOCK.started" 2>/dev/null || echo 0); case "$since" in ''|*[!0-9]*) since=0;; esac
  age=$(( $(date +%s) - since ))
  if [ "$since" -gt 0 ] && [ "$age" -gt 400 ]; then say "the lock has been held for ${age} s: stuck"; alert "the keeper's lock is stuck" "The wrapper's lock ($LOCK) has been held for $((age / 60)) min, so no keeper run starts. Look at what holds it: fuser -v $LOCK" lock; else say "previous run still going; skipped"; fi
  exit 0
fi
date +%s > "$LOCK.started"
refuse() { say "$1; not running"; alert "the keeper cannot run" "$1 (the root cron wrapper on Tokyo refused to start it; see $LOG)" refuse; exit 2; }
[ -z "$OPS_ENV_BAD" ] || refuse "$OPS_ENV_BAD"
need() { [ -n "$2" ] || refuse "$1 is not set (this host's paths come from $OPS_ENV: deploy/ops-env.md)"; }
need SHAREPOT_BASE_KEEPER_HOME "$H"; need SHAREPOT_KEEPER_NODE_DIR "$NODE"; need SHAREPOT_SITE_HOST "$SITE"; need SHAREPOT_SITE_KEY "$SITE_KEY"
need SHAREPOT_SECRETS_DIR "$D"; need SHAREPOT_SECRETS_DIR "$ROOT_RPC"
id -u "$U" >/dev/null 2>&1 || refuse "no user $U (run scripts/base-vault-keeper-setup.sh)"
[ -x "$NODE" ] || refuse "no node runtime at $NODE (run scripts/base-vault-keeper-setup.sh)"
[ -f "$H/app/server/evm-vault/keeper.mjs" ] && [ -f "$H/app/evm/abi/StableVault.json" ] && [ -f "$H/app/server/evm/chains.json" ] || refuse "no Base keeper code in $H/app (deploy-base.sh copies the reviewed code there: deploy/base-vault.md)"
for f in base-vault-keeper.key base-vault-desk.key; do [ -s "$H/keys/$f" ] || refuse "$H/keys/$f is missing (run scripts/base-vault-keeper-setup.sh)"; done
for f in base-vault-seed.key deployer.key deployer.env deployer.keystore.json perp-admin.key vault-keeper.json vault-desk.json; do [ -e "$H/keys/$f" ] && refuse "$H/keys/$f must not be there (the keeper user holds only the Base keeper's and desk's keys: run scripts/base-vault-keeper-setup.sh)"; done
[ -f "$PUB" ] || refuse "no $PUB next to the wrapper"
RPCFILE="$H/keys/base-sepolia-rpc"; RPC=""
if [ -s "$RPCFILE" ]; then RPC=$(grep -o 'https\?://[^ ]*' "$RPCFILE" 2>/dev/null | head -1); else RPCFILE=""; fi
cd "$H/app" || refuse "cannot enter $H/app"
# 1. the keeper, as $U, in an empty environment, without the lock's fd; its output is cut at 2 MB a run
KEEPER=(/usr/bin/timeout -k 5 125 /usr/bin/prlimit --nproc=256 --nofile=1024 --fsize=67108864 --core=0 --
  /usr/bin/env -i HOME="$H" PATH=/usr/bin:/bin LANG=C.UTF-8
  EVM_CHAIN=$CHAIN CLUSTER=$NET ${RPCFILE:+EVM_RPC_FILE="$RPCFILE"} DATA_DIR="$H/data"
  VAULT_KEEPER_KEY_FILE="$H/keys/base-vault-keeper.key" VAULT_DESK_KEY_FILE="$H/keys/base-vault-desk.key" ALPACA_ENV_FILE="$H/keys/alpaca-data.env"
  NOTIFY_SPOOL="$H/spool/alerts.jsonl" NOTIFY_STATE="$H/data/notify-state.json" TELEGRAM_CONFIG=/nonexistent VAULT_RUN_DEADLINE_SECS=100
  "$NODE" "$H/app/server/evm-vault/keeper.mjs")
mkdir -p "$OUT" && chmod 700 "$OUT"
STAMP="$OUT/keeper-run.stamp"; : > "$STAMP"
if [ -d /run/systemd/system ] && [ -x "$SYSRUN" ] || [ -n "${SYSTEMD_RUN_BIN:-}" ]; then
  /usr/bin/env -i PATH=/usr/bin:/bin "$SYSRUN" --quiet --scope --collect --uid="$U" --gid="$U" -p MemoryMax=768M -p TasksMax=96 -p CPUQuota=100% -- "${KEEPER[@]}" 9>&- 2>&1
else
  /usr/bin/env -i PATH=/usr/bin:/bin "$RUNUSER" -u "$U" -- "${KEEPER[@]}" 9>&- 2>&1
fi | head -c 2000000 | while IFS= read -r l; do if [ -n "$RPC" ]; then printf '%s\n' "${l//"$RPC"/<rpc>}"; else printf '%s\n' "$l"; fi; done
rc=${PIPESTATUS[0]}
if "$PKILL" -KILL -u "$U" >/dev/null 2>&1; then say "killed what the keeper user had left running"; alert "the keeper left processes behind" "They were killed after its run; a keeper that leaves processes is not behaving as written." leftover; fi
# a keeper killed by its timeout, one that exits with anything but 0/1, or one that exits 1 without having recorded
# it, is heard here (it may have died before recording anything itself); an exit 1 it recorded is its own to alert
# (fix review K5). Only regular files written during this run count (a symlink planted by the keeper does not).
recorded=$(find "$H/data/perp/$CHAIN" -mindepth 2 -maxdepth 2 -type f \( -name vault-status.json -o -name failing-vault.json \) -newer "$STAMP" 2>/dev/null | head -1)
fails=$(cat "$OUT/keeper-fails" 2>/dev/null || echo 0); case "$fails" in ''|*[!0-9]*) fails=0;; esac
if [ "$rc" = 0 ]; then echo 0 > "$OUT/keeper-fails"; else
  fails=$((fails + 1)); echo "$fails" > "$OUT/keeper-fails"
  if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then alert "the keeper was killed by its timeout" "The run was still going after 125 s and was killed (exit $rc); its own 100 s deadline did not fire (a blocked event loop?). The next run records it. See $LOG." killed
  elif [ "$rc" != 1 ]; then alert "the keeper exited $rc" "Not an exit the keeper gives itself (0 ok, 1 a failure it recorded): it crashed or could not start ($fails failing run(s) in a row). See $LOG." rc
  elif [ -z "$recorded" ]; then alert "the keeper failed without recording it" "Exit 1 with no status or failing file written during the run ($fails failing run(s) in a row): it died before it could record anything. See $LOG." unrecorded
  else say "keeper exit 1, recorded by the keeper itself ($fails in a row): its own failing streak alerts"; fi
fi
# 2. as root: the desk's top-ups (the seed key stays here), then what the keeper wrote goes to the site and its alerts
#    to Telegram — after its run, never inside its gap work
RR=(); if [ -s "$ROOT_RPC" ]; then RR=(EVM_RPC_FILE="$ROOT_RPC"); fi
/usr/bin/env -i PATH=/usr/bin:/bin HOME=/root EVM_CHAIN=$CHAIN CLUSTER=$NET "${RR[@]}" \
  RESTOCK_KEY_FILE="$D/base-vault-seed.key" VAULT_DESK_KEY_FILE="$D/base-vault-desk.key" RESTOCK_STATE="$OUT/desk-restock.json" \
  NOTIFY_EXEC="$NOTIFY" NOTIFY_STATE="$OUT/notify-state.json" TELEGRAM_CONFIG=/nonexistent \
  /usr/bin/timeout -k 5 60 "$NODE" "$H/app/server/evm-vault/desk-restock.mjs" 2>&1 | head -c 100000
timeout -k 5 60 python3 -I "$PUB" --kind evm --net "$NET" --chain "$CHAIN" --home "$H" --out "$OUT" --config "$H/app/server/evm/chains.json" \
  --site "$SITE" --key "$SITE_KEY" --site-dir "$SITE_DIR" --scp "$SCP" --ssh "$SSH" --notify "$NOTIFY" --timeout "${PUBLISH_TIMEOUT:-45}"
say "keeper exit $rc"
exit "$rc"
