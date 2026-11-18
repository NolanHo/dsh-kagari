# Remote execution

> Host names, machine names and addresses in the measured examples below are
> reserved placeholders (`*.example.test`, `192.0.2.10`), not the endpoints that
> were measured. Every measurement, exit status, count and quoted tool output is
> the one from the original sessions, unchanged.

The runner supervises commands on the machine that hosts DSH. This document
defines the second plane: running the same protocol against a host reached over
SSH, with the same supervision, settlement facts and durability. There is no
separate remote tool surface: `shell`, `python` and `node` take a `host`
parameter, and `shelloutHosts` is the shared transport service.

## Boundary

| Concern                                                  | Owner                              |
| -------------------------------------------------------- | ---------------------------------- |
| Host resolution, `ProxyJump`, keys, port                 | ssh                                |
| Single-script upload                                     | `shelloutHosts` (`ssh`/`cat`)      |
| Multi-file/workspace synchronization                     | the agent's `bash` (`rsync`/`git`) |
| Process supervision, output capture, settlement, history | runner                             |

The execution core never mirrors a directory. One local script is uploaded
inside the call; a directory, imports, or a workspace must be synchronized by
the caller before execution.

## What goes wrong today, and why

The runner is a Linux executable. A host that cannot run it is served over its
own ssh with the same exit-status and split-stream result, but without
adoption or history. That is a visible mode, not a silent fallback.

## How this design avoids the old failures

- **One artifact for every host.** `../scripts/build-static.sh` produces a
  `static-pie` musl binary (~3 MB) with `zig` as the C toolchain for vendored
  SQLite, so no system package is needed to build it and no libc is needed to
  run it. The same file serves the local plane and every remote host, and attach
  refuses to push a controller that carries a `PT_INTERP` segment.
- **The binary travels over the channel it will use.** The first attach pushes
  the bytes through the same ssh connection (`cat > …`), verifies `sha256`, and
  renames into place. No release host, no egress requirement, no version skew
  between "what we downloaded" and "what we run".
- **Versioned cache per host.** `~/.dsh-shellout/bin/<version>-<arch>/runner`,
  so an upgrade is a new directory and a rollback is the previous one.
- **No rsync dependency.** Uploading one script uses `mkdir`, `cat` and
  `chmod`; workspace sync is an explicit agent action.

## The `shell` tool: naming a host

`bash` runs on this machine by definition. A deployment with more than one
machine adds the `shell` tool, which requires a `host` naming an entry under the
plugin's `hosts` configuration. Local commands stay on `bash`; `shell` has no
local branch, so there is one local tool and one remote tool. Python and node
take the same `host` value through the `shelloutHosts` service.

```yaml
hosts:
  gpu-a:
    target: root@gpu-a.example # ssh alias or user@host
    ssh: ["ssh", "-i", "/root/.ssh/key", "-p", "2222"]
    root: /root/.dsh-shellout # defaults to the account's ~/.dsh-shellout
    cwd: /workspace # defaults to the account's home
```

An unknown alias is refused with the closest configured names. It is never
attempted: a typo must not reach a different machine. A host execution also
drops this controller's `PATH`, `HOME`, `TMPDIR`, `PWD`, `SHELL`, and `HOSTNAME`,
which describe a different machine.

`script` uploads one local file to a per-execution directory and removes it
after the command. `sync` is gone: multi-file workspace sync belongs to the
agent's `bash` command, not to the execution core.

### A terminal, when a program needs one

`tty: true` attaches a terminal — `ssh -tt` on a host, `script` locally — for
interactive prompts and full-screen programs. It is a different contract from the
rest of the tool, and the difference is stated rather than hidden:

- Output is one merged stream carrying control sequences; `stderr` cannot be
  separated from it, so the result is marked merged.
- A terminal run is bound to this connection. Nothing is indexed, nothing is
  adopted after a drop, and a runner-managed uploaded script is removed after
  the call. Local terminals are not part of this tool.
