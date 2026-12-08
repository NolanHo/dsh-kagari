#!/bin/sh
# Run the whole matrix in one command.
#
#   1. build the fixture bundle (shortened watchdog windows)
#   2. start an isolated shellout controller on this run's own socket
#   3. build/launch the isolated host with the fixture linked and provider keys
#   4. run every case
#   5. tear the host down (the controller is signalled by pid at the end)
#
# The controller is a separate service: `dsh-shellout` and `shell-adopt` only
# exist when its socket answers, and it must be running before the host boots.
set -eu

ROOT="${DSH_E2E_ROOT:-/tmp/dsh-e2e}"
HERE=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$HERE/../../../.." && pwd)
export DSH_E2E_ROOT="$ROOT"

echo "== stop a previous round"
"$HERE/setup-isolated.sh" down || true

echo "== fixture bundle"
"$HERE/setup-isolated.sh" fixture

echo "== isolated shellout controller"
mkdir -p "$ROOT/shellout/bin" "$ROOT/shellout/state"
cp "${DSH_RUNNER_SUP:-$REPO_ROOT/packages/shellout/runner-rs/target/release/dsh-runner-sup}" \
  "$ROOT/shellout/bin/sup"
"${DSH_SHELLOUT_RUNNER:-$REPO_ROOT/packages/shellout/runner-rs/target/release/dsh-shellout-runner}" \
  --socket "$ROOT/shellout/control.sock" \
  --history "$ROOT/shellout/history.sqlite" \
  --state "$ROOT/shellout/state" \
  --cwd "$ROOT/work" --timeout-ms 60000 \
  >"$ROOT/shellout/runner.log" 2>&1 &
CONTROLLER=$!
echo "   controller pid $CONTROLLER"

echo "== host"
# Provider keys stay in the child environment: the secret store injects the
# search key and `gh` prints the GitHub token into a shell variable.
GITHUB_TOKEN="$(gh auth token 2>/dev/null || true)"
export GITHUB_TOKEN
export DSH_E2E_KAGARI="$ROOT/fixture/kagari"
SECRETS_CMD="${DSH_SECRETS_CMD:-${DSH_HOME:-$HOME/.dsh}/skills/secrets/scripts/secrets}"
if [ -x "$SECRETS_CMD" ]; then
  ( "$SECRETS_CMD" run --only BRAVE_API_KEY -- \
      "$HERE/setup-isolated.sh" up >"$ROOT/launch.out" 2>&1 & )
else
  ( "$HERE/setup-isolated.sh" up >"$ROOT/launch.out" 2>&1 & )
fi
for _ in $(seq 1 240); do
  ss -ltn 2>/dev/null | grep -q ':3181 ' && break
  sleep 1
done
ss -ltn 2>/dev/null | grep -q ':3181 ' || { tail -20 "$ROOT/launch.out" >&2; echo "host never listened" >&2; exit 1; }

echo "== matrix"
RC=0
node "$HERE/run-e2e.mjs" --home "$ROOT/home" --out "$ROOT/e2e-report.json" || RC=$?

echo "== teardown"
"$HERE/setup-isolated.sh" down || true
kill "$CONTROLLER" 2>/dev/null || true
exit "$RC"
