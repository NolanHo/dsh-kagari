# Retired: the local `ctx.shell` execution path bypassed the per-command supervisor

Status: retired 2026-11-21 by
[the sup environment/streaming/native-bash design](../designs/20261121-sup-env-stream-native-bash.md).
Relates to [the execution-plane ADR](../adrs/20261120-execution-plane-supervisor.md).

The 2026-11-20 redesign made `dsh-runner-sup` the single execution carrier of the `shell`
tool, while `bash` and every other `ctx.shell` consumer kept the older local path:
`startLocalDirect` ran foreground commands in the host process with pipes, and
`registry`/`exec`/`shim`/`capture` kept background commands on the controller's own executor.
Two local implementations remained, and the redesign's code-volume target was unmet.

The design replaced that exception instead of maintaining it:

- `ctx.shell` belongs to the host-native `dsh-bash-local` executor. A shellout failure cannot
  take the session's basic command execution with it because `bash` no longer passes through
  this plugin.
- The controller serves only the `shell` tool's supervisor plane: `supStart`/`supRead`/
  `supRun`/`supKill`, the `sup_runs` index, and the optional dashboard. The `exec`,
  `readStream`, `readOutput`, `kill`, `state`, `observe`, `snapshot`, and `history` methods
  and their local registry are deleted.
- `packages/shellout/runner-rs/src` measures 6507 lines, below the 6920-line pre-redesign
  baseline. The remaining failure-response work is tracked by the design's acceptance items,
  not by this debt.

Production `dsh-web` is still not restarted solely to evaluate this retirement.
