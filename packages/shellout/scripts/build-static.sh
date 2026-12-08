#!/usr/bin/env bash
# Build both execution-plane binaries as static musl artifacts.
#
# `dsh-shellout-runner` is the controller service; `dsh-runner-sup` is the tiny
# per-command supervisor pushed to every target.  Both are checked for a missing
# PT_INTERP, because a dynamic build would fail on Alpine and on older distros.
#
# Usage: scripts/build-static.sh [--target x86_64-unknown-linux-musl]
set -euo pipefail

target="${TARGET:-x86_64-unknown-linux-musl}"
if [ "${1:-}" = "--target" ]; then target="${2:?target}"; fi
triple_arch="${target%%-*}"
zig_triple="${triple_arch}-linux-musl"

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"

if ! command -v zig >/dev/null 2>&1; then
  echo "zig is required as the musl C toolchain" >&2
  exit 1
fi

# rustc links its own bundled musl CRT, which collides with the one zig
# provides; let zig own the whole link instead.
# cc-rs wants the lowercase triple with dashes as underscores; cargo wants it
# uppercased. Mixing these up silently falls back to the host compiler.
cc_var="CC_$(printf '%s' "$target" | tr '-' '_')"
upper="$(printf '%s' "$target" | tr '[:lower:]-' '[:upper:]_')"
env \
  ZIG_TARGET="$zig_triple" \
  "${cc_var}=$here/zig-musl-cc.sh" \
  "CARGO_TARGET_${upper}_LINKER=$here/zig-musl-ld.sh" \
  RUSTFLAGS="-C link-self-contained=no" \
  cargo build --release --target "$target" --manifest-path "$repo/runner-rs/Cargo.toml" \
    --bin dsh-shellout-runner --bin dsh-runner-sup

for bin in dsh-shellout-runner dsh-runner-sup; do
  artifact="$repo/runner-rs/target/$target/release/$bin"
  if readelf -l "$artifact" 2>/dev/null | grep -q 'INTERP'; then
    echo "$artifact has a PT_INTERP; refusing a dynamically linked artifact" >&2
    exit 1
  fi
  printf 'built %s (%s bytes)\n' "$artifact" "$(stat -c %s "$artifact")"
done
