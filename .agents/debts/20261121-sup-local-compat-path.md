# Debt: the local `ctx.shell` execution path bypasses the per-command supervisor

Status: accepted 2026-11-21. Relates to
[the execution-plane ADR](../adrs/20261120-execution-plane-supervisor.md).

The 2026-11-20 redesign made `dsh-runner-sup` the single execution carrier of the `shell`
tool: a named host — local or remote — gets one detached supervisor per command, and the job
directory under `<root>/jobs/<name>/` is the durable truth. `bash` and every other
`ctx.shell` consumer still take the older path: `startLocalDirect` runs a foreground command
in the host process with pipes, and `registry`/`exec`/`shim`/`capture` keep a background
command on the controller's own executor. The split is deliberate: a broken shellout state
must not take the session's basic command execution with it.

Accepted consequences:

- Two local implementations remain. A local foreground command is started with pipes, is not
  adoptable, is not indexed, and dies with the host process — unlike the same command issued
  through the `shell` tool, which detaches.
- The redesign's code-volume target (delete at least 3000 lines) is unmet:
  `packages/shellout/runner-rs` measures 10,323 lines against 6,920 before the redesign,
  because `exec`/`registry`/`shim`/`capture` stay for this path.
- The agent-facing surface must state the split, so a caller picks the tool on purpose:
  `bash` runs locally, `shell` with `host` runs on that host. That sentence lives in the
  `shell` tool description.

Retirement condition: `ctx.shell` gains a supervising implementation for foreground commands,
or the `bash` tool is routed through the `shell` tool. Then delete `startLocalDirect`,
`registry`, `exec`, `shim`, `capture`, and the `exec`/`readStream` wire methods, and require
the crate to fall back below the pre-redesign line count.

Production `dsh-web` must not be restarted solely to evaluate this debt.
