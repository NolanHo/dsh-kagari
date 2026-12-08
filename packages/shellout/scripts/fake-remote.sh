#!/usr/bin/env bash
# Stand-in for an ssh hop whose "remote" is this machine.
#
# The plane runs `<ssh> [options] -- <host> <one remote command line>`; this
# script ignores the host and executes that line locally, so installation,
# `start` and `read` are exercised end to end without an sshd. Like ssh, it
# joins the remaining arguments with spaces and lets the login shell parse the
# result — a transport that exec'd them as separate argv entries would hide
# exactly the quoting bugs this test exists to catch.
set -euo pipefail
# ssh: `ssh [options] -- host command…`
[ "${1:-}" = "--" ] && shift
shift # host
exec sh -c "$*"
