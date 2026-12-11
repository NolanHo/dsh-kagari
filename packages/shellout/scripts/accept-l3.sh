#!/usr/bin/env bash
# L3 acceptance: the per-command supervisor over a real ssh target.
#
# Boots the real executor on temporary local roots and a private remote root
# under `/tmp`, then drives `l3-driver.mjs` through scenarios that all use a
# real ssh destination (BatchMode, a throwaway account path):
#
#   short    fast command: exact stdout/stderr/exit
#   long     five lines over five seconds: every line, exit 0
#   cancel   `sleep 30` settled by `supKill` on a second connection in <5s
#   env      v2 environment block delivered to the target command
#   stream   first read returns before settle; the tail settles later
#   tmux     optional (--tmux): tmux carrier run plus session inspection
#   restart  a job outlives the service; durable facts read with remote `sup`
#
# No production path is touched: the remote root must be under
# `/tmp/dsh-l3-<pid>-...`, `~/.dsh` is never referenced, and the socket lives
# in a fresh local temporary directory.
#
# Usage: bash accept-l3.sh --host <ssh-target> [--svc <dsh-shellout-runner>]
#                          [--tmux] [--evidence <dir>]
#
# Exit codes: 0 when every scenario is PASS or an explicit SKIP, 1 on FAIL,
# 2 when the harness cannot run (missing host, node, or binaries).
set -uo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DRIVER="$SCRIPT_DIR/l3-driver.mjs"
HOST=${L3_HOST:-}
SVC=${SVC:-}
SVC_GIVEN=0
if [ -n "$SVC" ]; then SVC_GIVEN=1; fi
WANT_TMUX=${L3_TMUX:-0}
EVIDENCE=

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      if [ "$#" -lt 2 ]; then echo "accept-l3: --host needs a value" >&2; exit 2; fi
      HOST=$2
      shift 2
      ;;
    --host=*)
      HOST=${1#*=}
      shift
      ;;
    --svc)
      if [ "$#" -lt 2 ]; then echo "accept-l3: --svc needs a path" >&2; exit 2; fi
      SVC=$2
      SVC_GIVEN=1
      shift 2
      ;;
    --svc=*)
      SVC=${1#*=}
      SVC_GIVEN=1
      shift
      ;;
    --tmux)
      WANT_TMUX=1
      shift
      ;;
    --evidence)
      if [ "$#" -lt 2 ]; then echo "accept-l3: --evidence needs a path" >&2; exit 2; fi
      EVIDENCE=$2
      shift 2
      ;;
    --evidence=*)
      EVIDENCE=${1#*=}
      shift
      ;;
    -h|--help)
      echo "usage: bash accept-l3.sh --host <ssh-target> [--svc <runner>] [--tmux] [--evidence <dir>]"
      exit 0
      ;;
    *)
      echo "accept-l3: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$HOST" ]; then
  echo "accept-l3: BLOCKED: --host is required (or set L3_HOST)" >&2
  exit 2
fi
case "$HOST" in
  -*)
    echo "accept-l3: BLOCKED: refusing an ssh destination that looks like a flag: $HOST" >&2
    exit 2
    ;;
esac

if [ -z "$SVC" ]; then
  SVC="$SCRIPT_DIR/../runner-rs/target/debug/dsh-shellout-runner"