- The deadline kills the process group, not one process.

Everything else — exit status, host selection, alias checking — behaves as it
does without a terminal.

## Transport

`--mode stdio` runs the executor protocol on stdin/stdout instead of a unix
socket. Frames are the identical `[u32 length][JSON]` contract.

```
dsh host plugin ──unix socket──▶ local executor
                                     │
                                     └──ssh──▶ dsh-shellout-runner --mode stdio --state ~/.dsh-shellout/state
                                                   └──▶ shim ──▶ command
```

`ssh` supplies identity, `ProxyJump`, keepalives and host keys; the runner never
listens on a TCP port, so there is nothing new to authenticate.

**Bridge or become.** On start, stdio mode asks the host's unix socket
(`<state>/control.sock`) whether an executor already owns this state directory:

- it answers → the connection is bridged onto it, so several sessions share one
  supervisor and one history;
- nobody answers → this process takes the state lock and becomes the executor.

This reuses the existing single-owner rule: a second executor on the same state
directory is refused, and a bridge is just another client.

## Durability across the connection

The shim is the parent of the command, so the guarantees already documented for
the local plane hold unchanged:

| Event                                 | Command                                                    | History                                     | Dashboard                             |
| ------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- | ------------------------------------- |
| ssh connection drops                  | keeps running (shim owns it)                               | intact                                      | remote rows resume on the next attach |
| remote executor killed                | keeps running; the next attach adopts it by pid+start time | intact                                      | idem                                  |
| owner dies while a session is bridged | keeps running; the next attach serves the state root again | intact                                      | resumes after that attach             |
| remote host reboots                   | lost (processes are gone)                                  | rows reconcile to `lost` on the next attach | visible as `lost`                     |

The reconnect path is the existing settlement replay plus the handshake's
terminal facts — no new state machine.

## Attaching from a controller

```sh
dsh-shellout-runner --mode attach --host <alias> [--ssh "ssh -J jump"] [--remote-root <path>]
```

`--mode attach` performs the bootstrap below and then bridges its own stdin and
stdout to the remote executor, so any client that could speak to a local socket
can speak to a remote host by spawning this command instead. The transport is a
plain argv (`ssh` by default, `{host}` substituted where it appears), which also
makes the whole sequence testable without an sshd: `../scripts/fake-remote.sh`
executes the remote command locally, and `tests/attach.rs` drives the real
binary through it.

The protocol answers `history { limit }` with the host's recent settlements, so
a controller that attaches after the fact still sees what ran there. The rows
live with the host — that is where the state directory and the shim facts are —
so a controller reading them asks the host rather than opening its database.

## Bootstrap protocol

Attach performs, in order, each step separately diagnosable:

1. `uname -sm` → `linux-x86_64` / `linux-aarch64`; anything else is a clear
   refusal, never a silent fallback.
2. Probe the state root: `--remote-root`, else the host's `$DSH_SHELLOUT_HOME`,
   else `~/.dsh-shellout`, else `/tmp/dsh-shellout-<uid>` when the home is
   read-only and no root was named.
3. If the probe found no cached binary, push the local static binary, verify
   `sha256`, `chmod 0700`, atomic rename.
4. Run the binary with `--mode status`: a `noexec` mount, a wrong arch or a
   truncated push surfaces here, with the host's own error, before any command.

The digest is checked as the bytes are written; a binary already at
`bin/<version>-<arch>/runner` is trusted because it is the one this version
pushed. Rebuilding the controller without changing its version therefore keeps
the cached copy until the version or the root changes. 5. Exec `… --mode stdio --state <root>/state` and speak frames.

Every step reports what it found, so a host that fails says which precondition
failed instead of "worker died".

## Compared with rexec on what an agent actually runs

Measured on one host both tools could reach (`worker-1.example.test`), same
commands, same working directory. "Code" is the caller's process exit status,
which is what a tool result depends on.

