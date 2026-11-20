#!/usr/bin/env bash
# Deterministic stand-in for one ssh hop whose "remote" is this machine.
#
# The service invokes ssh as `<ssh words...> -- <target> <remote command>`.
# This stub skips every option up to `--`, ignores the destination, and runs
# the remote command locally through `/bin/sh -c` as one login-shell line —
# exactly how ssh hands the line to the remote shell. Stdio is inherited, so
# stdin (the sup install payload) and both output streams flow untouched and
# the command's exit status is the stub's exit status.
#
# Each invocation appends one line `<epoch-ms>\t<remote command>` to
# `$STUB_SSH_LOG` when that variable is set. Newlines and tabs inside the
# command (the install script is multi-line) are flattened so one invocation
# is always one line.
set -u

while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  shift
done
if [ "$#" -eq 0 ]; then
  echo "stub-ssh: missing -- separator: $*" >&2
  exit 255
fi
shift # --
if [ "$#" -eq 0 ]; then
  echo "stub-ssh: missing destination and remote command" >&2
  exit 255
fi
shift # destination (ignored: this machine is the target)

remote="$*"
if [ -n "${STUB_SSH_LOG:-}" ]; then
  flat=$(printf '%s' "$remote" | tr '\n\t' '  ')
  printf '%s\t%s\n' "$(date +%s%3N)" "$flat" >>"$STUB_SSH_LOG"
fi
exec /bin/sh -c "$remote"
