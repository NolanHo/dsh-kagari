# DSH-shellout — Specification

Status: historical (superseded by execution-plane.md on 2026-11-20)

This file is the contract written on 2026-10-24 for the 0.2 shell path. It is kept for the parts that still describe something real: the problem the plane was built for (§1), the goals that still hold (§2), the host seam contract (§5.1, §5.2), the frame format that still carries the controller socket (§5.3), the local mirror (§5.4), the security rules (§5.6), and the behaviour table (§6). Paths, flags, the supervisor verbs, failure phases and restart rules live only in [execution-plane.md](execution-plane.md).

The transport this contract describes, the boot handshake that went with it, and the composition-row switch that enabled it were removed on 2026-11-20. The plane now forwards one `supRun` per host command to one supervisor process, and the local `exec` path it keeps is summarized in [execution-plane.md](execution-plane.md) under "Local compatibility".

---

## 1. Problem

An agent harness runs agent-issued shell commands inside its own Node process. Every such command creates a managed process group that the harness must own: it spawns it, captures its output, observes when it exits, and — crucially — decides when the **group** is empty, because a command that leaves a descendant behind keeps the group alive after the direct child exits.

That ownership work shares one event loop with everything the product does: sessions, model streaming, the web server, and every user-facing request. A defect or a heavy workload in the execution path therefore degrades the whole product. Observed failure class: a liveness check that walked the process table on every heartbeat pinned one core for hours, and history requests that normally take a fraction of a second took tens of seconds. The heartbeat itself is fixable in place; the structural problem is that execution and UI share a fate.

## 2. Goals

1. **Isolation.** The harness process owns no agent-issued OS processes. Spawning, output capture, exit observation, process-group liveness, and termination all happen in a separate runner process with its own event loop. An execution-side bug, flood, or leak cannot block the host.
2. **Behavioural equivalence.** A command executed through the runner behaves, from the engine's point of view, like one executed locally: same output bytes, same exit facts, same timeout and cancellation semantics, same spill paths, same error shapes.
3. **Small surface.** No edits to harness packages: this project is a plugin (two packages plus a runner). The only host-side change is composition configuration.

## 3. Non-goals

- **PTY terminals.** Interactive terminal sessions stay in the host. They have a different risk profile (bidirectional, latency-sensitive, screen state) and are out of scope.
- **Non-shell process sources.** MCP servers, language servers, ACP/Codex/Claude subagent CLIs, the PTC runtime, and package-manager runs stay where they are. They do not perform process-table liveness polling; moving them is a separate decision.
- **Scheduling and containers.** Neither belongs to the plane; a fan-out scheduler is a separate service.
- **Windows.** First release targets Linux/macOS POSIX semantics. Windows support is a follow-up.

## 4. Architecture

[execution-plane.md](execution-plane.md) owns the architecture, the process roles, the package roles and the deployment; this contract no longer restates them.

## 5. Contracts

### 5.1 Host seam fidelity

The host plugin subclasses the harness `ShellExecutor` service and must satisfy the seam's documented behaviour:

- `sandboxMode` reports the mode the runner's executor reports (learned at handshake), or `undefined` when it does not sandbox.
- `resolve(request) → ShellExecSpec` is **synchronous**. It applies this executor's defaults and caps from the handshake descriptor, using the formula in §5.2. It never performs I/O.
- `execute(spec) → Promise<ShellExecution>` publishes a live handle. It throws only for a preparation failure or a caller cancellation before process publication; a returned handle's `done` never rejects.
- `ShellProcess`:
  - `readOutput()` — consuming delta over stdout (with a stderr section), `lossy` flags, and `stdoutSpillPath`/`stderrSpillPath` when the runner keeps a complete stream file.
  - `observed.stdout` / `observed.stderr` — non-consuming, offset-based readers over the same captured streams.
  - both are **synchronous** and are served from a local mirror (§5.4).
  - `kill()` — idempotent; `false` when the execution already finished.
  - `done` — resolves once, after the terminal facts are available.
  - `status`, `exitCode`, `signal`, `sandbox` — mirror the runner's terminal facts.
