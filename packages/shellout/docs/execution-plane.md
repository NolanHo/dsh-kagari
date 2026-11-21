# Execution plane

The execution plane has a controller service and a per-command supervisor. `dsh-shellout-runner` is the controller: it serves the unix socket, owns admission and history, and can serve the dashboard in the same process. `dsh-runner-sup` is the supervisor: one small process per command, with no daemon state and no long-lived connection. The host plugin still speaks the controller's `exec` protocol for local `ctx.shell`/`bash`, and it forwards the `shell` tool's named-host work as `supRun`/`supKill`. The old attach/stdio/command transport and the legacy 1.0 protocol are removed.

Rendered diagram: [`execution-plane.html`](execution-plane.html) (regenerate with `archify
finalize architecture ../../.archify/architecture-execution-plane-20261121-2140/candidate.json
execution-plane.html --quality showcase --repo-root ../../..`). The ASCII sketch below is the
source of truth for its content; the HTML adds layout, not facts.

```
        dsh-web (Node host plugin)
          │                              │
          │ exec / readStream            │ supRun / supKill
          │ ctx.shell, bash              │ shell(host=...)
          └──────────────┬───────────────┘
                         │ unix socket
                         ▼
        dsh-shellout-runner (controller service)
          wire server
          ├─ local exec path: registry/exec/shim/capture
          ├─ supRun/supKill orchestration
          │    history.sqlite (sup_runs), rendering, retries
          └─ dashboard, only with --listen
                 │
     ┌───────────┼──────────────────┐
     │ local     │ remote over ssh  │ tmux carrier
     ▼           ▼                  ▼
 <root>/bin/sup  <remote>/bin/sup   tmux session dsh-<name>
 jobs/<name>/    jobs/<name>/       <root>/tmux/<name>/
```

## Roles

| Process               | Lifetime                   | Owns                                                                                | Interface                                    |
| --------------------- | -------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------- |
| `dsh-shellout-runner` | service lifetime           | socket, admission, `sup_runs` index, optional dashboard, local `exec` compatibility | unix socket, optional HTTP loopback listener |
| `dsh-runner-sup`      | one command                | one process group, one job directory, one deadline                                  | five positional verbs on stdin/stdout/stderr |
| `dsh-web` host plugin | host lifetime              | `ctx.shell` client, `shell` tool, host bindings, cancellation connection            | controller socket                            |
| tmux carrier          | one command or its session | pane output and wrapper exit facts                                                  | ssh or local shell plus tmux                 |

The per-command supervisor is the default carrier for the `shell` tool. `tmux: true` selects the tmux carrier explicitly. There is no tier setting, no `remote` transport selection, and no silent fallback from `sup` to a shell wrapper.

## Controller service

`dsh-shellout-runner` keeps its one process per state directory rule: it takes `flock(LOCK_EX|LOCK_NB)` on `<state>/.lock` before binding the socket, and a second controller on the same state root refuses to start. It publishes `<state>/executor.json` on startup and withdraws it on a clean stop.

| Flag                   | Environment            | Default                              | Meaning                                                                                      |
| ---------------------- | ---------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `--socket`             | `DSH_SHELLOUT_SOCKET`  | `<DSH_HOME>/shellout/control.sock`   | controller unix socket                                                                       |
| `--state`              | `DSH_SHELLOUT_STATE`   | `<DSH_HOME>/shellout/state`          | local execution state and service identity                                                   |
| `--history`            | `DSH_SHELLOUT_HISTORY` | `<DSH_HOME>/shellout/history.sqlite` | sqlite history and `sup_runs` index                                                          |
| `--cwd`                | —                      | process working directory            | default working directory for the local `exec` path                                          |
| `--listen`             | `DSH_SHELLOUT_LISTEN`  | `127.0.0.1:3001`                     | dashboard address; the listener starts only when the flag or environment variable is present |
| `--max-concurrent`     | —                      | `64`                                 | admission bound for local `exec`                                                             |
| `--timeout-ms`         | —                      | `120000`                             | default local execution deadline                                                             |
| `--max-timeout-ms`     | —                      | `600000`                             | cap on a requested deadline                                                                  |
| `--max-output-bytes`   | —                      | `64000`                              | per-stream capture budget                                                                    |
| `--lease-ttl-ms`       | —                      | `60000`                              | host boot lease for the local `exec` path                                                    |
| `--state-retention-ms` | —                      | `15000`                              | local settled-state retention                                                                |
| `--spill-retention-ms` | —                      | `600000`                             | local spill retention                                                                        |
| `--spill-max-bytes`    | —                      | `268435456`                          | local spill budget                                                                           |

