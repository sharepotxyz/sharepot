#!/usr/bin/env bash
# The Base demo replay pool end to end on a local anvil chain (scripts/base-replay-local.mjs): a live NVDA pool and the
# demo pool on the same MockStock NVDAc, both deployed with the real deploy script (evm/script/DeployPerp.s.sol; the demo
# pool exactly as the one-click deploy makes it: admin and operator its own replay key, the live pool's treasury, a
# 30-second dispute window, no user lead), the replay job (server/evm/replay.mjs) with its on-demand clock, a wallet
# that enters, sees the close moved to about 5 minutes after its request, the value proposed from the recorded file and
# settled after the window, exits, sees the next close come the same way and withdraws; the site's API on the demo pool
# (health, days, the evidence file's hash against the chain, activity); the daily budget; a key that is not the pool's
# admin refused; the live pool never touched. With PERP_BOT_FILE=<the demo bots' perp-bot.mjs> also the bots' `balance`
# step (DRY_RUN first: it must send nothing). Every key is anvil's public test mnemonic; alerts are off; nothing leaves
# this machine. Own port (BASE_REPLAY_PORT, default 8547) and folder; leaves nothing running. About 2 minutes.
#   bash scripts/base-replay-local.sh
set -euo pipefail
. "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR   # this host's paths (deploy/ops-env.md)
export PATH=$SHAREPOT_OPS_DIR/tools/node22/bin:$HOME/.foundry/bin:$PATH
unset NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE
R=$(cd "$(dirname "$0")/.." && pwd)
[ -d "$R/server/node_modules/viem" ] || { echo "base-replay-local: run (cd server && npm ci) first"; exit 2; }
D=$(mktemp -d); RPC=http://127.0.0.1:${BASE_REPLAY_PORT:-8547}
MN="test test test test test test test test test test test junk"
key() { cast wallet private-key --mnemonic "$MN" --mnemonic-index "$1"; }
K0=$(key 0); A1=$(cast wallet address "$(key 1)"); A2=$(cast wallet address "$(key 2)")
KR=$(key 6); AR=$(cast wallet address "$KR")   # the replay key: the demo pool's admin and operator
printf '%s\n' "$KR" > "$D/replay.key"; printf '%s\n' "$(key 7)" > "$D/other.key"; chmod 600 "$D"/*.key
anvil --timestamp "$(date -d '2026-12-01T12:00:00Z' +%s)" --port "${RPC##*:}" --silent & AP=$!
trap 'kill $AP 2>/dev/null; rm -rf "$D"' EXIT
timeout 15 bash -c "until cast block-number --rpc-url $RPC >/dev/null 2>&1; do sleep 0.2; done"
# the live NVDA pool (its own MockStock NVDAc), then the demo pool on the same token, as deploy-base-replay.sh deploys it
out=$(cd "$R/evm" && OPERATOR=$A1 TREASURY=$A2 forge script script/DeployPerp.s.sol --rpc-url $RPC --private-key "$K0" --broadcast 2>&1)
TOKEN=$(echo "$out" | awk '/MockStock NVDAc/{print $3}'); LIVE=$(echo "$out" | awk '/SharePotPerp 0x/{print $2}')
out=$(cd "$R/evm" && TOKEN=$TOKEN ADMIN=$AR OPERATOR=$AR TREASURY=$A2 DISPUTE_WINDOW_SECS=30 forge script script/DeployPerp.s.sol --rpc-url $RPC --private-key "$K0" --broadcast 2>&1)
DEMO=$(echo "$out" | awk '/SharePotPerp 0x/{print $2}')
[[ "$TOKEN" =~ ^0x[0-9a-fA-F]{40}$ && "$LIVE" =~ ^0x[0-9a-fA-F]{40}$ && "$DEMO" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "deploy failed:"; echo "$out" | tail -20; exit 1; }
cast send "$AR" --value 1ether --private-key "$K0" --rpc-url $RPC >/dev/null   # the replay key's gas, as the deploy funds it
cat > "$D/chains.json" <<JSON
{ "anvil": { "name": "anvil", "chainId": 31337, "rpc": "$RPC", "explorer": "", "test": true, "stocks": [], "perpDemoWallets": [],
  "perps": [ { "symbol": "NVDA", "tokenSymbol": "NVDAc", "pool": "$LIVE", "token": "$TOKEN", "deployBlock": 1 } ],
  "replayPools": [ { "symbol": "REPLAY", "name": "NVDA replay (demo)", "tokenSymbol": "NVDAc", "pool": "$DEMO", "token": "$TOKEN", "deployBlock": 1,
    "replay": { "fixture": "server/fixtures/nvda-replay.json", "daySecs": 300, "idleSecs": 86400 } } ] } }
JSON
export EVM_CHAIN=anvil EVM_CHAINS=$D/chains.json EVM_RPC=$RPC DATA_DIR=$D/data TELEGRAM_CONFIG=/nonexistent NOTIFY_STATE=$D/notify.json NOTIFY_EXEC=
export REP_DIR=$D REP_MN="$MN" REP_TOKEN=$TOKEN REP_LIVE=$LIVE REP_DEMO=$DEMO
cd "$R" && node scripts/base-replay-local.mjs
