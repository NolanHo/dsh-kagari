# DSH-shellout

Out-of-process shell execution for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The host plugin embeds the Rust execution controller in-process via N-API by default (with an optional standalone Unix-socket daemon fallback), while a tiny per-command supervisor (`dsh-runner-sup`) owns each command's process group and exit facts so running commands survive host restarts. The host plugin registers only the named-host `shell` tool; `ctx.shell` belongs to the harness's native `bash` executor.

```
dsh-web (host plugin)
  bash (native ctx.shell)          shell(host=...)
                                   │ in-process N-API (or optional unix socket)
                                   ▼
                       dsh-shellout-runner (controller core)
                         history.sqlite · supStart / supRead / supKill
                                   │
                                   └───────────────┐
                                                   ▼
                                       dsh-runner-sup start/list/read/kill/remove
                                       jobs/<name>/{env,cmd,stdout,...}
```

## Why

The harness owns every process it spawns. `bash` is the host-native foreground executor and must keep working when the execution plane is unavailable. The `shell` tool serves a different need: long commands on a configured host that outlive a dropped connection. The controller moves that work out of the host process, and the per-command supervisor makes each command independent of the controller connection: it is the command's parent, so it can `waitpid`, enforce a deadline, and record the real exit status in files.

## Execution paths

| Caller                       | Wire methods                       | Carrier                      | Durable state               |
| ---------------------------- | ---------------------------------- | ---------------------------- | --------------------------- |
| `shell` tool, foreground     | `supRun` / `supKill`               | `sup` on the target          | `<host-root>/jobs/<runId>/` |
| `shell` tool, background job | `supStart` + `supRead` / `supKill` | `sup` on the target          | `<host-root>/jobs/<runId>/` |
| `shell` tool, `tmux: true`   | `supRun` or `supStart` / `supKill` | tmux session `dsh-<runId>`   | `<host-root>/tmux/<runId>/` |
| `bash`                       | none                               | host-native `dsh-bash-local` | host process only           |

`supRead` is a pull API: one stream, absolute byte offsets, base64 payloads, and an explicit `settled` flag. Offsets are idempotent, so a reconnecting reader asks for the last offset it consumed. `supRun` is implemented as `supStart` followed by the same read loop; it applies `render.rs` to the collected bytes. `supRead` returns the raw base64 slices, which the host decodes for its job display.

In default `"auto"` mode, the host plugin loads `native/dsh_shellout_native.node` and dispatches
`sup*` requests concurrently on the embedded Rust Tokio runtime with zero socket framing,
heartbeats, or reconnect loops. When `"socket"` mode is selected (or an explicit `socketPath` is
configured, or `DSH_SHELLOUT_DISABLE_NATIVE=1` is set), the host uses separate control, data, and
kill connections to `dsh-shellout-runner` over a Unix socket. Control calls carry a local deadline
(2s for list/claim/write/resize/kill, 30s for start). See
[execution-plane.md](docs/execution-plane.md#control-and-data-planes).

Remote invocations reuse an OpenSSH control master for 60 idle seconds unless the host supplies
its own `ControlMaster`; this removes a fresh SSH handshake from every `sup` read.

## Environment

`sup start` accepts a versioned v2 stdin: `dsh-sup\t2\t<env_len>\t<script_len>\n`, followed by repeated `KEY\0VALUE\0` pairs and then the exact script bytes. A bare script remains valid for v1 callers. The supervisor clears the inherited environment, installs the fixed baseline, then applies the block; `DSH_JOB_ID` is never overridable. The block is stored as `<job>/env` with mode 0600 and is never printed by `list`/`read`.

The `shell` tool sends no environment for a remote host unless the host entry configures `env` or `envFile`. Values are verbatim; no `$VAR`, `~`, or shell evaluation happens in the supervisor.

## Enable it

1. Build `runner-rs` (`dsh-runner-sup`) and `native` (`dsh_shellout_native.node`) for in-process N-API mode (the default). If you prefer an external Unix-socket daemon (`mode: "socket"` or explicit `socketPath`), run `dsh-shellout-runner` under a process manager using [examples/dsh-runner.supervisor.conf](examples/dsh-runner.supervisor.conf) with `stopasgroup=false` and `killasgroup=false`.
2. Keep `bash` on the harness-native executor in the host profile, and point the host profile at the controller for the `shell` tool: [examples/host-profile.cordis.patch.yml](examples/host-profile.cordis.patch.yml). The shellout plugin no longer registers `ctx.shell`.
3. Restart the host once.

The legacy cordis runner profile is retired: a cordis runner profile is no longer an execution-plane service. The controller is a binary started by a process manager.

## Verify

```sh
bash packages/shellout/scripts/accept-l1.sh --sup packages/shellout/runner-rs/target/debug/dsh-runner-sup
bash packages/shellout/scripts/accept-l2.sh --svc packages/shellout/runner-rs/target/debug/dsh-shellout-runner
bash packages/shellout/scripts/accept-l3.sh --host mint-dev-6 --tmux
```

L1 runs 202 checks against the supervisor binary with no service, DSH, network, or ssh. L2 runs the real controller with `stub-ssh.sh`, covering format negotiation, environment, streaming, idempotent offsets, base64 bytes, kill, and a control request completing while a read is waiting. L3 uses a real ssh target for short, long, cancel, environment, streaming, tmux, and restart scenarios; it refuses to touch a production path.

Build both binaries for a musl target:

```sh
packages/shellout/scripts/build-static.sh --target x86_64-unknown-linux-musl
packages/shellout/scripts/build-static.sh --target aarch64-unknown-linux-musl
```

The script refuses a dynamically linked artifact. The release `dsh-runner-sup` is about 0.42 MB. CI runs `cargo fmt --check`, `cargo test`, and a release build for `runner-rs`; `just check` itself does not run cargo. The macOS process-identity code exists in the supervisor but was not run in this environment.

## Layout

| Package     | Role                                                       |
| ----------- | ---------------------------------------------------------- |
| `protocol`  | Wire types, framing, version negotiation                   |
| `host`      | Host plugin: named-host `shell` tool, native/socket client |
| `native`    | Rust N-API addon embedding the controller in-process       |
| `runner-rs` | Rust controller core, standalone socket daemon, and `sup`  |

`docs/execution-plane.md` owns the controller flags, exact state paths, five supervisor verbs, tmux carrier, failure phases, and restart rules. `host/README.md` owns the `shell` schema and forwarding.

## Development

```sh
pnpm --filter dsh-shellout build
pnpm test
pnpm typecheck
```

## License

Apache-2.0.
