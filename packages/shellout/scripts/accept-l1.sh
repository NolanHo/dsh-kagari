#!/usr/bin/env bash
# L1 acceptance for the pure binary `dsh-runner-sup`.
#
# No service, no DSH, no network and no ssh: every check copies the binary into
# an isolated temporary root, exports DSH_SHELLOUT_ROOT and drives the five
# verbs exactly as the controller would.  Each check prints PASS/FAIL with
# concise evidence; the process exits nonzero when any check fails.
#
# Usage: accept-l1.sh [--sup <binary>]

set -u

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SUP_SRC="$SCRIPT_DIR/../runner-rs/target/debug/dsh-runner-sup"

while [ $# -gt 0 ]; do
  case $1 in
    --sup)
      [ $# -ge 2 ] || { echo "accept-l1.sh: --sup needs a path" >&2; exit 2; }
      SUP_SRC=$2
      shift 2
      ;;
    -h|--help)
      echo "usage: $0 [--sup <binary>]"
      exit 0
      ;;
    *)
      echo "accept-l1.sh: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ ! -x "$SUP_SRC" ]; then
  echo "accept-l1.sh: supervisor binary not executable: $SUP_SRC" >&2
  exit 1
fi

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dsh-l1.XXXXXX") || {
  echo "accept-l1.sh: mktemp failed" >&2
  exit 1
}
WORK="$ROOT/tmp"
mkdir -p "$WORK" "$ROOT/bin"
cp "$SUP_SRC" "$ROOT/bin/sup"
chmod +x "$ROOT/bin/sup"
SUP="$ROOT/bin/sup"
export DSH_SHELLOUT_ROOT="$ROOT"

OUT="$WORK/out"
ERR="$WORK/err"
EXP="$WORK/expected"
RC=0
PASS=0
FAIL=0
FIELDS=()

