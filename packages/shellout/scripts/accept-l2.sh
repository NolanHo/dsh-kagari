#!/usr/bin/env bash
# L2 acceptance for the per-command supervisor (`supRun` / `supKill`).
#
# Boots the real executor on a temporary state root and socket, installs the
# real `dsh-runner-sup` artifact through `stub-ssh.sh` (so every "remote"
# operation is local and no network is used), and drives deterministic
# scenarios from `l2-driver.mjs`:
#
#   old-fmt / install-fail  format negotiation, install failure
#   short / fail / long-kill  exact result, transport error, supKill
#   env / stream / stream-large / raw-bytes  environment, streaming, offsets, base64
#
# Usage: bash accept-l2.sh [--svc <dsh-shellout-runner>]
#        SVC=<path> bash accept-l2.sh
#
# The `dsh-runner-sup` artifact must sit beside the service binary: the service
# resolves it relative to its own executable.
set -uo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
STUB="$SCRIPT_DIR/stub-ssh.sh"
DRIVER="$SCRIPT_DIR/l2-driver.mjs"
SVC=${SVC:-}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --svc)
      if [ "$#" -lt 2 ]; then
        echo "accept-l2: --svc needs a path" >&2
        exit 2
      fi
      SVC=$2
      shift 2
      ;;
    --svc=*)
      SVC=${1#*=}
      shift
      ;;
    -h|--help)
      echo "usage: bash accept-l2.sh [--svc <dsh-shellout-runner>]"
      exit 0
      ;;
    *)
      echo "accept-l2: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
if [ -z "$SVC" ]; then
  SVC="$SCRIPT_DIR/../runner-rs/target/debug/dsh-shellout-runner"
fi
case "$SVC" in
  /*) ;;
  *) SVC="$PWD/$SVC" ;;
esac

SUP="${SVC%/*}/dsh-runner-sup"

if ! command -v node >/dev/null 2>&1; then
  echo "accept-l2: BLOCKED: node is not on PATH" >&2
  exit 2
fi
if [ ! -x "$SVC" ]; then
  echo "accept-l2: BLOCKED: service binary is not built or not executable: $SVC" >&2
  exit 2
fi
if [ ! -x "$SUP" ]; then
  echo "accept-l2: BLOCKED: sup artifact is missing beside the service: $SUP" >&2
  exit 2
fi
if [ ! -x "$STUB" ]; then
  echo "accept-l2: BLOCKED: stub is not executable: $STUB" >&2
  exit 2
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dsh-l2.XXXXXX") || {
  echo "accept-l2: cannot create a temporary root" >&2
  exit 2
}
STATE="$TMP/state"
HISTORY="$TMP/history.sqlite"
SOCKET="$TMP/control.sock"
WORK="$TMP/work"
REMOTE="$TMP/remote"
STUB_LOG="$TMP/ssh.log"
SVC_LOG="$TMP/svc.log"
mkdir -p "$STATE" "$WORK" "$REMOTE" "$TMP/home"
: >"$STUB_LOG"
# The stub is spawned by the service, not by this shell: the log path must be
# in the service's environment.
export STUB_SSH_LOG="$STUB_LOG"

svc_pid=""
cleanup() {
  if [ -n "$svc_pid" ]; then
    kill "$svc_pid" 2>/dev/null || true
    wait "$svc_pid" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

DSH_HOME="$TMP/home" DSH_SHELLOUT_ROOT="$REMOTE" \
  "$SVC" --socket "$SOCKET" --state "$STATE" --history "$HISTORY" --cwd "$WORK" \
  >"$SVC_LOG" 2>&1 &
svc_pid=$!

waited=0
while [ ! -S "$SOCKET" ]; do
  if ! kill -0 "$svc_pid" 2>/dev/null; then
    echo "accept-l2: FAIL: service exited before binding $SOCKET" >&2
    cat "$SVC_LOG" >&2
    exit 1
  fi
  if [ "$waited" -ge 200 ]; then
    echo "accept-l2: FAIL: service did not bind $SOCKET within 10s" >&2
    cat "$SVC_LOG" >&2
    exit 1
  fi
  waited=$((waited + 1))
  sleep 0.05
done

run_scenario() {
  scenario=$1
  echo "--- scenario: $scenario"
  if ! STUB_SSH_LOG="$STUB_LOG" node "$DRIVER" \
    --socket "$SOCKET" \
    --host-root "$REMOTE" \
    --stub-ssh "$STUB" \
    --log "$STUB_LOG" \
    --scenario "$scenario"; then
    echo "accept-l2: FAIL: scenario $scenario" >&2
    echo "--- service log ---" >&2
    cat "$SVC_LOG" >&2
    echo "--- stub ssh log ($(wc -l <"$STUB_LOG" | tr -d ' ') calls) ---" >&2
    cat "$STUB_LOG" >&2
    exit 1
  fi
}

# old-fmt must run before the service caches a verified installation for the
# host root; it proves ensure replaces a fmt=1 helper.
run_scenario old-fmt
run_scenario short
run_scenario fail
run_scenario long-kill
run_scenario env
run_scenario stream
run_scenario concurrent-control
run_scenario stream-large
run_scenario raw-bytes
run_scenario install-fail

echo "ssh invocation log ($(wc -l <"$STUB_LOG" | tr -d ' ') calls):"
cat "$STUB_LOG"
echo "L2 PASS"
