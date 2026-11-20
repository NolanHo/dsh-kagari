# DSH-shellout

Out-of-process shell execution for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). A controller service owns the socket, history, and optional dashboard; a tiny per-command supervisor owns each command's process group and exit facts; the host plugin keeps the harness `ctx.shell` seam and adds a named-host `shell` tool.

```
dsh-web (host plugin)
  ctx.shell / bash ── exec ───────────────┐
  shell(host=...)  ── supRun / supKill ───┤
                                          ▼
                       dsh-shellout-runner (controller)
                         unix socket · history.sqlite
                         optional dashboard :3979
                              │
              ┌───────────────┼────────────────┐
              ▼               ▼                ▼
        local bin/sup    ssh bin/sup      tmux session
        jobs/<name>/     jobs/<name>/      tmux/<name>/
```

## Why

The harness owns every process it spawns: capture, exit observation, and process-group liveness. Running that in the host's event loop couples agent output to liveness checks, deadlines, and transport errors. The controller service moves that work out of process. The per-command supervisor then makes each command independent of the controller connection: it is the command's parent, so it can `waitpid`, enforce a deadline, and record the real exit status in files.

The controller is `dsh-shellout-runner`. It serves the unix socket, keeps sqlite history, can serve the dashboard in the same process with `--listen`, and still implements the local `exec` protocol used by `ctx.shell` and `bash`. The supervisor is `dsh-runner-sup`: five positional verbs, standard library and libc only, no JSON, no async runtime, no database.

## Execution paths

| Caller                     | Wire method          | Carrier                                   | Durable state               |
| -------------------------- | -------------------- | ----------------------------------------- | --------------------------- |
| `ctx.shell`, `bash`        | `exec`, `readStream` | local shim (`registry/exec/shim/capture`) | `<state>/<executionId>/`    |
| `shell` tool, named host   | `supRun`, `supKill`  | `sup` on the target                       | `<host-root>/jobs/<runId>/` |
| `shell` tool, `tmux: true` | `supRun`, `supKill`  | tmux session `dsh-<runId>`                | `<host-root>/tmux/<runId>/` |

The `shell` tool never runs a command locally. Local commands belong to `bash`, which uses the retained `exec` path. A command started with `sup` keeps running when the controller or the ssh connection goes away; the `supRun` call that was waiting for it can return `phase: transport`, and a later tool call cannot recover that result. The job files remain on the target for an operator or for startup reconciliation.

## Enable it

1. Start the controller under a process manager: use [examples/dsh-runner.supervisor.conf](examples/dsh-runner.supervisor.conf). It runs one `dsh-shellout-runner` with `--socket`, `--history`, `--state`, `--cwd`, and `--listen 127.0.0.1:3979`; there is no separate hub program. `stopasgroup=false` and `killasgroup=false` are required because the controller starts detached supervisors.
2. Point the host profile at the controller and list the hosts the `shell` tool may use: [examples/host-profile.cordis.patch.yml](examples/host-profile.cordis.patch.yml). The profile sets `hosts` and nothing selects a separate transport.
3. Restart the host once. `ctx.shell` keeps the local `exec` path, and `shell` calls now run through `supRun`.

[examples/runner-profile.cordis.patch.yml](examples/runner-profile.cordis.patch.yml) is retired: a cordis runner profile is no longer an execution-plane service. The controller is a binary started by a process manager.

## Verify

```sh
bash packages/shellout/scripts/accept-l1.sh --sup packages/shellout/runner-rs/target/debug/dsh-runner-sup
bash packages/shellout/scripts/accept-l2.sh --svc packages/shellout/runner-rs/target/debug/dsh-shellout-runner
bash packages/shellout/scripts/accept-l3.sh --host mint-dev-2700x-worker-3 --tmux
```

L1 runs 165 checks against the supervisor binary with no service, DSH, network, or ssh. L2 runs the real controller with `stub-ssh.sh` and asserts the ssh call count for short, failing, and long-kill scenarios. L3 uses a real ssh target for short, long, cancel, tmux, and restart scenarios; it refuses to touch a production path. L1 and L2 pass; L3 passed against `mint-dev-2700x-worker-3` on 2026-11-20, with `--tmux`.

Build both binaries for a musl target:

```sh
packages/shellout/scripts/build-static.sh --target x86_64-unknown-linux-musl
packages/shellout/scripts/build-static.sh --target aarch64-unknown-linux-musl
```

The script refuses a dynamically linked artifact. The release `dsh-runner-sup` is about 0.42 MB. CI runs `cargo fmt --check`, `cargo test`, and a release build for `runner-rs`; `just check` itself does not run cargo. The macOS process-identity code exists in the supervisor but was not run in this environment.

## Local compatibility

The `exec`, `readStream`, `hello`, and settlement protocol remains for `ctx.shell` and `bash`. The `registry`, `exec`, `shim`, and `capture` modules still back that path and are not deleted. The design's A17 target of removing at least 3000 lines is not met. Removing local execution compatibility is a separate change.

## Layout

| Package     | Role                                                             |
| ----------- | ---------------------------------------------------------------- |
| `protocol`  | Wire types, framing, version negotiation                         |
| `host`      | Host plugin: `ctx.shell` over `exec`, `shell` tool over `supRun` |
| `runner-rs` | Rust controller and per-command supervisor                       |
| `runner`    | Node implementation of the execution protocol, retained          |
| `testapp`   | Harness fixture                                                  |

`docs/execution-plane.md` owns the controller flags, exact state paths, five supervisor verbs, tmux carrier, failure phases, and restart rules. `host/README.md` owns the `shell` schema and forwarding.

## Development

```sh
pnpm --filter dsh-shellout build
pnpm test
pnpm typecheck
```

## License

Apache-2.0.
