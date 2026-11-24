# Execution plane

The execution plane has a controller service and a per-command supervisor. `dsh-shellout-runner` is the controller: it serves the unix socket, owns the supervisor index, and can serve the dashboard in the same process. `dsh-runner-sup` is the supervisor: one small process per command, with no daemon state and no long-lived connection. The host plugin registers only the named-host `shell` tool. `ctx.shell` and `bash` belong to the harness's native `dsh-bash-local` executor and do not use this plane.

Rendered diagram: [`execution-plane.html`](execution-plane.html) (regenerate with `archify
finalize architecture ../../.archify/architecture-execution-plane-20261121-2140/candidate.json
execution-plane.html --quality showcase --repo-root ../../..`). The ASCII sketch below is the
source of truth for its content; the HTML adds layout, not facts.

```
        dsh-web (Node host plugin)
          │                              │
          │ native ctx.shell, bash       │ shell(host=...)
          │ (dsh-bash-local)             │ supRun / supStart / supRead / supKill
          └──────────────────────────────┴───────────────┐
                                                         │ unix socket
                                                         ▼
                                   dsh-shellout-runner (controller)
                                     wire server
                                     supStart / supRead / supRun / supKill
                                     history.sqlite (sup_runs), rendering
                                     optional dashboard with --listen
                                                         │
                                        ┌────────────────┴────────────────┐
                                        │ Local or remote over ssh        │ tmux carrier
                                        ▼                                 ▼
                                  <root>/bin/sup                     tmux session dsh-<name>
                                  jobs/<name>/                       <root>/tmux/<name>/
```

## Roles

| Process               | Lifetime            | Owns                                                                        | Interface                                    |
| --------------------- | ------------------- | --------------------------------------------------------------------------- | -------------------------------------------- |
| `dsh-shellout-runner` | service lifetime    | socket, `sup_runs` index, installation cache, rendering, optional dashboard | unix socket, optional HTTP loopback listener |
| `dsh-runner-sup`      | one command         | one process group, one job directory, one deadline                          | five positional verbs on stdin/stdout/stderr |
| `dsh-web` host plugin | host lifetime       | `shell` tool, host bindings, cancellation connection                        | controller socket                            |
| `dsh-bash-local`      | host executor       | native foreground `bash`, local background jobs                             | `ctx.shell`                                  |
| tmux carrier          | one command/session | pane output and wrapper exit facts                                          | ssh or local shell plus tmux                 |

The per-command supervisor is the carrier for the `shell` tool. `tmux: true` selects the tmux carrier explicitly. There is no tier setting, no remote transport selection, and no silent fallback from `sup` to a shell wrapper. A failed `shell` call reports a structured phase and a copyable `ssh <host> '<command>'` alternative; it never runs the command locally.

## Control and data planes

The host uses three connections to the same controller socket:

- **control** (short RPCs): `supRun`, `supStart`, `supList`, `supClaim`, `supWrite`, `supResize`;
- **data** (output reads): `supRead`, consumed by the host's `watchRun` subscription;
- **kill**: `supKill`, independent of both.

The host applies local deadlines: 2s to list/claim/write/resize/kill and 30s to start. A data-plane
failure is reported as a data-plane failure; it never falls back to sending a long read on the
control connection. This is the invariant that keeps `agent/pre-step`, job adoption, and
cancellation independent of how long a run takes to produce output.

The controller dispatches requests from one connection concurrently, up to 64 in flight, and
serializes only the frame writes. A `supRead` waiting for output therefore no longer holds the
frame loop that would otherwise read `supList` or `supKill`.

The controller also gives each SSH target a reusable OpenSSH control master for a 60s idle window
(`ControlMaster=auto`, `ControlPersist=60s`, `ControlPath=/tmp/dsh-shellout-%C`) unless the host
entry supplies its own `ControlMaster`. Separate `sup` calls still exist, but they stop paying a
fresh TCP/SSH handshake per read.

## Controller service

