#!/bin/sh
# Thin POSIX wrapper for setup-runtime.mjs (kept for backwards compatibility).
set -eu
exec node "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/setup-runtime.mjs" "$@"
