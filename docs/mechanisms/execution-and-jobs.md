# Execution and jobs

Execution and jobs are separate concepts:

- an **execution surface** runs a process;
- a **job** owns the lifecycle and observation of a long-running execution.

A job is not “a bash job” or “a python job”. Any tool that registers work with
`ctx.jobs` gets the same read, wait, kill, and completion behavior.

## Execution surfaces

| Surface           | Role                                                             |
| ----------------- | ---------------------------------------------------------------- |
| `bash`            | DSH's native shell tool; foreground or promoted background       |
| `python` / `node` | kagari runner; writes a durable scratch script, then executes it |
| `shellout`        | out-of-process host execution package                            |
| `rexec`           | remote execution surface                                         |

The python/node runner writes under the DSH home's scratch directory, never in
the working tree. A foreground call is bounded; `background: true` routes the
process through the jobs registry.

## Job lifecycle

```text
tool call
  → foreground, or background registration
  → ctx.jobs.start / registered
  → output / progress / wait
  → settle (producer, kill, teardown)
  → host completion notice
```

`job_output`, `job_kill`, and the wait path belong to the host job tools. The
job record is the authoritative handle; a model does not need a second registry.

## What kagari adds

- **Admission** before execution: forbidden commands fail without running;
  held commands register a job that waits for `job_bypass` or expires.
- **Runner**: python/node dependency and scratch-file handling.
- **Wait reporting**: `job_output(wait: true)` has an explicit cap and reports
  the job's own runtime instead of pretending the wait equals the job.
- **Watchdog**: stopped, overdue, and attention reminders. This policy never
  replaces the host completion notice.

## Completion

The host `tool-jobs` listener sends the terminal notice. An idle owner receives
a `followup` and wakes; a busy owner receives an `inject` for its next step. A
notice already collected by a read or a live wait is not duplicated.

## The 10-minute horizon

`kagari-watchdog` caps job notification gaps at 10 minutes:

- 90 seconds without output → stalled;
- 10 minutes elapsed → overdue;
- 10 minutes without attention → attention floor.

Longer observation is not a reason to widen these values. Use a scheduled
monitor (`monitor` policy / `schedule_*`) when the work genuinely needs
hour-scale checks; use `expect` on a bash call only for a finite job whose
expected lifetime is known.

## Related

- [Watchdog](watchdog.md)
- [Waiting and scheduling](waiting-and-scheduling.md)
- [Architecture](../architecture.md)