`dsh-shellout-runner` keeps its one process per state directory rule: it takes `flock(LOCK_EX|LOCK_NB)` on `<state>/.lock` before binding the socket, and a second controller on the same state root refuses to start. It also claims `<socket>.lock` with the same non-blocking flock, so a controller with a different state root cannot unlink and replace a live socket path.

| Flag                 | Environment            | Default                              | Meaning                                                |
| -------------------- | ---------------------- | ------------------------------------ | ------------------------------------------------------ |
| `--socket`           | `DSH_SHELLOUT_SOCKET`  | `<DSH_HOME>/shellout/control.sock`   | controller unix socket                                 |
| `--state`            | `DSH_SHELLOUT_STATE`   | `<DSH_HOME>/shellout/state`          | local root and service lock                            |
| `--history`          | `DSH_SHELLOUT_HISTORY` | `<DSH_HOME>/shellout/history.sqlite` | sqlite history and `sup_runs` index                    |
| `--cwd`              | —                      | process working directory            | descriptor default reported to the host                |
| `--listen`           | `DSH_SHELLOUT_LISTEN`  | `127.0.0.1:3001`                     | dashboard address; starts only when explicitly present |
| `--max-frame-bytes`  | —                      | `8388608`                            | largest accepted wire frame                            |
| `--timeout-ms`       | —                      | `120000`                             | descriptor default timeout                             |
| `--max-timeout-ms`   | —                      | `600000`                             | upper bound applied to a requested deadline            |
| `--max-output-bytes` | —                      | `64000`                              | per-stream capture budget                              |

`--dashboard` and `DSH_SHELLOUT_DASHBOARD` are rejected: the controller has no implicit HTTP listener. Start the dashboard in the controller with `--listen`; a standalone read-only dashboard is `--mode hub --listen <address>`.

Absent `DSH_HOME`, paths resolve under `$HOME/.dsh`. The local `sup` root is the parent of `--state`, so the default local artifact is `<DSH_HOME>/shellout/bin/sup`. The remote root defaults to `$HOME/.dsh-shellout` and can be overridden per host with `hosts.<alias>.root`.

The controller resolves `dsh-runner-sup` beside its own executable. For a local run it copies that file to `<local-root>/bin/sup`; for a remote run it installs `<remote-root>/bin/sup` in one ssh request. Installation failure is reported as `phase: install`. The install script uses the target account's `/bin/sh` plus `mkdir`, `cat`, `chmod`, and `mv`; the installed supervisor itself needs only libc and reads `/proc` for process identity.

The controller caches installation per host for the life of the process. After an install it runs `sup list` and requires the `#fmt\t2` header; if the target still reports an older format it overwrites once and fails with `phase: install` instead of sending v2 stdin to an old binary. It does not delete job directories. `sup remove` is the cleanup verb.

## Per-command supervisor

`dsh-runner-sup` has five positional-only verbs and no flags:

```text
sup start  <name> <cwd> <deadline_ms> [arg...]   stdin = v1 script or v2 environment+script
sup list   [name]
sup read   <name> <stdout|stderr> <offset> <limit> [max_ms]
sup kill   <name>
sup remove <name> [name...]
```

`start` accepts the v2 stdin `dsh-sup\t2\t<env_len>\t<script_len>\n` followed by repeated `KEY\0VALUE\0` then the script. A stdin without that header is the v1 script. The environment block is validated (`[A-Za-z_][A-Za-z0-9_]*`, trailing NUL, no duplicate keys) before any job directory is created; invalid bytes report `phase: env` and exit 1. The fixed baseline is applied first, then the block with overwrite; `DSH_JOB_ID` is filtered out and always equals the job name. The block is written to `<job>/env` (0600) before `<job>/cmd` (0755), and neither `list` nor `read` prints it.

`list` without a name prints `#fmt\t2` before the nine-column job lines. `list <name>` prints only that job's line. `read` returns a progress slice when bytes are available instead of holding the connection until settle; it returns `10` when the caller should read again from the returned offset and `0` once the terminal line is emitted. `max_ms=0` is a snapshot. Terminal `read` prints `state\t<state>\trc\t<rc>\ttimed_out\t<0|1>` on stderr.