- `ShellExecution.result()` — the foreground projection: split streams, exit facts, and the `timedOut`/`aborted` classification.

### 5.2 Resolution formula

Given the runner descriptor `{ cwd, timeoutMs, maxTimeoutMs, maxOutputBytes }` and a request:

```
workdir        = request.workdir ?? descriptor.cwd
timeoutMs      = request.timeoutMs ?? descriptor.timeoutMs
timeoutMs      = min(timeoutMs, descriptor.maxTimeoutMs)        // invalid values throw
onExpiry       = request.onExpiry ?? 'kill'
stdoutMaxBytes = request.stdoutMaxBytes ?? descriptor.maxOutputBytes
```

The runner re-applies its own authoritative resolution before spawning; the host's value is a caller-visible default, and the two must agree for every request that does not carry an override. A request field that is not a positive finite number must throw the same way the local executor throws.

### 5.3 Wire protocol

Transport: a Unix domain socket (`$DSH_HOME/shellout/control.sock`, mode `0600`), newline-free length-prefixed JSON frames: `[u32 big-endian length][UTF-8 JSON]`. No binary frames: every value crossing the wire is text, so a single JSON encoding is sufficient. Maximum frame size is negotiated (default 8 MiB); an oversized frame is a protocol error and closes the connection.

Envelope:

```jsonc
{ "id": 17, "kind": "req" | "res" | "err" | "evt", "method": "exec", "payload": { } }
```

- `req` — host → runner; `id` is unique per connection.
- `res` / `err` — runner → host, echoing `id`; `err` carries `{ code, message, detail? }`.
- `evt` — runner → host, unsolicited; `method` names the event.

The protocol version is `2.0` and a mismatch is fatal, never negotiated down. The method vocabulary is defined by `dsh-shellout-protocol`; the supervisor's own verbs belong to [execution-plane.md](execution-plane.md#per-command-supervisor).

Error codes: `protocol`, `version`, `unknown-execution`, `busy`, `rejected` (admission refused), `internal`. An `err` frame for a request the host no longer tracks is logged and ignored.

Ordering: the runner sends `settled` **after** the final output bytes are readable through `readOutput`/`readStream`, so a host that reads until `settled` never misses a tail.

### 5.4 Local mirror (host)

`readOutput()` and `observed.*` are synchronous, so the host keeps a bounded mirror per execution:

- A poller requests `readStream` at the mirror's high-water offset every `mirrorPollMs` (default 150 ms) and appends to a bounded buffer (default 1 MiB, configurable).
- `observed` reads are served from the retained window. An offset below the retained head yields `lossy: true` with the spill path — which the seam already permits.
- `spillPath` names the complete stream in the host's configured `spillDir`, which outlives the runner's ephemeral state directory; a capture that is gone is reported as `lossy`, never as a clean empty read. A stream that did not exceed its in-memory cap has no file, and the runner reclaims the files it owns after `--spill-retention-ms` or its `--spill-max-bytes` budget.
- `readOutput()` consumes from a cursor over the same bytes, appending a stderr section exactly as the local executor does.
- Before `done` resolves, the poller performs one final drain so no tail is lost; `settled` is only handled after that drain.

### 5.5 Lifecycle

Paths, flags and restart rules for the controller and for the per-command supervisor live in [execution-plane.md](execution-plane.md). The host plugin's own bounds remain:

