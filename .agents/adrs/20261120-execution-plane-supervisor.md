# ADR: per-command supervisor for the execution plane

Status: accepted 2026-11-20.

## Context

The previous remote path pushed a 3.39 MB frame-protocol executor through ssh, held a long-lived connection, and maintained a boot id, lease, reconnect, settlement replay, and stdio bridge to keep that connection meaningful. The 2026-11-20 incident showed the operational cost: a dynamic binary reached the push check, the push failed, and the only tool-visible result was `Premature close`. The local `ctx.shell` path also depended on that same controller process for its shim state. A command's exit status should not depend on a controller connection staying open.

## Decision

- Replace the attach/stdio command transport with a per-command supervisor, `dsh-runner-sup`. Each command gets one process that calls `setsid`, forks the command, waits for it, enforces its own deadline, and writes `cmd`, `stdin?`, `state`, `pid`, `start_ticks`, `stdout`, `stderr`, `rc`, and `timed_out` under `<root>/jobs/<name>/`. The controller drives it with five positional verbs over short ssh requests.
- Use the same supervisor for local and remote execution. The controller copies the artifact to `<local-root>/bin/sup` for a local command and installs `<remote-root>/bin/sup` with one ssh script for a remote command. Both then use the same path and the same code.
- Merge the dashboard into the controller process. The deployment starts one `dsh-shellout-runner` with `--listen 127.0.0.1:3979`; there is no separate hub supervisor program. The `--mode hub` path remains in the binary for a standalone read-only dashboard, but no deployment needs it.
- Replace the `tty` option with explicit `tmux: true`. The tmux carrier uses a persistent `dsh-<name>` session, an authoritative `pipe-pane` log under `<root>/tmux/<name>/`, and a wrapper that writes `rc` and `timed_out`. Missing tmux is a structured `phase: install` error with `dnf install -y tmux`; it is never installed automatically and there is no fallback carrier.
- Remove the legacy attach, stdio, command transport, and legacy 1.0 paths. Keep the local `exec`/`readStream` protocol and the `registry`, `exec`, `shim`, and `capture` modules for `ctx.shell` and `bash` compatibility. This is a deliberate exception, not a second execution-plane design.
- Do not silently degrade a named-host call to a shell wrapper. When `sup` cannot be installed or started, report the phase, the factual error, and a copyable `ssh <host> '<command>'` alternative for the `bash` tool.

## Consequences

- The controller can restart without killing commands: a detached supervisor owns each command and the job directory is the durable truth. Startup reconciliation reads non-terminal `sup_runs` rows and makes one `sup list` per host; there is no periodic reconciler. An interrupted `supRun` can still return `phase: transport`, and a later tool call cannot recover that call's result from the controller.
- The controller is the only sqlite writer. `sup_runs` states are `starting`, `running`, `exited`, `killed`, and `lost`; terminal rows never regress. `executions` remains for the local compatibility path.
- A deployment signals the controller process only (`stopasgroup=false`, `killasgroup=false`, or systemd `KillMode=process`). A cgroup kill reaches the detached supervisors and their commands.
- The design's A17 target of deleting at least 3000 lines is not met. The local compatibility path is the main reason. Removing it would also remove the `ctx.shell`/`bash` fallback and the `exec` wire methods, which is a separate decision.
- `dsh-runner-sup` uses only the standard library and libc; it needs no serde, tokio, sqlite, or shell of its own. Installation still relies on the target's `/bin/sh` and basic file utilities. Measured artifact sizes: **416,296 B** for the glibc `release` build the controller runs locally, and **467,768 B** for the static musl build that is pushed to a host — the number that matters for installation, and the upper end of the design's 0.35–0.45 MB estimate. The supervisor builds for static musl x86_64/aarch64 and for darwin arm64/x86_64; the darwin
  process-identity path (`proc_pidinfo` instead of `/proc/<pid>/stat`) is exercised by a macOS CI
  job that builds both binaries, runs the supervisor test targets, and runs L1. The controller's
  local `ctx.shell` path keeps `/proc`-based identity and is deployed on Linux only, so its suites
  run in the Linux job. CI runs `cargo fmt --check`, `cargo test`, a release build, and the L1/L2 acceptance scripts for `runner-rs`; `just check` itself does not run cargo.

## Evidence

- L1 (`scripts/accept-l1.sh`) passes 165 checks against the supervisor binary alone, with no controller, DSH, network, or ssh.
- L2 (`scripts/accept-l2.sh`) passes against the real controller with `stub-ssh.sh`, including ssh call-count assertions for short, failing, and long-kill scenarios.
- L3 (`scripts/accept-l3.sh --host mint-dev-2700x-worker-3 --tmux`) passed short, long, cancel, tmux, and restart scenarios on 2026-11-20.
- `scripts/build-static.sh` builds both binaries and rejects an artifact with `PT_INTERP`; the static `dsh-runner-sup` is 467,768 B and the static controller 3,463,304 B.

## Update 2026-11-21: local compatibility retired

[The sup environment/streaming/native-bash design](../designs/20261121-sup-env-stream-native-bash.md)
retires the exception recorded above. `ctx.shell` now belongs to the host-native
`dsh-bash-local` executor; this plugin no longer mounts a `ShellExecutor`, accepts a local
fallback, or serves `exec`/`readStream`. The controller keeps only the `shell` tool's
supervisor plane:

- `sup start` carries an optional v2 environment block in stdin and applies it after the fixed
  baseline; `list` advertises `#fmt\t2`, and `jobs/<name>/env` is 0600. The tmux carrier
  exports the same caller entries before its command.
- `supStart`/`supRead` expose one stream at an absolute byte offset as base64, with explicit
  `settled` facts and a 180000 ms wait cap. `supRun` is their start-plus-drain implementation.
- `registry`, `exec`, `shim`, `capture`, `inspect`, the `executions` table, the settlement
  event stream, and the local dashboard merge are deleted. The dashboard reads only
  `sup_runs`.

This is a replacement, not a second execution-plane design: the supervisor remains the only
carrier for named-host commands, and `bash` stays independent of both the controller and the
supervisor.

The same update adds two **index** methods, and they are deliberately not host operations:

- `supList` reads `sup_runs` through the wire (`owner` and `state=running` filters), so the
  dashboard and startup reconciliation ask one owner instead of opening the controller's
  SQLite alongside it.
- `supClaim` records the owner and job for one run, so a run that was not created inside the
  current call — adopted after a controller restart, or started as a background job — settles
  into the job that asked for it, exactly once.

Neither starts, reads, or signals a command: `supStart`, `supRead`, and `supKill` stay the only
methods that reach a host. They exist because retiring the local `ctx.shell` path also removed
the shim registry that used to answer "what is running, and who owns it". With that gone the
index is the only place to ask, and adoption becomes a wire operation instead of a directory
scan.
