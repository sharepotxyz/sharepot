#!/usr/bin/env bash
# Puts the demo replay pool "SPY replay (demo)" on devnet (server/solana-perp/replay.mjs). Run by hand on the host with
# the pool's admin key, from the repo (main, after this code is merged). Two phases, the site deploy in between.
#
# Where things are is not in this repo (it is public): it comes from the operator env file
# ${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env}, sourced if present; the script stops and names any variable missing:
#   VPS          the web host's ssh target (user@host)         SSH_KEY      the ssh key file for it
#   SECRETS      this host's secrets folder: $SECRETS/devnet-deployer.json (the pool's admin key) and $SECRETS/devnet-rpc
#                (the devnet RPC URL); DEVNET_ADMIN_KEY / DEVNET_RPC_FILE override those two
#   VPS_SECRETS  the secrets folder on the web host (devnet/rpc-url, devnet/faucet.json, bots-solana-perp/; the replay
#                key is made there as devnet/replay-operator.json)
#
#   scripts/solana-replay-deploy.sh init [--yes] [--fund <SOL>]      (recommended: --fund 1)
#       1. the replay job's own key on the web host ($VPS_SECRETS/devnet/replay-operator.json; made there if missing,
#          only its address comes back): the replay pool's operator AND admin (moving a day's close earlier — the
#          on-demand clock — is reschedule, which only a pool's admin may), never the SPY pool's;
#       2. the pool: scripts/solana-replay-init.mjs with the admin key, which creates it and hands its admin to that key
#          in one transaction — same program and SPYx mint as the SPY pool, id 2, the close 5 minutes after a day's
#          first request, an idle day's close 24 h out, a 30-second dispute window, the SPY pool's guardian and
#          treasury, fee and funding as the SPY pool — and its `replayPools` entry in server/solana-perps.json;
#       3. with --fund <SOL>: that much devnet SOL from the admin key to the replay key. Each day opened is a Day account
#          (~0.0079 SOL of rent): ~0.008 SOL a day idle, ~0.016 SOL per visitor's cycle, ~0.07 SOL a day with the
#          bots' three cycles and two visitors'; the job opens no day past PERP_REPLAY_DAILY_SOL (0.4) a day.
#     Without --yes it only shows what it would do.
#   then: commit server/solana-perps.json on main, review (the security check, mark-reviewed) and run the Solana site
#     deploy — it syncs the code and the config to the web host and rebuilds the site with the demo pool's tab.
#   scripts/solana-replay-deploy.sh start [--yes]
#       4. two lines in the web host's crontab (deploy/crontab-solana-perp.txt, "demo replay pool", @VPS_SECRETS@ filled
#          in here): the replay job every minute and the demo bots on that pool three times a day (added once, the
#          crontab backed up);
#       5. seeds the pool once: every demo bot enters it on its persona's side (BOT_REPLAY=only FORCE=1), so a visitor
#          finds both sides there (their requests bring the pool's first close);
#       6. checks: /api/health lists the replay pool, its days settle (/api/days?s=REPLAY), the blink answers.
# Keys are never printed: only addresses. No other site, pool, crontab line or key is touched.
set -euo pipefail
cd "$(dirname "$0")/.."
OPS_ENV=${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env}
[ -f "$OPS_ENV" ] && . "$OPS_ENV"
need() { for v in "$@"; do [ -n "${!v:-}" ] || { echo "$v is not set: put it in $OPS_ENV (or SHAREPOT_OPS_ENV=<file>), see the top of $0"; exit 2; }; done; }
SITE=https://solana.sharepot.xyz
phase=${1:-}; shift || true
YES=; FUND=
while [ $# -gt 0 ]; do case "$1" in --yes) YES=--yes;; --fund) FUND=$2; shift;; *) echo "unknown argument $1"; exit 2;; esac; shift; done
say() { printf '\n== %s\n' "$*"; }
need VPS SSH_KEY VPS_SECRETS
SSH=(ssh -o BatchMode=yes -i "$SSH_KEY" "$VPS")
# the web host's secrets folder, quoted for its shell, set before every remote command
RS="VS=$(printf '%q' "$VPS_SECRETS");"

case "$phase" in
init)
  need SECRETS
  ADMIN_KEY=${DEVNET_ADMIN_KEY:-$SECRETS/devnet-deployer.json}; RPC_FILE=${DEVNET_RPC_FILE:-$SECRETS/devnet-rpc}
  [ -f "$ADMIN_KEY" ] || { echo "the admin key is missing (DEVNET_ADMIN_KEY or \$SECRETS/devnet-deployer.json)"; exit 2; }
  say "1. the replay key on the web host (made there if missing; only its address comes back)"
  OP=$("${SSH[@]}" "$RS"' cd ~/apps/sharepot && f=$VS/devnet/replay-operator.json; if [ ! -f "$f" ]; then umask 077; node -e "const {Keypair}=require(\"./server/node_modules/@solana/web3.js\");require(\"fs\").writeFileSync(process.argv[1],JSON.stringify(Array.from(Keypair.generate().secretKey)),{mode:0o600})" "$f"; fi; node -e "const {Keypair}=require(\"./server/node_modules/@solana/web3.js\");console.log(Keypair.fromSecretKey(Uint8Array.from(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")))).publicKey.toBase58())" "$f"')
  [[ "$OP" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || { echo "could not read the replay key's address from the web host"; exit 3; }
  echo "replay key (operator and admin of the replay pool): $OP"
  say "2. the pool (scripts/solana-replay-init.mjs${YES:+, sending})"
  SOLANA_PERP_NET=devnet CLUSTER_RPC_FILE=$RPC_FILE node scripts/solana-replay-init.mjs --admin "$ADMIN_KEY" --operator "$OP" \
    --admin-to "$OP" --id 2 --symbol REPLAY --name "SPY replay (demo)" --day-secs 300 --idle-secs 86400 --dispute 30 --fee-bps 10 --funding-bps 10 --write-config $YES
  git --no-pager diff --stat -- server/solana-perps.json || true
  if [ -n "$FUND" ]; then
    say "3. $FUND devnet SOL from the admin key to the replay key${YES:+ (sending)}"
    RPC=$(grep -o 'https://[^ ]*' "$RPC_FILE" | head -1); RPC=${RPC:-https://api.devnet.solana.com}
    if [ -n "$YES" ]; then solana transfer -u "$RPC" -k "$ADMIN_KEY" --allow-unfunded-recipient "$OP" "$FUND" 2>&1 | sed "s#$RPC#<rpc>#g"
    else echo "dry run: would send $FUND SOL to $OP"; fi
    solana balance -u "$RPC" "$OP" 2>&1 | sed "s#$RPC#<rpc>#g"
  fi
  [ -n "$FUND" ] || echo "(no --fund: the replay key needs devnet SOL before the job can open a day; 1 SOL lasts the judging)"
  say "next: commit server/solana-perps.json on main, review, run the Solana site deploy, then: $0 start --yes"
  ;;
start)
  node -e 'const c=JSON.parse(require("fs").readFileSync("server/solana-perps.json","utf8")).devnet; if(!(c.replayPools??[]).length){console.error("no replayPools in server/solana-perps.json devnet: run the init phase and deploy first");process.exit(1)}'
  "${SSH[@]}" 'grep -q "\"replayPools\"" ~/apps/sharepot/server/solana-perps.json' || { echo "the web host has no replayPools yet: run the Solana site deploy first"; exit 3; }
  "${SSH[@]}" "$RS"' test -f "$VS/devnet/replay-operator.json"' || { echo "the replay key is missing on the web host: run the init phase"; exit 3; }
  say "4. the replay job and the replay bots in the web host's crontab (lines from deploy/crontab-solana-perp.txt)"
  LINES=$(sed -n '/^# --- demo replay pool/,/^# --- end demo replay pool/p' deploy/crontab-solana-perp.txt | sed -n 's/^#R //p' | sed "s#@VPS_SECRETS@#${VPS_SECRETS//#/\\#}#g")
  [ "$(printf '%s\n' "$LINES" | grep -c 'solana-perp')" = 2 ] || { echo "deploy/crontab-solana-perp.txt has no demo replay pool block"; exit 3; }
  printf '%s\n' "$LINES" | sed -E 's#(KEY_FILE|KEYPAIR|KEYS_DIR)=[^ ]+#\1=<from VPS_SECRETS>#g'
  if "${SSH[@]}" 'crontab -l | grep -qF "server/solana-perp/perp.mjs replay"'; then echo "already in the crontab"
  elif [ -n "$YES" ]; then
    printf '%s\n' "$LINES" | "${SSH[@]}" 'crontab -l > ~/crontab.bak.$(date +%Y%m%d-%H%M%S) && { crontab -l; echo "# SharePot Perp on Solana devnet: the demo replay pool (deploy/crontab-solana-perp.txt)"; cat; } | crontab - && echo added && crontab -l | grep -c "solana-perp"'
  else echo "dry run: would add these two lines"; fi
  say "5. seed: every demo bot enters the replay pool once, on its persona's side"
  SEED="$RS"' cd ~/apps/sharepot && SOLANA_PERP_NET=devnet CLUSTER_RPC=$(cat "$VS/devnet/rpc-url" 2>/dev/null || echo https://api.devnet.solana.com) KEYS_DIR=$VS/bots-solana-perp STATE_FILE=$HOME/bots/solana-perp-replay-state.json FAUCET_KEYPAIR=$VS/devnet/faucet.json BOT_REPLAY=only FORCE=1 flock -n $HOME/locks/solana-perp-bot-replay.lock timeout -k 30 540 node server/solana-perp/bot.mjs 2>&1 | sed -E "s#https?://[^ ]+#<url>#g" | tail -20'
  if [ -n "$YES" ]; then "${SSH[@]}" "$SEED"; else echo "dry run: would run the demo bots once on the replay pool (BOT_REPLAY=only FORCE=1)"; fi
  say "6. checks"
  curl -s "$SITE/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const h=JSON.parse(s);console.log("health replayPools:",JSON.stringify(h.replayPools??null))})'
  curl -s "$SITE/api/days?s=REPLAY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log("replay days:",(j.days??[]).slice(0,4).map(d=>`${d.day}:${["","scheduled","proposed","settled","skipped"][d.state]}`).join(" "),j.error??"")}catch{console.log("no /api/days answer")}})'
  curl -s "$SITE/api/actions/enter/hedge?s=REPLAY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log("blink:",JSON.parse(s).title)}catch{console.log("no blink answer")}})'
  echo "on the web host: the job's log ~/logs/perp-replay-devnet.log (one line per change), the bots' ~/logs/solana-perp-bot-replay.log,"
  echo "today's spend ~/data/perp/solana-devnet/<replay pool>/replay-budget.json (from the key's balance; PERP_REPLAY_DAILY_SOL caps it)"
  ;;
*) sed -n '2,36p' "$0"; exit 2;;
esac
