# Sourced by the local-validator scripts (test-perp-local.sh, test-vault-local.sh, solana-perp-e2e.sh,
# solana-vault-e2e.sh). Sets WALLET: the keypair the local validator funds (--mint) and the tests sign with as payer
# and pool admin. Any key works. In order: WALLET=<keypair file> if you set it; on our host, the localnet admin key in
# the operator's secrets folder (SHAREPOT_SECRETS_DIR, from its ops env file, deploy/ops-env.md); otherwise a throwaway
# key made once in target/localnet-wallet.json (git-ignored) and reused. It never holds anything outside a local validator.
if [ -z "${WALLET:-}" ] && [ -n "${SHAREPOT_SECRETS_DIR:-}" ] && [ -f "$SHAREPOT_SECRETS_DIR/localnet-admin.json" ]; then
  WALLET="$SHAREPOT_SECRETS_DIR/localnet-admin.json"
fi
if [ -z "${WALLET:-}" ]; then
  WALLET="$PWD/target/localnet-wallet.json"
  if [ ! -f "$WALLET" ]; then
    mkdir -p "$PWD/target"
    (umask 077; solana-keygen new --no-bip39-passphrase --silent --force -o "$WALLET" >/dev/null)
  fi
fi
[ -f "$WALLET" ] || { echo "WALLET=$WALLET: no such keypair file" >&2; exit 1; }
