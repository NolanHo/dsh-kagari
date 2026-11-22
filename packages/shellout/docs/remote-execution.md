# Remote execution

Status: historical (superseded by execution-plane.md on 2026-11-20)

This file described the ssh-attach transport: `dsh-shellout-runner --mode attach`, `--mode stdio`, boot adoption, a per-host `<version>-<arch>/runner` cache, and `tty: true` (`ssh -tt`). All of them were removed on 2026-11-20. A host command is now one `supStart`/`supRead` call (or `supRun`) per invocation, carried by a short ssh request that starts `dsh-runner-sup`, which the controller installs once per host for its process lifetime; [execution-plane.md](execution-plane.md) is the only architecture source.

Two parts are still worth reading: the ownership boundaries, which did not change, and the measurements taken before the refactor. Do not read the prose as a description of the current plane.

## Boundaries

| Concern                                  | Owner                                           |
| ---------------------------------------- | ----------------------------------------------- |
| Host resolution, `ProxyJump`, keys, port | ssh                                             |
| Single-script upload                     | the `shell` tool request (`supStart`/`supRead`) |
| Multi-file/workspace synchronization     | the agent's `bash` (`rsync`/`git`)              |

Process roles belong to [execution-plane.md](execution-plane.md#roles), not here. The execution core never mirrors a directory: one local script rides inside the call, and a directory, imports, or a workspace is synchronized by the caller before execution. The `shell` tool's parameters belong to [host/README.md](../host/README.md).

## Historical measurements (before 2026-11-20)

Host names, machine names and addresses in the measured examples below are reserved placeholders (`*.example.test`, `192.0.2.10`), not the endpoints that were measured. Every measurement, exit status, count and quoted tool output is the one from the original sessions, unchanged.

Measured on one host both tools could reach (`worker-1.example.test`), same commands, same working directory. "Code" is the caller's process exit status, which is what a tool result depends on.

| case                        | ssh-attach plane                     | rexec                                                                                  |
| --------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| `echo hello`                | stdout `hello\n`, code 0             | stdout `hello\n`, code 0, stderr carries `Remote PID: …` and `✓ Remote process exited` |
| `pwd`                       | `/tmp` (the requested directory)     | `/root`                                                                                |
| `exit 1`                    | code **1**                           | code **0**, the failure only appears as text                                           |
| `printf 'a\nb\n' \| wc -l`  | `2`                                  | `2`                                                                                    |
| two streams                 | stdout `out-line`, stderr `err-line` | stdout `out-line`, stderr `Remote PID: …` + `err-line`                                 |
| partial output then failure | stdout `partial`, code **42**        | stdout `partial`, code **0**, `✗ … code 42` in text                                    |
| `sleep 2; echo slept`       | `slept`, code 0                      | `slept`, code 0                                                                        |
| directory sync              | identical `md5sum` listing           | identical `md5sum` listing                                                             |

Two differences decide a tool result: the plane returns the command's real exit status and keeps the two streams apart, while rexec reports success and puts the outcome in text. A third difference is availability: on `worker-2.example.test`, rexec refused to connect (`TCP connecting to 127.0.0.1:27001: Connection refused`) while the same host answered every case here, because the plane uses the account's own `ssh` rather than its own tunnel.

### What the old path got wrong, found while comparing

- **Exit status swallowed.** `rexec host run -- 'exit 1'` exits **0**; the failure is text on stderr, so any caller that checks the process status sees success.
- **`ProxyCommand` ignored.** `ssh mac-1.example.test` reaches the machine through the SOCKS proxy in the account config, while `rexec mac-1.example.test run` times out connecting to `192.0.2.10:22` directly. Any host reached through a proxy, tunnel, or `-J` chain written as a `ProxyCommand` is unreachable this way.
- **Its own tunnel breaks where ssh works.** On `worker-2.example.test` it reported `TCP connecting to 127.0.0.1:27001: Connection refused` while the same host answered every case here through the account's ssh.
- **Directory sync deletes by default.** `do_sync` passes `--delete` for a directory, so a source that lost a directory removes it on the host.
- **Progress text on stderr.** `Remote PID: …` and `✓ Remote process exited` share the stream the caller reads for diagnostics.

## Boundaries that still hold

- **No managed CPython.** A host runs its own interpreter; the plane downloads no runtime.
- **A Linux account that can run the supervisor.** The target receives `<remote-root>/bin/sup` and runs it, so the account needs a libc and `/proc`; a host that cannot is a structured `phase: install` or `phase: start` failure, not a fallback carrier ([execution-plane.md](execution-plane.md)).
- **No terminal from the `shell` tool.** The tool allocates no pty; an interactive program runs under `tmux: true`, where the controller starts a persistent session and reads its pane stream ([execution-plane.md](execution-plane.md#tmux-carrier)).

## Security

- Identity is ssh's; the controller adds no credentials and opens no listening port.
- A remote host runs anything the ssh account can run; the plane does not pretend to sandbox beyond the policy the host already passes.

## Non-goals

- Replacing `rsync`; workspace sync stays an agent action.
- Windows remotes.
- Multi-host fan-out schedulers; one `shell` call targets one host.