fi
case "$SVC" in
  /*) ;;
  *) SVC="$PWD/$SVC" ;;
esac
SUP="${SVC%/*}/dsh-runner-sup"

case "$WANT_TMUX" in
  1|true|yes) WANT_TMUX=1 ;;
  0|false|no|"") WANT_TMUX=0 ;;
  *)
    echo "accept-l3: BLOCKED: invalid L3_TMUX value: $WANT_TMUX" >&2
    exit 2
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "accept-l3: BLOCKED: node is not on PATH" >&2
  exit 2
fi

# Build/verify the sibling artifacts in one place so a stale or partial build
# cannot silently shape the run. An explicit `--svc`/`SVC` is trusted as-is
# (the caller may be pointing at a prebuilt artifact); the default debug pair
# is rebuilt first, which is a no-op when it is already current.
if [ "$SVC_GIVEN" -eq 0 ]; then
  CARGO_BIN_DIR="${CARGO_HOME:-$HOME/.cargo}/bin"
  if ! command -v cargo >/dev/null 2>&1 && [ ! -x "$CARGO_BIN_DIR/cargo" ]; then
    echo "accept-l3: BLOCKED: cargo is unavailable and no --svc was given" >&2
    exit 2
  fi
  echo "--- building service and sup artifacts"
  PATH="$CARGO_BIN_DIR:$PATH" cargo build \
    --manifest-path "$SCRIPT_DIR/../runner-rs/Cargo.toml" --bins || {
    echo "accept-l3: BLOCKED: cargo build failed" >&2
    exit 2
  }
fi
if [ ! -x "$SVC" ]; then
  echo "accept-l3: BLOCKED: service binary is not executable: $SVC" >&2
  exit 2
fi
if [ ! -x "$SUP" ]; then
  echo "accept-l3: BLOCKED: sup artifact is missing beside the service: $SUP" >&2
  exit 2
fi

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)
if ! ssh "${SSH_OPTS[@]}" -- "$HOST" true; then
  echo "accept-l3: BLOCKED: BatchMode ssh to $HOST failed" >&2
  exit 2
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/dsh-l3.XXXXXX") || {
  echo "accept-l3: cannot create a temporary root" >&2
  exit 2
}
if [ -z "$EVIDENCE" ]; then
  EVIDENCE=$(mktemp -d "${TMPDIR:-/tmp}/dsh-l3-evidence.XXXXXX") || {
    echo "accept-l3: cannot create an evidence directory" >&2
    rm -rf "$TMP"
    exit 2
  }
else
  mkdir -p "$EVIDENCE" || {
    echo "accept-l3: cannot create evidence directory: $EVIDENCE" >&2
    rm -rf "$TMP"
    exit 2
  }
fi

STATE="$TMP/state"
HISTORY="$TMP/history.sqlite"
SOCKET="$TMP/control.sock"
WORK="$TMP/work"
HOME_DIR="$TMP/home"
SVC_LOG="$TMP/svc.log"
PID_FILE="$TMP/svc.pid"
REMOTE_ROOT="/tmp/dsh-l3-$$-$(date +%s)-$RANDOM"
mkdir -p "$STATE" "$WORK" "$HOME_DIR"
: >"$SVC_LOG"

# Hard guard: the only remote tree this script may create or delete is its own
# private root under /tmp.
case "$REMOTE_ROOT" in
  /tmp/dsh-l3-*) ;;
  *)
    echo "accept-l3: refusing unsafe remote root: $REMOTE_ROOT" >&2
    rm -rf "$TMP"
    exit 2
    ;;
esac
case "$REMOTE_ROOT" in
  */.dsh*)
    echo "accept-l3: refusing production-shaped remote root: $REMOTE_ROOT" >&2
    rm -rf "$TMP"
    exit 2
    ;;
esac

quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Count the service-side ssh invocations for the evidence: a tiny wrapper is
# placed first on the *service's* PATH only. The driver's own direct ssh calls
# are counted separately in its JSON lines.
SSH_LOG="$TMP/ssh.log"
WRAP="$TMP/bin"
REAL_SSH=$(command -v ssh)
: >"$SSH_LOG"
mkdir -p "$WRAP"
cat >"$WRAP/ssh" <<EOF
#!/bin/sh
printf '%s\\n' "\$*" | tr '\\n' ' ' >> "\${SSH_LOG:-/dev/null}"
printf '\\n' >> "\${SSH_LOG:-/dev/null}"
exec "$REAL_SSH" "\$@"
EOF
chmod +x "$WRAP/ssh"

export L3_HOST="$HOST"
export L3_ROOT="$REMOTE_ROOT"

svc_pid=""
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$svc_pid" ]; then
    kill "$svc_pid" 2>/dev/null || true
    wait "$svc_pid" 2>/dev/null || true
  fi
  # The fresh service from the restart scenario is detached; kill it too.
  if [ -s "$PID_FILE" ]; then
    fresh_pid=$(cat "$PID_FILE" 2>/dev/null || true)
    if [ -n "$fresh_pid" ] && [ "$fresh_pid" != "$svc_pid" ]; then
      kill "$fresh_pid" 2>/dev/null || true
    fi
  fi
  ssh "${SSH_OPTS[@]}" -- "$HOST" "rm -rf -- $(quote "$REMOTE_ROOT")" >/dev/null 2>&1 || true
  rm -rf -- "$TMP"
}
trap cleanup EXIT INT TERM

if ! ssh "${SSH_OPTS[@]}" -- "$HOST" "mkdir -p $(quote "$REMOTE_ROOT")"; then
  echo "accept-l3: FAIL: cannot create remote root $REMOTE_ROOT" >&2
  exit 1
fi