| case                        | this plane                           | rexec                                                                                  |
| --------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| `echo hello`                | stdout `hello\n`, code 0             | stdout `hello\n`, code 0, stderr carries `Remote PID: …` and `✓ Remote process exited` |
| `pwd`                       | `/tmp` (the requested directory)     | `/root`                                                                                |
| `exit 1`                    | code **1**                           | code **0**, the failure only appears as text                                           |
| `printf 'a\nb\n' \| wc -l`  | `2`                                  | `2`                                                                                    |
| two streams                 | stdout `out-line`, stderr `err-line` | stdout `out-line`, stderr `Remote PID: …` + `err-line`                                 |
| partial output then failure | stdout `partial`, code **42**        | stdout `partial`, code **0**, `✗ … code 42` in text                                    |
| `sleep 2; echo slept`       | `slept`, code 0                      | `slept`, code 0                                                                        |
| directory sync              | identical `md5sum` listing           | identical `md5sum` listing                                                             |

Two differences decide a tool result: this plane returns the command's real exit
status and keeps the two streams apart, while rexec reports success and puts the
outcome in text. A third difference is availability: on
`worker-2.example.test`, rexec refused to connect (`TCP connecting to
127.0.0.1:27001: Connection refused`) while the same host answered every case
here, because the plane uses the account's own `ssh` rather than its own tunnel.

## Rexec retirement

The evidence above makes the replacement defensible; retiring the old path is a
deployment step, not a code edit here:

The current tree has no model-facing `rexec_*` tools. `shell`, `python`, and
`node` accept a configured `host`; the host service owns the transport. The
rexec binary may remain on disk for an operator, but it is not part of the
agent surface. The capability boundaries above stay in the operator's view.

## What rexec does, and where each piece stands now

Every capability the old path offered, checked against this plane so the switch
is one step rather than a migration:

| rexec                              | here                                                          | state                                                            |
| ---------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------- |
| `run` on a host                    | `shell`                                                       | verified on a Linux host and on macOS                            |
| `run --sync from:to`               | caller `bash`/`rsync`                                         | by design: execution core does not mirror directories            |
| `script ./x.sh -- args`            | `script` + `args`                                             | verified on the direct-ssh path; runner path uses one upload     |
| `-p` / `user@host:port`            | `ssh` words, or the same shorthand in `target`                | verified by unit test                                            |
| `init` (install remote deps)       | probe once, then choose runner or ssh                         | verified: a non-Linux host is served without installing anything |
| `list` (ssh aliases)               | configured `hosts`, and an unknown alias lists them           | by design: a target must be deliberate                           |
| `history list/show/grep`, `attach` | per-host SQLite history, adoption, `--mode status`, dashboard | runner path; direct-ssh hosts do not expose history              |
| `--python`                         | none                                                          | dropped: a host runs its own interpreter                         |
| macOS remote                       | `mode: ssh`                                                   | verified; the runner path cannot serve a Darwin host and says so |

### What the old path got wrong, found while comparing

- **Exit status swallowed.** `rexec host run -- 'exit 1'` exits **0**; the failure
  is text on stderr, so any caller that checks the process status sees success.
- **`ProxyCommand` ignored.** `ssh mac-1.example.test` reaches the machine
  through the SOCKS proxy in the account config, while
  `rexec mac-1.example.test run` times out connecting to `192.0.2.10:22`
  directly. Any host reached through a proxy, tunnel, or `-J` chain written as a
  `ProxyCommand` is unreachable this way.
- **Its own tunnel breaks where ssh works.** On `worker-2.example.test` it
  reported `TCP connecting to 127.0.0.1:27001: Connection refused` while the same
  host answered every case here through the account's ssh.
- **Directory sync deletes by default.** `do_sync` passes `--delete` for a
  directory, so a source that lost a directory removes it on the host.
- **Progress text on stderr.** `Remote PID: …` and `✓ Remote process exited` share
  the stream the caller reads for diagnostics.

## Boundaries after rexec retires

Stated so nobody discovers them at the wrong moment:

- **No managed CPython.** `rexec <host> script --python` downloads a runtime; this
  plane runs commands and copies trees, and a host needs its own interpreter.
- **Linux hosts only.** The controller binary is a static musl executable built
  for `x86_64` and `aarch64`; a macOS or Windows host would need its own build
  and its own shell semantics.
- **No interactive stdin.** A `tty` run allocates a terminal but the caller does
  not write into it; programs prompting for input still need a person.

## Degradations, stated rather than assumed

| Condition                       | Behaviour                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No `/proc` (unusual containers) | adoption cannot verify identity; executions settle from `status.json` but are never adopted — reported as `lost` on attach                                         |
| Read-only home                  | state root moves to `/tmp/dsh-shellout-<uid>` (0700, created by us and checked for ownership before every write), and history there is not durable across a reboot |
| `noexec` home                   | the push lands and `--mode status` fails to execute, which is reported with the host's own error; there is no silent fallback to `/tmp`                            |
| No `sha256sum`/`shasum`         | attach refuses: an unverified binary is not executed                                                                                                               |
| Non-Linux remote                | refused with the detected platform, by design                                                                                                                      |

## Security

- Identity is ssh's; the runner adds no credentials and opens no port.
- State root is `0700`, socket `0600`, `meta.json` and `status.json` carry the
  command's argv and cwd but never its environment values.
- The pushed binary is pinned by `sha256` of the bytes actually sent.
- A remote host can always run anything the ssh account can run; the runner does
  not pretend to sandbox beyond the policy the host already passes.
- The verify and spawn steps trust the paths the probe discovered — the ssh
  account itself is the trust boundary, and a root that is a symlink, or whose
  existing components are owned by another user, is refused before anything is
  written.

## Verifying against a real sshd

`../scripts/e2e-remote-ssh.mjs` drives the attach path over a real ssh connection to
whatever host the environment names:

```sh
DSH_SSH_HOST=root@127.0.0.1 DSH_SSH_PORT=2322 DSH_SSH_KEY=/tmp/key/id \
  node --import tsx/esm ../scripts/e2e-remote-ssh.mjs
```

A throwaway `alpine:latest` container with `openssh` installed and port 22
published is the useful case: it is a musl user space, which is exactly where a
glibc controller binary fails and the static artifact must simply work. The run
asserts the handshake, the settlement, that the captured output names the host,
and that history answers from the host.

## Test plan

- `--mode stdio` over a pipe pair: framing, request/response, settlement replay.
- Bridge: two connections to one state directory share one executor; the second
  does not take the lock.
- Bootstrapped attach to `localhost` over ssh: probe, push, verify, run a
  command, compare its exit facts with the local plane.
- Kill the remote executor mid-command over ssh; the next attach adopts and
  settles with the real exit code.
- Simulate a reboot (delete shims, keep the state directory); rows reconcile to
  `lost`.
- Static binary runs with an empty `PATH` and no `/etc/ld.so` entry.

### Why an owner is not a correctness prerequisite

Nothing a command needs lives in the process that serves the socket:

- the command's supervisor is its own shim, which writes `status.json` and the
  capture files whether or not anyone is attached;
- a timeout is enforced by that shim, from the spec it was given;
- a termination request is a file (`kill.request`) any client can write;
- **the lease is enforced by the shim too**: the executor touches
  `<state>/.boots/<bootId>` on every heartbeat, and a shim whose heartbeat is
  older than the lease TTL terminates its group with reason `lease`. A client
  that vanishes therefore loses its commands even when no executor is left to
  sweep — the same rule rexec follows when its worker outlives the connection.

So the serving process is replaceable at any moment. Losing it costs the live
event stream and leaves history rows to be reconciled by the next attach; it
does not lose an execution, and no handshake has to be replayed, because a new
session simply becomes the owner against the same state directory.

## Non-goals

- Replacing `rsync`; workspace sync stays an agent action.
- Windows remotes.
- Multi-host fan-out schedulers; one attach serves one host.
