#!/usr/bin/env bash
# Builds the perp program as it was before the 2026-12-03 Pool layout change (commit 79e8200) into
# target/deploy-v1/sharepot_perp.so, the fixture of tests/sharepot-perp-migrate.ts. Skips if it exists.
set -euo pipefail
export PATH=/root/.cargo/bin:/root/.local/share/solana/install/active_release/bin:$PATH
cd "$(dirname "$0")/.."
OUT=target/deploy-v1
[ -f "$OUT/sharepot_perp.so" ] && exit 0
SRC=$(mktemp -d)
trap 'rm -rf "$SRC"' EXIT
git archive 79e8200 Cargo.toml Cargo.lock programs/sharepot-perp | tar -x -C "$SRC"
mkdir -p "$OUT"
CARGO_TARGET_DIR="$PWD/target/v1-build" nice -n 10 cargo build-sbf --manifest-path "$SRC/programs/sharepot-perp/Cargo.toml" \
  --sbf-out-dir "$OUT" -- --offline
rm -f "$OUT/sharepot_perp-keypair.json"