Exit codes are `0` success, `1` usage/environment, `2` unknown job, `3` conflict (`remove` on a live job), `4` internal I/O, and `10` for a `read` that returned a progress slice or reached `limit`/`max_ms` while the job is still running; reconnect at the returned offset.

The root is `DSH_SHELLOUT_ROOT` when set, otherwise the parent of the directory containing the running executable, which makes `<root>/bin/sup` resolve `<root>`. A local job and a remote job use the same binary, the same paths, and the same verbs.

```text
<root>/jobs/<name>/
  env            environment block, mode 0600 (v2 only)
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

`start` writes `env`, `cmd`, `state`, and `lock` in a staging directory and renames the directory into `jobs/<name>`, so a job appears atomically. A repeated `start` for an existing job prints `exists` and does not start a duplicate; a stale `starting` directory with no pid, no rc, no live lock holder, and no surviving process carrying the job marker is reclaimed. The controller turns `command` into `#!/bin/bash\n<command>`; an uploaded `script` is written byte for byte, and a script without a shebang falls back to `/bin/sh` when `execve` reports `ENOEXEC`. The supervisor calls `setsid`, ignores `SIGHUP`, redirects 0/1/2 to the job files, and gives the command its own process group. It clears the inherited environment and installs `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, `HOME`, `LANG=C.UTF-8`, `LC_ALL=C.UTF-8`, `TERM=dumb`, `NO_COLOR=1`, `PAGER=cat`, `GIT_PAGER=cat`, and `DSH_JOB_ID=<name>`.

`deadline_ms` is relative to the supervisor's start and `0` means no deadline. On expiry the supervisor writes `timed_out`, sends `SIGTERM` to the process group, waits five seconds, sends `SIGKILL`, and records `rc` as `124`. A command that exits `124` by itself gets no `timed_out` file. On any other exit `rc` carries the integer exit status or `signal:<NAME>`. After the direct child exits the supervisor also terminates surviving processes that carry `DSH_JOB_ID=<name>`.

`list` prints one tab-separated line per job with nine columns: name, state, rc, timed_out, alive, pid, stdout bytes, stderr bytes, and directory mtime. `alive` means the recorded pid still has the recorded start identity; the supervisor never invents a `lost` state. `kill` signals the process group, escalates to `SIGKILL` after the same five-second grace, and is idempotent for an already dead job. `remove` refuses a live job with exit `3`; it removes only dead job directories.

## Controller protocol

The frame format is unchanged: `[u32 big-endian length][UTF-8 JSON envelope]`. The controller serves:

| Method     | Purpose                                                                  |
| ---------- | ------------------------------------------------------------------------ |
| `hello`    | protocol/capability handshake                                            |
| `ping`     | liveness acknowledgement                                                 |
| `supStart` | validate, ensure/install, start one run; returns its id                  |
| `supRead`  | one stream from an absolute byte offset; base64 data and `settled` facts |
| `supRun`   | start then drain both streams; blocks until terminal                     |
| `supList`  | supervisor-plane rows for reconciliation/dashboard                       |
| `supClaim` | bind an existing run to a job/session                                    |
| `supKill`  | terminate a live run                                                     |
| `drain`    | acknowledged no-op; no local executions remain                           |
| `shutdown` | acknowledge controller shutdown                                          |

`supRead` request:

```text
{ runId, stream: "stdout"|"stderr", offset, maxMs? }
→ { nextOffset, dataBase64, text?, settled, exitCode, signal, timedOut }
```

`maxMs` is clamped to 180000. `dataBase64` preserves non-UTF-8 bytes. When a terminal stream fits one read page, `text` is the complete `render.rs` projection; `supRun` returns the same rendered text. Offsets are absolute byte positions and repeated reads are idempotent; the controller records high-water offsets in `sup_runs.out_offset`/`err_offset`. A terminal row is served from the durable job files when the target is reachable, so a later reader can page the exact bytes.