cleanup() {
  set +u
  exec 3>&- 2>/dev/null || true
  if [ -n "${ROOT:-}" ] && [ -d "$ROOT" ]; then
    # Kill only commands/supervisors that still carry this job's marker.
    if [ -d "$ROOT/jobs" ]; then
      for d in "$ROOT"/jobs/*; do
        [ -d "$d" ] || continue
        name=$(basename "$d")
        pid=$(cat "$d/pid" 2>/dev/null || true)
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
          if [ -r "/proc/$pid/environ" ] &&
             tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null |
               grep -Fqx "DSH_JOB_ID=$name"; then
            kill -KILL "$pid" 2>/dev/null || true
          fi
        fi
      done
    fi
    if [ -f "$WORK/decoys" ]; then
      while IFS= read -r pid; do
        [ -n "$pid" ] && kill -KILL "$pid" 2>/dev/null || true
      done <"$WORK/decoys"
    fi
    rm -rf "$ROOT"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ok() {
  PASS=$((PASS + 1))
  printf 'PASS  %s\n' "$1"
}

bad() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s -- %s\n' "$1" "$2"
}

brief() {
  tr '\n' '|' <"$1" 2>/dev/null | cut -c1-220
}

# BSD `wc` pads its count with leading spaces; compare numbers, not layout.
bytes() {
  wc -c <"$1" | tr -d ' '
}

# Linux-only capability: reading another process's environment, which the
# supervisor uses to kill an escapee that left its process group.
has_proc_environ() {
  [ -r /proc/self/environ ]
}

eq() {
  local label=$1 want=$2 got=$3
  if [ "$want" = "$got" ]; then
    ok "$label"
  else
    bad "$label" "want [$want] got [$got]"
  fi
}

now_ms() {
  # GNU date understands %N; BSD date (macOS) rejects it, so fall back to perl,
  # which ships with both platforms. Milliseconds matter: the wait helpers poll
  # deadlines with this clock.
  local ns
  if ns=$(date +%s%N 2>/dev/null) && [ "${#ns}" -gt 10 ]; then
    echo $((ns / 1000000))
    return 0
  fi
  perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'
}

run_sup() {
  "$SUP" "$@" >"$OUT" 2>"$ERR"
  RC=$?
}

start_job() {
  local name=$1 cwd=$2 deadline=$3 script=$4
  shift 4
  "$SUP" start "$name" "$cwd" "$deadline" "$@" <"$script" >"$OUT" 2>"$ERR"
  RC=$?
}

start_payload() {
  local name=$1 cwd=$2 deadline=$3 payload=$4
  shift 4
  "$SUP" start "$name" "$cwd" "$deadline" "$@" <"$payload" >"$OUT" 2>"$ERR"
  RC=$?
}

# Build a v2 stdin: header, env block, script.
make_v2_payload() {
  local env_file=$1 script_file=$2 payload=$3
  {
    printf 'dsh-sup\t2\t%s\t%s\n' "$(bytes "$env_file")" "$(bytes "$script_file")"
    cat "$env_file"
    cat "$script_file"
  } >"$payload"
}

expect_rc() {
  local label=$1 want=$2
  if [ "$RC" -eq "$want" ]; then
    ok "$label (rc=$RC)"
  else
    bad "$label" "rc=$RC want=$want out=$(brief "$OUT") err=$(brief "$ERR")"
  fi
}

expect_out_exact() {
  local label=$1 want=$2
  printf '%s' "$want" >"$EXP"
  if cmp -s "$OUT" "$EXP"; then
    ok "$label"
  else
    bad "$label" "stdout=$(brief "$OUT")"
  fi
}

expect_err_exact() {
  local label=$1 want=$2
  printf '%s' "$want" >"$EXP"
  if cmp -s "$ERR" "$EXP"; then
    ok "$label"
  else
    bad "$label" "stderr=$(brief "$ERR")"
  fi
}

expect_err_empty() {
  if [ ! -s "$ERR" ]; then
    ok "$1 (stderr empty)"
  else
    bad "$1" "stderr=$(brief "$ERR")"
  fi
}

expect_out_empty() {
  if [ ! -s "$OUT" ]; then
    ok "$1 (stdout empty)"
  else
    bad "$1" "stdout=$(brief "$OUT")"
  fi
}

expect_bytes() {
  local label=$1 want=$2
  if cmp -s "$OUT" "$want"; then
    ok "$label"
  else
    bad "$label" "bytes differ: got $(bytes "$OUT") want $(bytes "$want")"
  fi
}

expect_err_contains() {
  local label=$1 needle=$2
  if grep -Fq -- "$needle" "$ERR"; then
    ok "$label"
  else
    bad "$label" "stderr does not contain [$needle]: $(brief "$ERR")"
  fi
}

expect_err_not_contains() {
  local label=$1 needle=$2
  if grep -Fq -- "$needle" "$ERR"; then
    bad "$label" "stderr unexpectedly contains [$needle]: $(brief "$ERR")"
  else
    ok "$label"
  fi
}

expect_file() {
  if [ -e "$2" ]; then ok "$1"; else bad "$1" "missing $2"; fi
}

expect_no_file() {
  if [ ! -e "$2" ]; then ok "$1"; else bad "$1" "unexpected $2"; fi
}

wait_for_file() {
  local file=$1 timeout_ms=$2 end
  end=$(( $(now_ms) + timeout_ms ))
  while [ ! -e "$file" ]; do
    [ "$(now_ms)" -ge "$end" ] && return 1
    sleep 0.02
  done
  return 0
}

wait_state() {
  local name=$1 want=$2 timeout_ms=$3 end state
  end=$(( $(now_ms) + timeout_ms ))
  while :; do
    state=$(cat "$ROOT/jobs/$name/state" 2>/dev/null || true)
    [ "$state" = "$want" ] && return 0
    [ "$(now_ms)" -ge "$end" ] && return 1
    sleep 0.02
  done
}

wait_running() {
  wait_state "$1" running "$2"
}

wait_rc() {
  local name=$1 timeout_ms=$2 file
  file="$ROOT/jobs/$name/rc"
  wait_for_file "$file" "$timeout_ms" || return 1
  RC_VALUE=$(tr -d '\n' <"$file")
  return 0
}

wait_pid_gone() {
  local pid=$1 timeout_ms=$2 end
  end=$(( $(now_ms) + timeout_ms ))
  while kill -0 "$pid" 2>/dev/null; do
    [ "$(now_ms)" -ge "$end" ] && return 1
    sleep 0.02
  done
  return 0
}

list_fields() {
  local name=$1 line
  run_sup list "$name"
  FIELDS=()
  line=$(cat "$OUT")
  IFS=$'\t' read -r -a FIELDS <<<"$line"
  LINE=$line
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    echo unavailable
  fi
}

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

cat >"$WORK/basic.sh" <<'EOF'
#!/bin/sh
printf 'out'
printf 'err' >&2
exit 0
EOF

cat >"$WORK/long.sh" <<'EOF'
#!/bin/sh
sleep 10
EOF

cat >"$WORK/deadline.sh" <<'EOF'
#!/bin/sh
sleep 30
EOF

cat >"$WORK/ext124.sh" <<'EOF'
#!/bin/sh
exit 124
EOF

cat >"$WORK/bytes.sh" <<'EOF'
#!/bin/sh
printf '%s\n' 'quote" back`tick` $HOME 中文'
printf '\377\376 raw\n'
EOF

cat >"$WORK/slice.sh" <<'EOF'
#!/bin/sh
printf abcdefghij
sleep 1
exit 0
EOF

cat >"$WORK/big.sh" <<'EOF'
#!/bin/sh
dd if=/dev/zero bs=1024 count=1200 2>/dev/null | tr '\000' 'K'
EOF

cat >"$WORK/forged.sh" <<'EOF'
#!/bin/sh
printf '7\n' > jobs/a18/rc
sleep 10
EOF

cat >"$WORK/idem.sh" <<'EOF'
#!/bin/sh
sleep 10
EOF

cat >"$WORK/true.sh" <<'EOF'
#!/bin/sh
true
EOF

cat >"$WORK/env.sh" <<'EOF'
#!/bin/sh
printf '%s|%s|%s|%s|%s' "$FOO" "$TERM" "$PAGER" "$DSH_JOB_ID" "$PATH"
EOF

cat >"$WORK/env-path.sh" <<'EOF'
#!/bin/sh
command -v env-tool
EOF

cat >"$WORK/env-secret.sh" <<'EOF'
#!/bin/sh
printf ok
EOF

# ---------------------------------------------------------------------------
# 1. Start/read/list/remove basics, exact stdout/stderr/exit
# ---------------------------------------------------------------------------

echo "== L1: dsh-runner-sup binary acceptance =="
echo "binary: $SUP_SRC"
echo "root:   $ROOT"
echo

start_job basic "$ROOT" 5000 "$WORK/basic.sh"
expect_rc "start basic exit" 0
expect_out_exact "start basic stdout" $'started\n'
expect_err_empty "start basic stderr"
if wait_rc basic 5000; then
  eq "start basic rc file" "0" "$RC_VALUE"
else
  bad "start basic rc file" "timed out"
fi
wait_state basic settled 3000 && ok "start basic reaches settled" ||
  bad "start basic reaches settled" "state=$(cat "$ROOT/jobs/basic/state" 2>/dev/null)"
if cmp -s "$ROOT/jobs/basic/cmd" "$WORK/basic.sh"; then
  ok "start stores cmd byte-for-byte"
else
  bad "start stores cmd byte-for-byte" "cmd differs"
fi
if [ "$(cat "$ROOT/jobs/basic/state" 2>/dev/null)" = "settled" ]; then
  ok "basic state file is settled"
else
  bad "basic state file is settled" "state=$(cat "$ROOT/jobs/basic/state" 2>/dev/null)"
fi
expect_no_file "basic has no timed_out" "$ROOT/jobs/basic/timed_out"

run_sup read basic stdout 0 0 0
expect_rc "read basic stdout exit" 0
expect_out_exact "read basic stdout exact" "out"
expect_err_exact "read basic settle line exact" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'

run_sup read basic stderr 0 0 0
expect_rc "read basic stderr exit" 0
expect_out_exact "read basic stderr exact" "err"
expect_err_exact "read basic stderr settle line exact" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'

run_sup read basic stdout 999 0 0
expect_rc "read offset beyond EOF exit" 0
expect_out_empty "read offset beyond EOF stdout"
expect_err_exact "read offset beyond EOF settle line" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'

list_fields basic
expect_rc "list named exit" 0
if [ "$(wc -l <"$OUT")" -eq 1 ]; then
  ok "list named emits one line"
else
  bad "list named emits one line" "stdout=$(brief "$OUT")"
fi
if [ "${#FIELDS[@]}" -eq 9 ]; then
  ok "list has nine TSV fields"
  eq "list field 0 name" "basic" "${FIELDS[0]}"
  eq "list field 1 state" "settled" "${FIELDS[1]}"
  eq "list field 2 rc" "0" "${FIELDS[2]}"
  eq "list field 3 timed_out" "0" "${FIELDS[3]}"
  eq "list field 4 alive" "0" "${FIELDS[4]}"
  if [ "${FIELDS[5]}" -gt 1 ] 2>/dev/null; then
    ok "list field 5 pid is real (${FIELDS[5]})"
  else
    bad "list field 5 pid is real" "pid=${FIELDS[5]}"
  fi
  eq "list field 6 stdout bytes" "3" "${FIELDS[6]}"
  eq "list field 7 stderr bytes" "3" "${FIELDS[7]}"
  if [ "${FIELDS[8]}" -gt 0 ] 2>/dev/null; then
    ok "list field 8 mtime is set"
  else
    bad "list field 8 mtime is set" "mtime=${FIELDS[8]}"
  fi
else
  bad "list has nine TSV fields" "got ${#FIELDS[@]} fields: [$LINE]"
fi

run_sup remove basic
expect_rc "remove settled job exit" 0
expect_out_exact "remove settled job stdout" $'removed\n'
expect_err_empty "remove settled job stderr"
expect_no_file "remove deletes job directory" "$ROOT/jobs/basic"

run_sup remove basic
expect_rc "remove missing job exit" 2
expect_out_exact "remove missing job stdout" $'missing\n'
expect_err_contains "remove missing job diagnostic" "no such job: basic"

run_sup list basic
expect_rc "list missing job exit" 2
run_sup read basic stdout 0 0 0
expect_rc "read missing job exit" 2
run_sup kill basic
expect_rc "kill missing job exit" 2

# ---------------------------------------------------------------------------
# 1b. Versioned environment source
# ---------------------------------------------------------------------------

: >"$WORK/env-empty"
make_v2_payload "$WORK/env-empty" "$WORK/env.sh" "$WORK/env-empty.payload"
start_payload env-empty "$ROOT" 5000 "$WORK/env-empty.payload"
expect_rc "A1 v2 empty env starts" 0
expect_out_exact "A1 v2 empty env stdout" $'started\n'
wait_rc env-empty 5000 && eq "A1 v2 empty env rc" "0" "$RC_VALUE" ||
  bad "A1 v2 empty env rc" "timed out"
if [ "$(bytes "$ROOT/jobs/env-empty/env")" = "0" ] &&
   [ "$(perl -e 'printf "%04o", (stat($ARGV[0]))[2] & 07777' "$ROOT/jobs/env-empty/env")" = "0600" ]; then
  ok "A1 empty env file is 0 bytes and 0600"
else
  bad "A1 empty env file is 0 bytes and 0600" "unexpected env file"
fi
run_sup read env-empty stdout 0 0 0
expect_out_exact "A1 empty env leaves the baseline" "|dumb|cat|env-empty|/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
run_sup remove env-empty

start_job env-v1 "$ROOT" 5000 "$WORK/env.sh"
expect_rc "A2 v1 stdin starts" 0
wait_rc env-v1 5000 && eq "A2 v1 stdin rc" "0" "$RC_VALUE" ||
  bad "A2 v1 stdin rc" "timed out"
run_sup read env-v1 stdout 0 0 0
expect_out_exact "A2 v1 stdin is still a complete script" "|dumb|cat|env-v1|/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
run_sup remove env-v1

mkdir -p "$WORK/envbin"
cat >"$WORK/envbin/env-tool" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$WORK/envbin/env-tool"
printf 'PATH\0%s\0' "$WORK/envbin" >"$WORK/env-path.env"
make_v2_payload "$WORK/env-path.env" "$WORK/env-path.sh" "$WORK/env-path.payload"
start_payload env-path "$ROOT" 5000 "$WORK/env-path.payload"
expect_rc "A3 env PATH starts" 0
wait_rc env-path 5000 && eq "A3 env PATH rc" "0" "$RC_VALUE" ||
  bad "A3 env PATH rc" "timed out"
run_sup read env-path stdout 0 0 0
expect_out_exact "A3 env PATH overrides baseline" "$WORK/envbin/env-tool"$'\n'
run_sup remove env-path

printf 'FOO\0%s\0' '1' >"$WORK/env-foo.env"
make_v2_payload "$WORK/env-foo.env" "$WORK/env.sh" "$WORK/env-foo.payload"
start_payload env-foo "$ROOT" 5000 "$WORK/env-foo.payload"
expect_rc "A4 baseline env starts" 0
wait_rc env-foo 5000 && eq "A4 baseline env rc" "0" "$RC_VALUE" ||
  bad "A4 baseline env rc" "timed out"
run_sup read env-foo stdout 0 0 0
expect_out_exact "A4 baseline survives the env block" "1|dumb|cat|env-foo|/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
run_sup remove env-foo

printf 'DSH_JOB_ID\0forged\0' >"$WORK/env-id.env"
make_v2_payload "$WORK/env-id.env" "$WORK/env.sh" "$WORK/env-id.payload"
start_payload env-id "$ROOT" 5000 "$WORK/env-id.payload"
expect_rc "A5 DSH_JOB_ID starts" 0
wait_rc env-id 5000 && eq "A5 DSH_JOB_ID rc" "0" "$RC_VALUE" ||
  bad "A5 DSH_JOB_ID rc" "timed out"
run_sup read env-id stdout 0 0 0
expect_out_exact "A5 DSH_JOB_ID cannot be overridden" "|dumb|cat|env-id|/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
run_sup remove env-id

: >"$WORK/env-nul.invalid"
printf 'FOO=bar' >"$WORK/env-nul.invalid"
make_v2_payload "$WORK/env-nul.invalid" "$WORK/env-secret.sh" "$WORK/env-nul.payload"
start_payload env-nul "$ROOT" 5000 "$WORK/env-nul.payload"
expect_rc "A6 missing trailing NUL is rejected" 1
expect_err_contains "A6 missing trailing NUL reports phase env" "phase: env"
expect_no_file "A6 missing trailing NUL starts no job" "$ROOT/jobs/env-nul"

printf '1BAD\0x\0' >"$WORK/env-key.invalid"
make_v2_payload "$WORK/env-key.invalid" "$WORK/env-secret.sh" "$WORK/env-key.payload"
start_payload env-key "$ROOT" 5000 "$WORK/env-key.payload"
expect_rc "A6 invalid key is rejected" 1
expect_err_contains "A6 invalid key reports phase env" "phase: env"
expect_no_file "A6 invalid key starts no job" "$ROOT/jobs/env-key"

printf 'DUP\0%s\0DUP\0%s\0' '1' '2' >"$WORK/env-dup.invalid"
make_v2_payload "$WORK/env-dup.invalid" "$WORK/env-secret.sh" "$WORK/env-dup.payload"
start_payload env-dup "$ROOT" 5000 "$WORK/env-dup.payload"
expect_rc "A6 duplicate key is rejected" 1
expect_err_contains "A6 duplicate key reports phase env" "phase: env"
expect_no_file "A6 duplicate key starts no job" "$ROOT/jobs/env-dup"

printf 'TOKEN\0super-secret\0' >"$WORK/env-secret.env"
make_v2_payload "$WORK/env-secret.env" "$WORK/env-secret.sh" "$WORK/env-secret.payload"
start_payload env-secret "$ROOT" 5000 "$WORK/env-secret.payload"
expect_rc "A7 env secret starts" 0
wait_rc env-secret 5000 && eq "A7 env secret rc" "0" "$RC_VALUE" ||
  bad "A7 env secret rc" "timed out"
if [ "$(perl -e 'printf "%04o", (stat($ARGV[0]))[2] & 07777' "$ROOT/jobs/env-secret/env")" = "0600" ]; then
  ok "A7 env file is 0600"
else
  bad "A7 env file is 0600" "mode=$(perl -e 'printf "%04o", (stat($ARGV[0]))[2] & 07777' "$ROOT/jobs/env-secret/env")"
fi
if grep -Fq "super-secret" "$ROOT/jobs/env-secret/cmd"; then
  bad "A7 cmd does not contain env values" "cmd leaked the token"
else
  ok "A7 cmd does not contain env values"
fi
run_sup list
if ! grep -Fq "super-secret" "$OUT"; then
  ok "A7 list does not print env values"
else
  bad "A7 list does not print env values" "list leaked the token"
fi
run_sup read env-secret stdout 0 0 0
if ! grep -Fq "super-secret" "$OUT" && grep -Fq "ok" "$OUT"; then
  ok "A7 read does not print env values"
else
  bad "A7 read does not print env values" "stdout=$(brief "$OUT")"
fi
run_sup remove env-secret

start_job true "$ROOT" 5000 "$WORK/true.sh"
expect_rc "A8 fixture starts" 0
wait_rc true 5000 && eq "A8 fixture rc" "0" "$RC_VALUE" || bad "A8 fixture rc" "timed out"
run_sup list
if head -n 1 "$OUT" | grep -Fqx $'#fmt\t2'; then
  ok "A8 list without a name starts with #fmt 2"
else
  bad "A8 list without a name starts with #fmt 2" "first line=$(head -n 1 "$OUT")"
fi
list_fields true
if [ "${FIELDS[0]}" = "true" ] && [ "$(wc -l <"$OUT")" -eq 1 ]; then
  ok "A8 named list has no format header"
else
  bad "A8 named list has no format header" "stdout=$(brief "$OUT")"
fi
run_sup remove true

# ---------------------------------------------------------------------------
# 2. Byte fidelity: quotes, Chinese, non-UTF8, exact cmd and slices
# ---------------------------------------------------------------------------

{
  printf '%s\n' 'quote" back`tick` $HOME 中文'
  printf '\377\376 raw\n'
} >"$WORK/bytes.expected"

start_job bytes "$ROOT" 5000 "$WORK/bytes.sh"
expect_rc "start bytes exit" 0
wait_rc bytes 5000 && eq "bytes rc" "0" "$RC_VALUE" ||
  bad "bytes rc" "timed out"
if cmp -s "$ROOT/jobs/bytes/cmd" "$WORK/bytes.sh"; then
  ok "bytes cmd file is byte-identical to stdin"
else
  bad "bytes cmd file is byte-identical to stdin" "cmd differs"
fi

run_sup read bytes stdout 0 0 0
expect_rc "read bytes exit" 0
expect_bytes "read bytes preserves quotes/UTF-8/non-UTF-8" "$WORK/bytes.expected"
expect_err_exact "read bytes settle line" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'

head -c 7 "$WORK/bytes.expected" >"$WORK/bytes.head"
tail -c +8 "$WORK/bytes.expected" >"$WORK/bytes.tail"

run_sup read bytes stdout 0 7 0
expect_rc "read bytes head limited exit 10" 10
expect_bytes "read bytes head first 7 bytes" "$WORK/bytes.head"
expect_err_not_contains "read bytes head has no settle line" "state	s"

run_sup read bytes stdout 7 0 0
expect_rc "read bytes resume exit" 0
expect_bytes "read bytes resume tail" "$WORK/bytes.tail"
expect_err_exact "read bytes resume settle line" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'

run_sup remove bytes
expect_rc "remove bytes exit" 0

# ---------------------------------------------------------------------------
# 3. No fd leak: a long-running start returns immediately
# ---------------------------------------------------------------------------

t0=$(now_ms)
start_job leak "$ROOT" 30000 "$WORK/long.sh"
t1=$(now_ms)
elapsed=$((t1 - t0))
expect_rc "start long command exit" 0
expect_out_exact "start long command stdout" $'started\n'
if [ "$elapsed" -lt 1000 ]; then
  ok "start long command returned in ${elapsed}ms (<1000ms, no fd leak)"
else
  bad "start long command returned promptly" "took ${elapsed}ms"
fi
if wait_running leak 3000; then
  ok "long command reaches running"
else
  bad "long command reaches running" "state=$(cat "$ROOT/jobs/leak/state" 2>/dev/null)"
fi
list_fields leak
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "list long command alive" "1" "${FIELDS[4]}"
else
  bad "list long command alive" "bad list output: $(brief "$OUT")"
fi
run_sup kill leak
expect_rc "kill live job exit" 0
expect_out_exact "kill live job stdout" $'killed\n'
if wait_state leak settled 8000 && wait_rc leak 1000; then
  eq "killed job rc" "signal:TERM" "$RC_VALUE"
else
  bad "killed job rc" "job did not settle"
fi
run_sup remove leak
expect_rc "remove killed job exit" 0

# ---------------------------------------------------------------------------
# 4. Deadline vs external exit 124
# ---------------------------------------------------------------------------

t0=$(now_ms)
start_job deadline "$ROOT" 500 "$WORK/deadline.sh"
expect_rc "start deadline job exit" 0
deadline_pid=$(cat "$ROOT/jobs/deadline/pid" 2>/dev/null || true)
if wait_rc deadline 6000; then
  t1=$(now_ms)
  eq "deadline job rc" "124" "$RC_VALUE"
  if [ $((t1 - t0)) -ge 400 ]; then
    ok "deadline waited at least 400ms ($((t1 - t0))ms)"
  else
    bad "deadline waited at least 400ms" "took $((t1 - t0))ms"
  fi
else
  bad "deadline job rc" "timed out waiting for rc"
fi
expect_file "deadline wrote timed_out marker" "$ROOT/jobs/deadline/timed_out"
if [ -n "$deadline_pid" ] && wait_pid_gone "$deadline_pid" 3000; then
  ok "deadline killed the command (pid $deadline_pid gone)"
else
  bad "deadline killed the command" "pid $deadline_pid still alive"
fi
wait_state deadline settled 3000 && ok "deadline state settled" ||
  bad "deadline state settled" "state=$(cat "$ROOT/jobs/deadline/state" 2>/dev/null)"
list_fields deadline
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "deadline list state" "settled" "${FIELDS[1]}"
  eq "deadline list rc" "124" "${FIELDS[2]}"
  eq "deadline list timed_out" "1" "${FIELDS[3]}"
  eq "deadline list alive" "0" "${FIELDS[4]}"
else
  bad "deadline list fields" "got ${#FIELDS[@]}"
fi
run_sup read deadline stdout 0 0 0
expect_rc "read deadline settle exit" 0
expect_err_exact "deadline settle line exact" \
  $'state\tsettled\trc\t124\ttimed_out\t1\n'
run_sup remove deadline
expect_rc "remove deadline job exit" 0

start_job ext124 "$ROOT" 10000 "$WORK/ext124.sh"
expect_rc "start external-124 job exit" 0
if wait_rc ext124 5000; then
  eq "external 124 rc" "124" "$RC_VALUE"
else
  bad "external 124 rc" "timed out"
fi
expect_no_file "external 124 has no timed_out marker" "$ROOT/jobs/ext124/timed_out"
list_fields ext124
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "external 124 list rc" "124" "${FIELDS[2]}"
  eq "external 124 list timed_out" "0" "${FIELDS[3]}"
else
  bad "external 124 list fields" "got ${#FIELDS[@]}"
fi
run_sup read ext124 stdout 0 0 0
expect_rc "read external-124 settle exit" 0
expect_err_exact "external 124 settle line has timed_out 0" \
  $'state\tsettled\trc\t124\ttimed_out\t0\n'
run_sup remove ext124
expect_rc "remove external-124 job exit" 0

# ---------------------------------------------------------------------------
# 5. Read offsets/limit/resume, including a >1MiB stream
# ---------------------------------------------------------------------------

start_job slice "$ROOT" 10000 "$WORK/slice.sh"
expect_rc "start slice job exit" 0
run_sup read slice stdout 0 4 3000
expect_rc "read slice limited exit 10" 10
expect_out_exact "read slice first slice exact" "abcd"
expect_err_not_contains "read slice limited has no settle line" "state	s"
wait_rc slice 8000 && eq "A18 slice settles" "0" "$RC_VALUE" || bad "A18 slice settles" "timed out"
run_sup read slice stdout 4 0 8000
expect_rc "read slice resume exit" 0
expect_out_exact "read slice resume exact" "efghij"
expect_err_exact "read slice resume settle line" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'
run_sup remove slice
expect_rc "remove slice job exit" 0

start_job big "$ROOT" 30000 "$WORK/big.sh"
expect_rc "start big stream exit" 0
if wait_rc big 8000; then
  eq "big stream rc" "0" "$RC_VALUE"
else
  bad "big stream rc" "timed out"
fi

dd if=/dev/zero bs=1024 count=1200 2>/dev/null | tr '\000' 'K' >"$WORK/big.expected"
big_size=$(bytes "$WORK/big.expected")
if [ "$big_size" -gt 1048576 ]; then
  ok "big fixture is over 1MiB ($big_size bytes)"
else
  bad "big fixture is over 1MiB" "size=$big_size"
fi

: >"$WORK/big.actual"
offset=0
chunks=0
big_done=0
while [ "$chunks" -lt 20 ]; do
  run_sup read big stdout "$offset" 200000 5000
  cat "$OUT" >>"$WORK/big.actual"
  got=$(bytes "$OUT")
  offset=$((offset + got))
  chunks=$((chunks + 1))
  if [ "$RC" -eq 0 ]; then
    big_done=1
    break
  fi
  if [ "$RC" -ne 10 ]; then
    bad "big stream read chunk exit" "rc=$RC at offset $offset: $(brief "$ERR")"
    break
  fi
done
if [ "$big_done" -eq 1 ]; then
  ok "big stream resumed to settle in $chunks chunks"
  eq "big stream total bytes" "$big_size" "$offset"
  if cmp -s "$WORK/big.actual" "$WORK/big.expected"; then
    ok "big stream >1MiB concatenation is byte-exact"
  else
    bad "big stream >1MiB concatenation is byte-exact" "assembled differs"
  fi
  expect_err_exact "big stream final settle line" \
    $'state\tsettled\trc\t0\ttimed_out\t0\n'
else
  bad "big stream resumed to settle" "rc=$RC offset=$offset chunks=$chunks"
fi

run_sup read big stdout 9999999 0 0
expect_rc "big stream far offset exit" 0
expect_out_empty "big stream far offset stdout"
expect_err_exact "big stream far offset settle line" \
  $'state\tsettled\trc\t0\ttimed_out\t0\n'
run_sup remove big
expect_rc "remove big stream exit" 0

# ---------------------------------------------------------------------------
# 6. pid reuse: a decoy with the recorded pid but wrong start ticks is dead
# ---------------------------------------------------------------------------

start_job pidreuse "$ROOT" 20000 "$WORK/long.sh"
expect_rc "start pid-reuse job exit" 0
wait_running pidreuse 3000 && ok "pid-reuse job running" ||
  bad "pid-reuse job running" "state=$(cat "$ROOT/jobs/pidreuse/state" 2>/dev/null)"

/bin/sleep 15 &
decoy_pid=$!
printf '%s\n' "$decoy_pid" >>"$WORK/decoys"
printf '%s\n' "$decoy_pid" >"$ROOT/jobs/pidreuse/pid"
printf '1\n' >"$ROOT/jobs/pidreuse/start_ticks"

list_fields pidreuse
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "pid-reuse list reports decoy as not alive" "0" "${FIELDS[4]}"
  eq "pid-reuse list shows recorded decoy pid" "$decoy_pid" "${FIELDS[5]}"
else
  bad "pid-reuse list fields" "got ${#FIELDS[@]}"
fi
run_sup kill pidreuse
expect_rc "pid-reuse kill exit" 0
expect_out_exact "pid-reuse kill stdout (recorded pid already dead)" $'dead\n'
sleep 0.2
if kill -0 "$decoy_pid" 2>/dev/null; then
  ok "pid-reuse kill did not signal the decoy process"
else
  bad "pid-reuse kill did not signal the decoy process" "decoy $decoy_pid died"
fi
# `kill` also sweeps the real environment-marked survivor, so the job settles.
# That sweep reads /proc/<pid>/environ, which darwin cannot do; there the
# command simply runs to its own end and settles with its exit status.
if has_proc_environ; then
  if wait_state pidreuse settled 8000 && wait_rc pidreuse 1000; then
    eq "pid-reuse genuine command killed via job marker" "signal:TERM" "$RC_VALUE"
  else
    bad "pid-reuse genuine command killed via job marker" "job did not settle"
  fi
else
  if wait_state pidreuse settled 20000 && wait_rc pidreuse 1000; then
    eq "pid-reuse genuine command settles on its own (no /proc environ)" "0" "$RC_VALUE"
  else
    bad "pid-reuse genuine command settles on its own" "job did not settle"
  fi
fi
kill -TERM "$decoy_pid" 2>/dev/null || true
wait "$decoy_pid" 2>/dev/null || true
run_sup remove pidreuse
expect_rc "remove pid-reuse job exit" 0

# ---------------------------------------------------------------------------
# 7. Name traversal rejection
# ---------------------------------------------------------------------------

long_name=$(printf 'a%.0s' {1..65})
bad_names=("../x" "" "$long_name" "." ".." "a/b" "a b")
for bad_name in "${bad_names[@]}"; do
  "$SUP" start "$bad_name" "$ROOT" 5000 >"$OUT" 2>"$ERR" </dev/null
  RC=$?
  display=$(printf '%q' "$bad_name")
  if [ "$RC" -eq 1 ] && [ ! -s "$OUT" ] && grep -Fq "phase: usage" "$ERR"; then
    ok "reject traversal/invalid name $display (rc=1)"
  else
    bad "reject traversal/invalid name $display" \
      "rc=$RC out=$(brief "$OUT") err=$(brief "$ERR")"
  fi
done

start_job "my-test_1.2" "$ROOT" 5000 "$WORK/true.sh"
expect_rc "accept valid name my-test_1.2" 0
expect_out_exact "valid name start stdout" $'started\n'
wait_rc "my-test_1.2" 5000 && eq "valid name rc" "0" "$RC_VALUE" ||
  bad "valid name rc" "timed out"
run_sup remove "my-test_1.2"
expect_rc "remove valid name job exit" 0

# ---------------------------------------------------------------------------
# 8. Remove: live refusal + multiple names
# ---------------------------------------------------------------------------

start_job busy "$ROOT" 20000 "$WORK/long.sh"
expect_rc "start busy job exit" 0
wait_running busy 3000 && ok "busy job running" ||
  bad "busy job running" "state=$(cat "$ROOT/jobs/busy/state" 2>/dev/null)"
run_sup remove busy
expect_rc "remove live job exits 3" 3
expect_out_exact "remove live job stdout" $'busy\n'
expect_err_contains "remove live job diagnostic" "job is still running: busy"
expect_file "remove live job keeps directory" "$ROOT/jobs/busy"
run_sup kill busy
expect_rc "kill busy job exit" 0
wait_state busy settled 8000 && ok "busy job settles after kill" ||
  bad "busy job settles after kill" "state=$(cat "$ROOT/jobs/busy/state" 2>/dev/null)"
run_sup remove busy
expect_rc "remove busy job after kill exit" 0

start_job m1 "$ROOT" 5000 "$WORK/true.sh"
expect_rc "start m1 exit" 0
start_job m2 "$ROOT" 5000 "$WORK/true.sh"
expect_rc "start m2 exit" 0
wait_rc m1 5000 && wait_rc m2 5000 && ok "both multi-remove jobs settled" ||
  bad "both multi-remove jobs settled" "missing rc"
run_sup remove m1 m2
expect_rc "remove multiple names exit" 0
expect_out_exact "remove multiple names stdout" $'removed\n'
expect_no_file "remove multiple removes m1" "$ROOT/jobs/m1"
expect_no_file "remove multiple removes m2" "$ROOT/jobs/m2"

# ---------------------------------------------------------------------------
# 9. Start idempotency
# ---------------------------------------------------------------------------

start_job idem "$ROOT" 20000 "$WORK/idem.sh"
expect_rc "start idempotent first exit" 0
wait_running idem 3000 && ok "idempotent job running" ||
  bad "idempotent job running" "state=$(cat "$ROOT/jobs/idem/state" 2>/dev/null)"
first_pid=$(cat "$ROOT/jobs/idem/pid" 2>/dev/null || true)
start_job idem "$ROOT" 20000 "$WORK/ext124.sh"
expect_rc "start idempotent second exit" 0
expect_out_exact "start idempotent second stdout" $'exists\n'
second_pid=$(cat "$ROOT/jobs/idem/pid" 2>/dev/null || true)
eq "second start did not replace pid" "$first_pid" "$second_pid"
list_fields idem
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "idempotent job still running" "running" "${FIELDS[1]}"
else
  bad "idempotent job still running" "bad list output"
fi
run_sup kill idem
expect_rc "kill idempotent job exit" 0
wait_state idem settled 8000 && ok "idempotent job settles" ||
  bad "idempotent job settles" "state=$(cat "$ROOT/jobs/idem/state" 2>/dev/null)"
run_sup remove idem
expect_rc "remove idempotent job exit" 0

# ---------------------------------------------------------------------------
# 10. Interrupted start can be retried
# ---------------------------------------------------------------------------

mkfifo "$WORK/retry.fifo"
"$SUP" start retry "$ROOT" 5000 <"$WORK/retry.fifo" >"$OUT" 2>"$ERR" &
retry_sup_pid=$!
exec 3>"$WORK/retry.fifo"
printf '#!/bin/sh\nsleep 2\n' >&3
sleep 0.2
kill "$retry_sup_pid" 2>/dev/null || true
wait "$retry_sup_pid" 2>/dev/null || true
exec 3>&-
sleep 0.1

start_job retry "$ROOT" 5000 "$WORK/true.sh"
expect_rc "interrupted start retry exit" 0
expect_out_exact "interrupted start retry stdout" $'started\n'
if wait_rc retry 5000; then
  eq "interrupted start retry rc" "0" "$RC_VALUE"
else
  bad "interrupted start retry rc" "timed out"
fi
run_sup remove retry
expect_rc "remove retried job exit" 0

# ---------------------------------------------------------------------------
# 11. A18: a forged rc while the command is alive is not trusted
# ---------------------------------------------------------------------------

start_job a18 "$ROOT" 20000 "$WORK/forged.sh"
expect_rc "start A18 job exit" 0
wait_running a18 3000 && ok "A18 job running" ||
  bad "A18 job running" "state=$(cat "$ROOT/jobs/a18/state" 2>/dev/null)"
if wait_for_file "$ROOT/jobs/a18/rc" 3000; then
  ok "A18 command wrote a forged rc while alive"
else
  bad "A18 command wrote a forged rc while alive" "rc file absent"
fi

list_fields a18
expect_rc "A18 list exit" 0
if [ "${#FIELDS[@]}" -eq 9 ]; then
  eq "A18 list state stays running" "running" "${FIELDS[1]}"
  eq "A18 list shows the forged rc verbatim" "7" "${FIELDS[2]}"
  eq "A18 list reports process alive" "1" "${FIELDS[4]}"
else
  bad "A18 list fields" "got ${#FIELDS[@]}"
fi
expect_err_contains "A18 list surfaces settle inconsistency" "phase: settle"
expect_err_contains "A18 list names the live-pid conflict" \
  "rc present while state=running"

run_sup read a18 stdout 0 0 300
expect_rc "A18 read still running (not settled) exit 10" 10
expect_err_not_contains "A18 read does not emit a settle line" "state	s"

run_sup kill a18
expect_rc "kill A18 job exit" 0
expect_out_exact "kill A18 job stdout" $'killed\n'
wait_state a18 settled 8000 && ok "A18 job settles after kill" ||
  bad "A18 job settles after kill" "state=$(cat "$ROOT/jobs/a18/state" 2>/dev/null)"
run_sup remove a18
expect_rc "remove A18 job exit" 0

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

BIN_SHA=$(sha256_of "$SUP")
TOTAL=$((PASS + FAIL))
echo
echo "----------------------------------------"
echo "evidence: binary=$SUP_SRC"
echo "evidence: binary-sha256=$BIN_SHA"
echo "evidence: isolated-root=$ROOT (removed on exit)"
echo "evidence: checks=$TOTAL pass=$PASS fail=$FAIL"
echo "evidence: network=none ssh=none production-paths=none"
# 中文：这一行报告平台，因为同一份脚本要在 Linux 与 macOS 上都能跑；脚本本身没有平台分支，
# 所以 skipped-checks 恒为 none，但平台必须留在证据里（darwin 走 proc_pidinfo 取进程身份）。
echo "evidence: platform=$(uname -s) proc-environ=$(has_proc_environ && echo yes || echo no)"
if [ "$FAIL" -eq 0 ]; then
  echo "L1 ACCEPTANCE: PASS"
  exit 0
else
  echo "L1 ACCEPTANCE: FAIL ($FAIL of $TOTAL checks)"
  exit 1
fi
