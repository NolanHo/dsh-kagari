# Job wait cap and runtime note

Status: implemented 2026-11-17.

The host's `job_output` clamps a model-supplied `timeout_ms` down to
`maxWaitTimeoutMs` without saying so. A model that asks for two minutes and gets
one cannot tell "still running" from "the wait was truncated". The preset also
has no account of how long a waited-for job actually ran.

## Decisions

- The preset caps the waits the scheduler owns at one minute: `wait_for` uses
  `DEFAULT_TIMEOUT_MS` / `MAX_TIMEOUT_MS` = 60000, and the `tool-jobs` row sets
  `waitTimeoutMs` / `maxWaitTimeoutMs` = 60000. `subagent_read` keeps its
  ten-minute bound (`MAX_WAIT_MS` = 600000): a child turn can legitimately run
  longer than a scheduler pause.
- `kagari-job-wait` denies `job_output` before dispatch when `wait: true` and
  `timeout_ms` exceeds the cap, naming the cap and telling the model to retry.
  The host never receives a request it would silently truncate.
- The same plugin appends `[job ran …]` or `[job running …]` to a wait result
  once the job's own runtime reaches one minute. This is the job's runtime, not
  the wait's; a job started long before the read reports that full duration.
- `wait_for` rejects `timeout_ms` above its own `MAX_TIMEOUT_MS` instead of
  clamping, and renders a human-readable duration beside the millisecond count
  when a wait reaches one minute.
- The cap is one value: the `tool-jobs` row carries `&jobWait`, and
  `kagari-job-wait` uses `*jobWait`. A deployment that raises the host cap
  raises the guard with it.

## Why a pre-execute denial

`tools/pre-execute` can allow, deny, cancel, or ask, but it cannot rewrite
arguments. Denying before dispatch is the only way to stop the host from
clamping while keeping the decision in the plugin layer. The cost is one retry
when the model asks for too long; the alternative is a minute of waiting
that the model cannot distinguish from a job that has not finished.

The post-execute note is separate: it reports the outcome the model actually
received, so a completed job does not need a second tool call to learn its
runtime. `job_output` results are small and already model-facing; appending one
bracketed line does not change the tool schema or the output type.

## Boundaries

- Only `job_output` waits are guarded; `job_list`, `job_kill`, and non-wait
  reads are untouched.
- Only waits carry the runtime note. A plain read of a long-running job keeps
  its existing output and may still use `job.startedAt` / `job.finishedAt` from
  the structured result.
- The host tool schema is unchanged; the guard and note live in the kagari
  preset, so upstream `@deepseek-ai/*` stays read-only.