- **Executor restart** → supervised commands keep running. A replacement executor re-adopts every shim whose recorded start time still matches. A process-group id alone is never treated as proof of ownership — only the recorded supervisor identity is.
- **Runner unavailable at startup** → after `connectRetryMs` (default 10 s) the plugin logs one warning naming the socket and mounts the stock in-process executor, so the agent keeps a working shell. `fallback: 'none'` restores fail-loud behaviour. The fallback is a startup decision and is never silent.
- **Connection lost at runtime** → `disconnectGraceMs` (default 10 s) to recover. A reconnect keeps the executions the runner still holds, reconciled against the handshake list, which carries each execution's terminal facts so a settlement announced while the host was away is not lost; otherwise they settle as `killed` with the provider note and later commands run in-process until reconnected. The window must exceed the worst-case executor restart, or a merely slow restart is reported as a lost runner.
- **Concurrency limit** → the runner admits at most `maxConcurrent` executions (default 64), counting spawns still in admission, and refuses beyond that; the host surfaces the refusal as a preparation failure. A duplicate in-flight `operationId` is refused the same way.

### 5.6 Security

- The socket lives under `$DSH_HOME` (already `0700`), is created `0600`, and is refused if it exists with a different owner.
- The same user id is **not** a security boundary between host and runner; the protocol assumes a single trusted user, exactly like the harness's local executor. Document this explicitly.
- The runner spawns with the same environment scrub, executable resolution, and sandbox policy the harness applies locally. It never widens them.
- No new listening TCP socket; no network egress.

### 5.7 Configuration

The host plugin keys and their defaults belong to [execution-plane.md](execution-plane.md) under "Host plugin"; the `shell` tool schema belongs to [host/README.md](../host/README.md).

## 6. Behaviour table

| Situation                                              | Required behaviour                                                                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Command exits 0                                        | `status: 'exited'`, `exitCode: 0`; `result()` resolves with split streams                                                   |
| Command exits nonzero                                  | Same, with the code as `exitCode`; not an error                                                                             |
| Killed by signal                                       | `status: 'killed'`, `signal` set; `result()` resolves (not rejects)                                                         |
| Timeout with `onExpiry: 'kill'`                        | Runner kills at the deadline; `result().timedOut === true`                                                                  |
| Timeout with `onExpiry: 'none'`                        | Execution keeps running; no kill                                                                                            |
| `signal` aborted before spawn                          | `execute` throws without creating a process                                                                                 |
| `signal` aborted after publication                     | The runner kills the group; `result().aborted === true`                                                                     |
| Spawn failure (bad cwd, missing exe)                   | `execute` throws the preparation error                                                                                      |
| Spawn still starting after the `go` verdict            | `execute` returns the handle; the command runs once and settles with its real status (never a refusal the host would retry) |
| Output exceeds the cap                                 | Non-lossy reads up to the cap; beyond it `lossy: true` (a truncated capture has no complete file, so no `spillPath`)        |
| Executor restarts mid-execution                        | The command keeps running; the host settles it with its real exit code                                                      |
| Executor is replaced and no longer holds the execution | `done` resolves, `status: 'killed'`, stderr carries `shellout: runner lost`                                                 |
| Duplicate `exec` (same operation)                      | One process; same `executionId` returned (a duplicate while the first is still being admitted is refused)                   |
| `kill` after settlement                                | Returns `{ requested: false }`                                                                                              |

## 7. Acceptance criteria

The unit criteria below still run in this tree; the end-to-end criteria moved to the supervisor and controller scripts.

1. **Unit: protocol.** `pnpm test --filter dsh-shellout-protocol` — frame round-trip, oversized frame rejection, version mismatch, malformed JSON.
2. **Unit: mirror.** `pnpm test --filter dsh-shellout` — consuming vs non-consuming reads, lossy boundary, stderr section format, final drain before settlement.
3. **Contract: host seam.** `pnpm test --filter dsh-shellout` runs the seam behaviour table (§6) against a fake runner: exit codes, signals, timeout policies, abort, spawn failure, duplicate exec, kill-after-settle.

Supervisor, controller and real-ssh acceptance live in `../scripts/accept-l1.sh`,
`../scripts/accept-l2.sh` and `../scripts/accept-l3.sh`; [execution-plane.md](execution-plane.md#build-and-acceptance)
owns them.

## 8. Out of scope (explicit)

PTY terminals, non-shell process sources, Windows, resource quotas (cgroups), metrics/tracing endpoints. Each is a follow-up with its own spec.
