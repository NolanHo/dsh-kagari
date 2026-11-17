/**
 * `kagari-job-wait` — make the host's `job_output` wait limits visible.
 *
 * The host clamps a model-supplied `timeout_ms` down to `maxWaitTimeoutMs`
 * without saying so. A model that asked for 15 minutes and silently got 10
 * cannot tell the difference between "the job is still running" and "the wait
 * was cut short". The pre-execute guard refuses the call before it starts and
 * names the cap, so the model retries with a value the host will honor.
 *
 * A wait that does run reports the job's own runtime once it is long enough to
 * matter. `wait_for` already reports its own `waitedMs`; this note is about the
 * job, not the wait: a job started long before the read still ran for that
 * long.
 */

/** Wait cap used when the preset does not configure one. Matches the host default. */
export const DEFAULT_MAX_WAIT_MS = 600_000;

/** A wait result at or past this job runtime carries an extra timing note. */
export const LONG_JOB_MS = 60_000;

export const name = "kagari-job-wait";

export const inject = ["tools"];

import { formatDuration } from "../lib/duration.js";

export { formatDuration } from "../lib/duration.js";

/**
 * Validate the configured cap. A bad value fails at load, not on the first call.
 * @param {unknown} value - plugin config value.
 * @returns {number} the effective cap.
 */
function waitCap(value) {
  if (value === undefined) return DEFAULT_MAX_WAIT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("kagari-job-wait: maxWaitTimeoutMs must be a positive number");
  }
  return value;
}

/**
 * The refusal reason for a wait the host would clamp, or undefined to allow it.
 * @param {unknown} args - `job_output` arguments.
 * @param {number} cap - effective host cap.
 * @returns {string | undefined} model-facing reason.
 */
export function waitCapReason(args, cap) {
  if (args === null || typeof args !== "object" || args.wait !== true) return undefined;
  const requested = args.timeout_ms;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= cap) {
    return undefined;
  }
  return (
    `job_output timeout_ms ${requested} exceeds maxWaitTimeoutMs ${cap}; ` +
    `the wait was not started because the host would truncate it. ` +
    `Retry with timeout_ms <= ${cap}.`
  );
}

/**
 * The timing note for a wait result, or undefined for a short job.
 * @param {unknown} job - public job snapshot from `job_output`.
 * @param {number} now - clock for a still-running job.
 * @returns {string | undefined} a model-facing note without brackets.
 */
export function jobTimingNote(job, now = Date.now()) {
  if (job === null || typeof job !== "object" || typeof job.startedAt !== "number") {
    return undefined;
  }
  const end = typeof job.finishedAt === "number" ? job.finishedAt : now;
  const ranMs = end - job.startedAt;
  if (!Number.isFinite(ranMs) || ranMs < LONG_JOB_MS) return undefined;
  return job.finishedAt === undefined
    ? `job running ${formatDuration(ranMs)}`
    : `job ran ${formatDuration(ranMs)}`;
}

export function apply(ctx, config = {}) {
  const cap = waitCap(config.maxWaitTimeoutMs);

  ctx.effect(
    () =>
      ctx.on("tools/pre-execute", async (exec, next) => {
        if (exec.name !== "job_output") return next();
        const reason = waitCapReason(exec.arguments, cap);
        if (reason === undefined) return next();
        return {
          kind: "deny",
          reason,
          info: { name: "KagariJobWaitError", code: "KAGARI_WAIT_CAPPED" },
        };
      }),
    "kagari-job-wait.pre-execute",
  );

  ctx.effect(
    () =>
      ctx.on("tools/post-execute", async (exec, result, next) => {
        const decision = await next();
        if (decision.kind !== "accept") return decision;
        if (exec.name !== "job_output" || result?.isError === true) return decision;
        if (
          exec.arguments === null ||
          typeof exec.arguments !== "object" ||
          exec.arguments.wait !== true
        ) {
          return decision;
        }
        const value = decision.value ?? result?.value;
        if (value === null || typeof value !== "object" || typeof value.text !== "string") {
          return decision;
        }
        const note = jobTimingNote(value.job);
        if (note === undefined) return decision;
        const text = `${value.text}${value.text.length > 0 && !value.text.endsWith("\n") ? "\n" : ""}[${note}]`;
        return { kind: "accept", value: { ...value, text } };
      }),
    "kagari-job-wait.post-execute",
  );
}
