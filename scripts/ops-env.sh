# Sourced (not run) by the operator and test scripts: this host's paths — the operator folder, the secrets folder, the
# keeper homes, the site's ssh login and key — are not in the repo. They come from the operator's env file, outside the
# repo: ${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env} (deploy/ops-env.md). It holds paths only, never a key or a URL.
#   . "$(dirname "$0")/ops-env.sh"; ops_env SHAREPOT_OPS_DIR SHAREPOT_SECRETS_DIR
# ops_env NAME...: reads the file (once; only when it is this user's own and nobody else can write it) and stops the
# script, saying which name is missing, unless every NAME is set. A name already set in the environment is kept unless
# the file sets it too.
ops_env() {
  local f=${SHAREPOT_OPS_ENV:-/etc/sharepot/ops.env} v
  if [ -z "${SHAREPOT_OPS_ENV_READ:-}" ] && [ -e "$f" ]; then
    if [ -f "$f" ] && [ -O "$f" ] && [ -z "$(find "$f" -maxdepth 0 -perm /022 2>/dev/null)" ]; then
      . "$f"; SHAREPOT_OPS_ENV_READ=1
    else
      echo "$f is not a file of $(id -un)'s own that only it can write: not read" >&2; exit 1
    fi
  fi
  for v in "$@"; do
    [ -n "${!v:-}" ] || { echo "$v is not set: this host's paths come from $f (deploy/ops-env.md)" >&2; exit 1; }
  done
}