`--dashboard` and `DSH_SHELLOUT_DASHBOARD` are rejected: the controller has no implicit HTTP listener. Start the dashboard in the controller with `--listen`; a standalone read-only dashboard still exists as `--mode hub --listen <address>`, but the deployment example below runs one program and does not start a hub process. `--executor-socket` and `--remote-settlements` belong to that standalone hub mode only.

Absent `DSH_HOME`, paths resolve under `$HOME/.dsh`. The local `sup` root is the parent of `--state`, so the default local artifact is `<DSH_HOME>/shellout/bin/sup`. The remote root defaults to `$HOME/.dsh-shellout` and can be overridden per host with `hosts.<alias>.root`.

The controller resolves `dsh-runner-sup` beside its own executable. For a local run it copies that file to `<local-root>/bin/sup`; for a remote run it installs `<remote-root>/bin/sup` in one ssh request. Installation failure is reported as `phase: install`. The install script uses the target account's `/bin/sh` plus `mkdir`, `cat`, `chmod`, and `mv`; the installed supervisor itself needs only libc and reads `/proc` for process identity.

The controller caches installation per host for the life of the process. It does not version the artifact and it does not delete job directories. `sup remove` is the cleanup verb.

## Per-command supervisor

`dsh-runner-sup` has five positional-only verbs and no flags:

```text
sup start  <name> <cwd> <deadline_ms> [arg...]   stdin = command bytes
sup list   [name]
sup read   <name> <stdout|stderr> <offset> <limit> [max_ms]
sup kill   <name>
sup remove <name> [name...]
```

Exit codes are `0` success, `1` usage, `2` unknown job, `3` conflict (`remove` on a live job), `4` internal I/O, and `10` for a `read` that reached `limit` or `max_ms` while the job is still running. A caller continues reading from the next offset after exit `10`.

The root is `DSH_SHELLOUT_ROOT` when set, otherwise the parent of the directory containing the running executable, which makes `<root>/bin/sup` resolve `<root>`. A local job and a remote job use the same binary, the same paths, and the same verbs.

```text
<root>/jobs/<name>/
  cmd            command bytes, mode 0755
  stdin          optional fd 0; absent means /dev/null
  state          starting | running | settled | failed
  pid            direct child pid
  start_ticks    process start identity used to reject pid reuse
  stdout         append-only captured stream
  stderr         append-only captured stream
  rc             exit status or signal:<NAME>, written when the command ends
  timed_out      present only when the supervisor's own deadline fired
  lock           advisory; held for the supervisor's lifetime
```

`start` writes `cmd`, `state`, and `lock` in a staging directory and renames the directory into `jobs/<name>`, so a job appears atomically. A repeated `start` for an existing job prints `exists` and does not start a duplicate; a stale `starting` directory with no pid, no rc, no live lock holder, and no surviving process carrying the job marker is reclaimed. The controller turns `command` into `#!/bin/bash\n<command>`; an uploaded `script` is written byte for byte, and a script without a shebang falls back to `/bin/sh` when `execve` reports `ENOEXEC`. The supervisor calls `setsid`, ignores `SIGHUP`, redirects 0/1/2 to the job files, and gives the command its own process group. It clears the inherited environment and sets `PATH`, `HOME`, `LANG=C.UTF-8`, `LC_ALL=C.UTF-8`, `TERM=dumb`, `NO_COLOR=1`, `PAGER=cat`, `GIT_PAGER=cat`, and `DSH_JOB_ID=<name>`.

`deadline_ms` is relative to the supervisor's start and `0` means no deadline. On expiry the supervisor writes `timed_out`, sends `SIGTERM` to the process group, waits five seconds, sends `SIGKILL`, and records `rc` as `124`. A command that exits `124` by itself gets no `timed_out` file. On any other exit `rc` carries the integer exit status or `signal:<NAME>`. After the direct child exits the supervisor also terminates surviving processes that carry `DSH_JOB_ID=<name>`.

`list` prints one tab-separated line per job with nine columns: name, state, rc, timed_out, alive, pid, stdout bytes, stderr bytes, and directory mtime. `alive` means the recorded pid still has the recorded start identity; the supervisor never invents a `lost` state. `kill` signals the process group, escalates to `SIGKILL` after the same five-second grace, and is idempotent for an already dead job. `remove` refuses a live job with exit `3`; it removes only dead job directories.