{
  echo "host=$HOST"
  echo "svc=$SVC"
  echo "sup=$SUP"
  echo "remote_root=$REMOTE_ROOT"
  echo "local_root=$TMP"
  echo "socket=$SOCKET"
  echo "tmux=$WANT_TMUX"
  echo "real_ssh=$REAL_SSH"
  echo "started=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >"$EVIDENCE/environment.txt"

DSH_HOME="$HOME_DIR" DSH_SHELLOUT_ROOT="$REMOTE_ROOT" SSH_LOG="$SSH_LOG" \
  PATH="$WRAP:$PATH" \
  "$SVC" --socket "$SOCKET" --state "$STATE" --history "$HISTORY" --cwd "$WORK" \
  >>"$SVC_LOG" 2>&1 &
svc_pid=$!

waited=0
while [ ! -S "$SOCKET" ]; do
  if ! kill -0 "$svc_pid" 2>/dev/null; then
    echo "accept-l3: FAIL: service exited before binding $SOCKET" >&2
    cat "$SVC_LOG" >&2
    exit 1
  fi
  if [ "$waited" -ge 200 ]; then
    echo "accept-l3: FAIL: service did not bind $SOCKET within 10s" >&2
    cat "$SVC_LOG" >&2
    exit 1
  fi
  waited=$((waited + 1))
  sleep 0.05
done

results=()
failed=0

# Run one driver scenario, teeing its evidence, and classify the exit code.
# 0 = PASS, 3 = explicit SKIP (tmux only), anything else = FAIL.
run_scenario() {
  scenario=$1
  shift
  echo "--- scenario: $scenario"
  log="$EVIDENCE/$scenario.log"
  calls_before=$(wc -l <"$SSH_LOG" 2>/dev/null | tr -d ' ')
  node "$DRIVER" \
    --socket "$SOCKET" \
    --host "$HOST" \
    --root "$REMOTE_ROOT" \
    --scenario "$scenario" "$@" >"$log" 2>&1
  status=$?
  cat "$log"
  calls_after=$(wc -l <"$SSH_LOG" 2>/dev/null | tr -d ' ')
  echo "ssh calls (service): $((calls_after - calls_before))"
  cp "$SVC_LOG" "$EVIDENCE/svc-$scenario.log" 2>/dev/null || true
  case "$status" in
    0) results+=("PASS $scenario") ;;
    3) results+=("SKIP $scenario") ;;
    *)
      results+=("FAIL $scenario (exit $status)")
      failed=1
      ;;
  esac
  return "$status"
}

run_scenario short
run_scenario long
run_scenario cancel
run_scenario env
run_scenario stream

if [ "$WANT_TMUX" -eq 1 ]; then
  run_scenario tmux
else
  echo "--- scenario: tmux"
  echo "SKIP: --tmux was not requested"
  results+=("SKIP tmux (not requested)")
fi

# Restart: the driver kills the old service and starts a fresh one on the same
# roots; the new pid is recorded in $PID_FILE for cleanup.
echo "--- scenario: restart"
restart_log="$EVIDENCE/restart.log"
node "$DRIVER" \
  --socket "$SOCKET" \
  --host "$HOST" \
  --root "$REMOTE_ROOT" \
  --scenario restart \
  --svc "$SVC" \
  --svc-pid "$svc_pid" \
  --state "$STATE" \
  --history "$HISTORY" \
  --cwd "$WORK" \
  --home "$HOME_DIR" \
  --svc-log "$SVC_LOG" \
  --pid-file "$PID_FILE" >"$restart_log" 2>&1
restart_status=$?
cat "$restart_log"
cp "$SVC_LOG" "$EVIDENCE/svc-restart.log" 2>/dev/null || true
if [ -s "$PID_FILE" ]; then
  fresh_pid=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$fresh_pid" ]; then
    svc_pid=$fresh_pid
  fi
fi
case "$restart_status" in
  0) results+=("PASS restart") ;;
  *)
    results+=("FAIL restart (exit $restart_status)")
    failed=1
    ;;
esac

echo "--- summary"
cp "$SSH_LOG" "$EVIDENCE/ssh.log" 2>/dev/null || true
for line in "${results[@]}"; do
  echo "$line"
done
{
  echo "ssh direct calls: see per-scenario logs (\"sshCalls\")"
  for line in "${results[@]}"; do echo "$line"; done
} >"$EVIDENCE/summary.txt"

if [ "$failed" -ne 0 ]; then
  echo "L3 FAIL (evidence: $EVIDENCE)"
  exit 1
fi
echo "L3 PASS (evidence: $EVIDENCE)"