`supStart` carries `env` either on the request or on the host entry; the controller merges host entries first and request entries last, then sends the v2 stdin for `sup`, or exports it before the tmux command. `supRun` uses the same `start` implementation followed by a read loop. The old `exec`, `readStream`, `readOutput`, `kill`, `state`, `observe`, `snapshot`, and `history` methods and their local execution registry are removed.

## Failure surface

| Situation                 | Result                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| Invalid environment block | `phase: env` plus the fact; no command starts                                             |
| Old supervisor (`fmt<2`)  | overwrite once, then `phase: install` with the installed path and artifact size           |
| `supStart` failure        | existing `phase` (`install`/`start`/`transport`) plus a copyable `ssh <host> '<command>'` |
| `supRead` wait expiry     | normal result: `settled: false`, empty or partial data, no error                          |
| `bash` unavailable        | unrelated to this plane; native `dsh-bash-local` owns it                                  |

## Restart reconciliation

The controller indexes each run in `sup_runs` with state `starting`, `running`, `exited`, `killed`, or `lost`. A terminal state is one-way: a late or repeated settlement cannot regress it.

At startup the controller reads non-terminal `sup_runs` rows, groups them by serialized host, and makes one `sup list` request per host. There is no periodic reconciler. A missing job directory becomes `lost`; a `failed` job becomes `lost`; a `settled` job recovers its `rc` and up to 64 KiB of each final stream; a live job stays `running` with its pid; a job whose supervisor and command are gone becomes `lost`. A host that cannot be listed is logged and leaves its rows untouched for the next restart.

A controller restart, an ssh disconnect, or a host plugin restart does not stop a command that `sup start` already launched. The `supRun` call that was waiting for it can still fail with `phase: transport`; the durable job directory remains on the target and can be read there with `sup read` or by the next startup reconciliation.

## Dashboard

The dashboard reads only `sup_runs`; local `ctx.shell` commands belong to the host and are not indexed here. It serves `/api/stats`, `/api/executions`, and `/api/execution?id=...`; output is loaded only by the detail endpoint. There is no `observe`, live-execution merge, or remote-settlement feed.

## Deployment

The controller may be restarted without touching running commands, but a process-manager stop must signal the controller process only. With supervisord, set `stopasgroup=false`, `killasgroup=false`; with systemd, use `KillMode=process`. A cgroup or process-group kill reaches every detached supervisor and command the service started. Do not run the controller as PID 1 in a container: PID 1 inherits orphaned children, so a signalled init takes the supervisors with it.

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

`scripts/build-static.sh --target x86_64-unknown-linux-musl` builds both binaries and refuses an artifact with `PT_INTERP`. The same script builds `aarch64-unknown-linux-musl`; the release `dsh-runner-sup` is about 0.42 MB. CI runs `cargo fmt --check`, `cargo test`, and a release build for `runner-rs`; `just check` itself does not run cargo.

```sh
bash packages/shellout/scripts/accept-l1.sh --sup packages/shellout/runner-rs/target/debug/dsh-runner-sup
bash packages/shellout/scripts/accept-l2.sh --svc packages/shellout/runner-rs/target/debug/dsh-shellout-runner
bash packages/shellout/scripts/accept-l3.sh --host mint-dev-2700x-worker-3 --tmux
```

L1 passes 202 checks against the supervisor binary alone. L2 passes against the real controller with `stub-ssh.sh`, including format negotiation, environment, streaming, idempotent offsets, base64 bytes, and kill. L3 passed short, long, cancel, environment, streaming, and restart scenarios against `mint-dev-2700x-worker-3` on 2026-11-21. The native `dsh-bash-local` A17 smoke (`printf native-ok`) returned stdout `native-ok` and exit 0; the L3 script itself drives the supervisor plane. L3 needs a real ssh target and refuses to use a production path.
