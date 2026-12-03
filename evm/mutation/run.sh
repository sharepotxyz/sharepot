#!/usr/bin/env bash
# Mutation pass of the SharePot vaults (evm/mutation/mutations.py): every mutation of a money or guard line must make
# a test fail; every naive-* group must make the named attack tests fail. Works on a scratch copy (the tree is never
# touched); MUTATION_JOBS=2 parallel forge runs at nice 10. Usage: evm/mutation/run.sh [ID ...]
set -euo pipefail
exec python3 -I -B "$(dirname "$0")/run.py" "$@"
