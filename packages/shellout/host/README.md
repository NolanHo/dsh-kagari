# dsh-shellout host plugin

Host side of the execution plane. The plugin registers a `shell` tool for named hosts when `hosts` is configured and forwards each call to the controller over a unix socket. Every `shell` call requires a host; host-side `bash` execution belongs to the harness's native executor, and this plugin neither provides nor replaces the harness shell service.

The plugin does not execute host commands itself. It resolves a configured host alias and forwards one `supRun` request, or `supStart` plus a streaming `watchRun` for a background job. The controller installs the per-command supervisor, starts it, and owns rendering and terminal facts.

The plugin owns three independent runner connections: a **control** connection for
`supRun`/`supStart`/`supList`/`supClaim`/`supWrite`/`supResize`, a **watch** connection for
`supRead`, and a **kill** connection for cancellation. Control requests carry a local deadline
(`supList`/claim/write/kill 2s, `supStart` 30s); a long read can therefore never make a prompt
step wait for a control reply. A missing watch connection is reported as a data-plane failure; it
never silently falls back to the control connection.

## `shell` tool

| Parameter    | Type     | Required                  | Meaning                                                                              |
| ------------ | -------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `host`       | string   | yes                       | Configured alias, or a name from the account's ssh config when `autoAliases` is true |
| `command`    | string   | one of `command`/`script` | Shell command line; the controller wraps it as a `/bin/bash` script                  |
| `script`     | string   | one of `command`/`script` | One local script file; its bytes are sent as the command                             |
| `args`       | string[] | no                        | Arguments appended after the script; requires `script`                               |
| `cwd`        | string   | no                        | Existing working directory on the host; defaults to the host entry's `cwd`, then `.` |
| `timeout_ms` | number   | no                        | Deadline; default 60000, capped by the plugin's `maxTimeoutMs`                       |
| `tmux`       | boolean  | no                        | Run in a persistent `dsh-<runId>` session for programs that need a terminal          |

`command` and `script` are mutually exclusive. The tool reads `script` through the harness fs service before sending it; a directory or multi-file workspace is not uploaded. The tool description tells the model to sync multi-file workspaces separately.

A successful result is text with this shape:

```text
host: <alias>[  tmux: true]  exit: <code|"null">[ (signal NAME)][  timedOut: true]
stdout:
...
stderr:
...
output was truncated        # only when a stream exceeded the capture budget
```

The success text contains no internal job name, state value, or job-directory path. A non-zero exit is the command's result, not a tool failure, and the controller's deadline is reported as `timedOut: true`.

A structured failure is also a tool result:

```text
host: <alias>  phase: <install|start|read|kill|settle|transport>
exit: null
<one factual message>

alternative (run it yourself with the bash tool):
  ssh <alias> '<command>'
```

For a script the alternative is `ssh <alias> 'bash -s' < '<script>'`. Configuration mistakes such as an unknown host remain caller errors rather than tool results.

## Forwarding

`ShelloutHosts` resolves the alias, converts a `user@host:port` target to the ssh destination plus an explicit port word, and builds the request:

```text
supRun / supStart {
  runId, host: { target, ssh, root?, cwd?, env? },
  command | script, args?, cwd?, timeoutMs, tmux?
}
```

A foreground call waits on `supRun`; a background call uses `supStart` and then consumes
`watchRun`, a host subscription over the watch connection:

```text
watchRun { runId, streams?: ["stdout","stderr"], offsets?, maxWaitMs?, signal? }
  → { stream, nextOffset, dataBase64, settled, exitCode, signal, timedOut } ...
```

`offset` is an absolute byte offset. `watchRun` reads stdout and stderr independently, so a quiet
stream cannot delay a busy one; its default `maxWaitMs` is 15000 and callers may raise it to 30000. The host decodes `dataBase64` to text for its job display. `supRun` returns
controller-rendered `{ stdout, stderr, exitCode, signal, timedOut, truncated }`; `supRead` returns
raw base64 slices, so the host decodes them for its job display.

`hosts.stats()` exposes control/watch request counts, timeouts and active watches for diagnostics.
It contains no command text, output, or credentials.

Cancellation is `supKill { runId }`. The plugin sends it on its dedicated kill connection so it is never queued behind a control call or a blocked read. The controller kills the target process group or the tmux session.

Host entries are `{ target, ssh?, root?, cwd?, env?, envFile? }`, where `target` is an ssh alias or `user@host`, `ssh` defaults to `ssh -o BatchMode=yes`, `root` defaults to `$HOME/.dsh-shellout`, and `cwd` is the default working directory. `env` entries are sent in the v2 stdin environment block for the `sup` carrier, and exported before `exec` for the tmux carrier; `envFile` names a local `KEY=VALUE` file read by the plugin before merging explicit `env` overrides. Remote hosts receive no environment by default. `autoAliases` also accepts names from the account's ssh config.

## Local execution

`bash` is the harness's native foreground executor; this plugin does not provide or replace it. The `shell` tool has no local mode and no fallback carrier. If the controller does not answer within `connectRetryMs`, mounting logs one warning naming the socket and the named-host tool is unavailable.

## Configuration

The plugin fields are `socketPath`, `hosts`, `autoAliases`, `connectTimeoutMs`, `connectRetryMs`, `reconnectDelayMs`, `heartbeatMs`, and `maxTimeoutMs`. `socketPath` defaults to `<DSH_HOME>/shellout/control.sock`; `maxTimeoutMs` defaults to 600000 and caps `timeout_ms`.

See [`../examples/host-profile.cordis.patch.yml`](../examples/host-profile.cordis.patch.yml) for a profile that mounts the plugin and lists hosts. The execution plane's controller flags and state paths are in [`../docs/execution-plane.md`](../docs/execution-plane.md).

```sh
pnpm --filter dsh-shellout build
```