`read` emits the requested bytes from `offset`, capped by `limit`, and returns exit `10` when either the byte cap or `max_ms` ends the call while the job is still running. When the job is settled, it writes one stderr line `state\t<state>\trc\t<rc|->\ttimed_out\t<0|1>` and exits `0`. `limit 0` means no byte cap. The controller reads stdout and stderr independently, preserves the newest service capture, and reports `truncated` when either stream exceeded its budget.

`start` may report readiness only after the supervisor is detached, the job files hold the redirects, and `execve` either succeeded or its error is known. A missing interpreter or command produces `phase: start` with `cannot execute: interpreter or command not found: <program>`. `start` prints `started` or `exists` on stdout; diagnostics go to stderr.

## tmux carrier

`tmux: true` runs the command in a persistent session named `dsh-<runId>` and stores no `jobs/` record. The target directory is `<root>/tmux/<name>`:

```text
<root>/tmux/<name>/
  cmd          command bytes
  launch       exec line for the real command
  pane         placeholder that reads the launch line
  wrapper      deadline, signal traps, and rc writer
  stdout.log   authoritative pane stream from pipe-pane
  rc           integer status or signal:<NAME>
  timed_out    present when the wrapper's deadline fired
```

The session must be created, `pipe-pane -O` attached, and only then the command sent, so no command byte precedes the capture pipe. `capture-pane` is never the authoritative source. The wrapper writes `rc`; a deadline is recorded as `124`, and `HUP`, `TERM`, and `INT` become `signal:<NAME>`. The wrapper keeps the pane with `remain-on-exit` until the controller has read the log. The pane stream is one merged stream, so the result has no separate stderr.

The carrier passes the baseline environment explicitly: `tmux -e` on tmux 3.2 and newer, `setenv` before creating the command window on older servers. This avoids inheriting a stale long-lived tmux server environment.

A missing tmux is a structured `phase: install` failure, not a fallback: `cannot run commands there: tmux is not installed; install: dnf install -y tmux (interactive commands need a terminal; no fallback carrier)`. A started session can be inspected with `tmux ls` and taken over with `tmux attach -t dsh-<runId>` by a person with ssh access; the controller does not keep an attach channel.

## Host plugin

The plugin keeps two paths on one socket. `ShelloutExecutor` implements the harness `ctx.shell` seam with the controller's `exec`/`readStream` methods, including the local shim path. The `shell` tool is separate: it requires a configured host, resolves the host entry, and forwards one `supRun` request with `runId`, `host`, `command` or `script`, `args`, `cwd`, `timeoutMs`, and `tmux`. Cancellation sends `supKill` on a second connection so it is never queued behind the blocked `supRun`.

The relevant plugin configuration is:

| Field                                                                         | Meaning                                                                                                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `socketPath`                                                                  | controller socket; defaults to `<DSH_HOME>/shellout/control.sock`                                            |
| `hosts`                                                                       | named host map used by the `shell` tool                                                                      |
| `autoAliases`                                                                 | also accept names from the account's ssh config; default true                                                |
| `fallback`                                                                    | `local` or `none` for the local `exec` path when the controller does not answer                              |
| `connectRetryMs`, `connectTimeoutMs`, `reconnectDelayMs`, `disconnectGraceMs` | startup and reconnect bounds for the local `exec` path                                                       |
| `mirrorPollMs`, `mirrorRetainBytes`, `heartbeatMs`                            | local mirror and boot-lease settings                                                                         |
| `local`                                                                       | fallback executor settings: `cwd`, `timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `maxSpillBytes`, `graceMs` |
| `foregroundDirect`                                                            | run foreground local commands in the host process                                                            |
| `spillDir`                                                                    | complete-output spill directory for the local `exec` path                                                    |
| `settlementLog`                                                               | settlement log used by the standalone dashboard                                                              |

Each host entry is `{ target, ssh?, root?, cwd? }`. `target` is an ssh alias or `user@host`; `ssh` defaults to `ssh -o BatchMode=yes`; `root` defaults to `$HOME/.dsh-shellout`; `cwd` is the default working directory. There is no `runnerPath`, `mode`, `tty`, or remote transport field.

A successful `shell` result renders `host`, `exit`, optional `timedOut`, optional `tmux: true`, `stdout`, `stderr`, and an explicit truncation note. It contains no job name, state file, or `jobs/` path. A structured failure renders `host`, `phase`, the factual message, and one copyable `ssh <host> '<command>'` or `ssh <host> 'bash -s' < <script>` alternative. Phases are `install`, `start`, `read`, `kill`, `settle`, and `transport`; a deadline is a normal `timedOut` result, not a failure.

## Restart reconciliation

The controller indexes each `supRun` in `sup_runs` with state `starting`, `running`, `exited`, `killed`, or `lost`. A terminal state is one-way: a late or repeated settlement cannot regress it.

At startup the controller reads non-terminal `sup_runs` rows, groups them by serialized host, and makes one `sup list` request per host. There is no periodic reconciler. A missing job directory becomes `lost`; a `failed` job becomes `lost`; a `settled` job recovers its `rc` and up to 64 KiB of each final stream; a live job stays `running` with its pid; a job whose supervisor and command are gone becomes `lost`. A host that cannot be listed is logged and leaves its rows untouched for the next restart.

The per-command supervisor is independent of the controller and of ssh. A controller restart, an ssh disconnect, or a host plugin restart does not stop a command that `sup start` already launched. The `supRun` call that was waiting for it can still fail with `phase: transport`; the durable job directory remains on the target and can be read there with `sup read` or by the next startup reconciliation. The `shell` tool documentation states this limitation explicitly.

## Local compatibility

The `exec`, `readStream`, `hello`, and settlement protocol remains for `ctx.shell` and the `bash` tool. That path still uses the `registry`, `exec`, `shim`, and `capture` modules and the `<state>/<executionId>/` directory with `status.json`, `stdout.log`, `stderr.log`, and the other local execution files. Those modules are retained, not deleted.

The design's A17 target of deleting at least 3000 lines is not met. The local compatibility path accounts for the remaining code; removing it is a separate change that would also remove the harness `ctx.shell` fallback and the `exec` wire methods.

## Deployment

The controller may be restarted without touching running commands, but a process-manager stop must signal the controller process only. With supervisord, set `stopasgroup=false` and `killasgroup=false`; with systemd, use `KillMode=process`. A cgroup or process-group kill reaches every detached supervisor and command the service started. Do not run the controller as PID 1 in a container: PID 1 inherits orphaned children, so a signalled init takes the supervisors with it.

The unix socket path must stay below the platform's `SUN_LEN` limit, about 104 bytes on Linux; an over-long state path is refused with both the length and the limit in the error. The dashboard binds loopback only unless an operator changes `--listen`.

The supervisor program below starts one controller with both faces on the same process and no separate hub program. See `examples/dsh-runner.supervisor.conf` for the file.

```ini
[program:dsh-runner]
command=/opt/dsh-shellout/dsh-shellout-runner --socket /srv/dsh/shellout/control.sock --history /srv/dsh/shellout/history.sqlite --state /srv/dsh/shellout/state --cwd /srv/dsh/app --listen 127.0.0.1:3979
directory=/srv/dsh/app
autostart=true
autorestart=true
startsecs=3
stopsignal=TERM
stopwaitsecs=30
stopasgroup=false
killasgroup=false
redirect_stderr=true
stdout_logfile=/var/log/dsh-runner.log
```

## Build and acceptance

`scripts/build-static.sh --target x86_64-unknown-linux-musl` builds both binaries and refuses an artifact with `PT_INTERP`. The same script builds `aarch64-unknown-linux-musl`; the release `dsh-runner-sup` is about 0.42 MB. macOS start-identity code exists in the supervisor but was not run in this environment. CI runs `cargo fmt --check`, `cargo test`, and a release build for `runner-rs`; `just check` itself does not run cargo.

```sh
bash packages/shellout/scripts/accept-l1.sh --sup packages/shellout/runner-rs/target/debug/dsh-runner-sup
bash packages/shellout/scripts/accept-l2.sh --svc packages/shellout/runner-rs/target/debug/dsh-shellout-runner
bash packages/shellout/scripts/accept-l3.sh --host mint-dev-2700x-worker-3 --tmux
```

L1 passes 165 checks against the supervisor binary alone. L2 passes against the real controller with `stub-ssh.sh`, including assertions on the number of ssh calls. L3 passed short, long, cancel, tmux, and restart scenarios against `mint-dev-2700x-worker-3` on 2026-11-20. L3 needs a real ssh target and refuses to use a production path.
