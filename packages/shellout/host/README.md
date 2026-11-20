# dsh-shellout host plugin

Host side of the execution plane. The plugin serves the harness `ctx.shell` seam over the controller's unix socket, and it registers a `shell` tool for named hosts when `hosts` is configured. Every `shell` call requires a host; local commands stay with `bash`.

The plugin does not execute host commands itself. It resolves a configured host alias and forwards one `supRun` request. The controller installs the per-command supervisor, starts it, reads both streams, and returns the settled result.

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

## `supRun` forwarding

`ShelloutHosts` resolves the alias, converts a `user@host:port` target to the ssh destination plus an explicit port word, and builds the request:

```text
supRun {
  runId, host: { target, ssh, root?, cwd? },
  command | script, args?, cwd?, timeoutMs, tmux?
}
```

The controller's reply is `{ stdout, stderr, exitCode, signal, timedOut, truncated }`. The tool renders it and does not expose the run id.

Cancellation is `supKill { runId }`. The plugin sends it on a second controller connection so it is never queued behind the blocked `supRun`. The controller kills the target process group or the tmux session.

Host entries are `{ target, ssh?, root?, cwd? }`, where `target` is an ssh alias or `user@host`, `ssh` defaults to `ssh -o BatchMode=yes`, `root` defaults to `$HOME/.dsh-shellout`, and `cwd` is the default working directory. `autoAliases` also accepts names from the account's ssh config.

## Local compatibility

`ctx.shell` and `bash` still use the controller's `exec` method on the same socket. The plugin mounts a `ShelloutExecutor` for that seam, including the controller's local shim path. If the controller does not answer within `connectRetryMs`, `fallback: local` mounts the stock in-process executor and logs one warning naming the socket; `fallback: none` refuses to load. This fallback concerns the local `exec` path only. The `shell` tool has no local mode and no fallback carrier.

## Configuration

The plugin fields are `socketPath`, `hosts`, `autoAliases`, `fallback`, `connectTimeoutMs`, `connectRetryMs`, `reconnectDelayMs`, `disconnectGraceMs`, `mirrorPollMs`, `mirrorRetainBytes`, `heartbeatMs`, `local`, `foregroundDirect`, `spillDir`, and `settlementLog`. `socketPath` defaults to `<DSH_HOME>/shellout/control.sock`; `local.maxTimeoutMs` defaults to 600000 and caps `timeout_ms`.

See [`../examples/host-profile.cordis.patch.yml`](../examples/host-profile.cordis.patch.yml) for a profile that disables the local sandbox row, mounts the plugin, and lists hosts. The execution plane's controller flags and state paths are in [`../docs/execution-plane.md`](../docs/execution-plane.md).

```sh
pnpm --filter dsh-shellout build
```
