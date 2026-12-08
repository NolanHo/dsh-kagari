# Rust runner

Status: current

The execution plane, written in Rust. It speaks protocol `2.0` over the controller socket and
serves the `shell` tool's per-command supervisor plane. `ctx.shell` and `bash` belong to the
host's native `dsh-bash-local` executor and do not appear here.

## What it does

The controller resolves a host, validates the command/script, installs `dsh-runner-sup`, and
starts one detached supervisor per command. The supervisor owns everything that is
operating-system work:

| Concern          | Implementation                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment      | fixed baseline first, then v2 `KEY\0VALUE\0` block; `DSH_JOB_ID` is not overridable                                                                                             |
| Process creation | supervisor calls `setsid` and forks the command into its own process group                                                                                                      |
| Output capture   | append-only `stdout`/`stderr` files under `<root>/jobs/<name>/`                                                                                                                 |
| Deadline         | supervisor enforces `deadline_ms`; `0` means none                                                                                                                               |
| Termination      | `SIGTERM` to the group, then `SIGKILL` after five seconds                                                                                                                       |
| Facts            | `rc`, `state`, `pid`, `start_ticks`, `timed_out`, and the job directory mtime                                                                                                   |
| Streaming        | `supRead` returns a progress slice from an absolute byte offset; `supRun` starts and drains both in parallel; one connection dispatches reads and control requests concurrently |
| Environment file | `<job>/env`, mode 0600, written before `cmd`; never printed by `list`/`read`                                                                                                    |
| Ownership        | one controller per state directory, claimed with `flock` on `<state>/.lock`                                                                                                     |
| Recovery         | startup reconciliation reads non-terminal `sup_runs` rows and makes one `sup list` per host                                                                                     |
| Dashboard        | reads only `sup_runs`; no live registry or local execution rows                                                                                                                 |

The controller holds no sessions, model connection, or harness dependency. The separate
`--mode hub` owns the read-only dashboard and opens history read-only. See
[execution-plane.md](execution-plane.md) for roles, paths, flags, the supervisor verbs and
restart rules.

## Build and run

```sh
cargo build --release --manifest-path runner-rs/Cargo.toml
DSH_HOME="$PWD/.runtime" ./runner-rs/target/release/dsh-shellout-runner \
  --cwd "$PWD"
DSH_HOME="$PWD/.runtime" ./runner-rs/target/release/dsh-shellout-runner \
  --mode hub --listen 127.0.0.1:3001
```

Supervisor unit:

```ini
[program:dsh-runner]
command=/opt/dsh-shellout/dsh-shellout-runner --socket /srv/dsh/shellout/control.sock --state /srv/dsh/shellout/state --history /srv/dsh/shellout/history.sqlite --cwd /srv/dsh/app
autostart=true
autorestart=true
startsecs=1
; The supervisor signals the controller process only. Supervised commands live
; in detached processes the controller started; a group signal would kill them.
stopasgroup=false
killasgroup=false
```

[execution-plane.md](execution-plane.md#deployment) owns why the group must be left alone and
what else the deployment has to guarantee.

## Acceptance

The binary is exercised by L1 (supervisor alone), L2 (controller plus `stub-ssh.sh`), and L3
(real ssh target). The scenarios cover exact bytes, non-UTF-8 base64 delivery, environment
application, progress reads before settle, deadline/kill facts, tmux, format negotiation, and
restart.

## Boundaries

- **Linux controller.** The supervisor also builds for macOS; the controller's process identity
  implementation is Linux-only.
- **No confinement.** The supervisor executes the argv/script it is given; sandbox policy
  belongs to the caller.
- **No local `exec`.** Only `shell`-tool supervisor methods exist; `exec`, `readStream`,
  `readOutput`, `kill`, `state`, `observe`, `snapshot`, and `history` are removed.

## Testing

```sh
cargo test --manifest-path runner-rs/Cargo.toml
bash ../scripts/accept-l1.sh --sup runner-rs/target/debug/dsh-runner-sup
bash ../scripts/accept-l2.sh --svc runner-rs/target/debug/dsh-shellout-runner
```
