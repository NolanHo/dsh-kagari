/**
 * Job id -> shellout run, shared by the two plugins that create such jobs.
 *
 * `kagari-interactive` starts runs; `kagari-shell-adopt` picks up runs that
 * outlived their session. Both end with a job id that is not the run's name,
 * while `job_input` only has the job id — so the mapping lives in one place
 * instead of being guessed from either side.
 * @module lib/pty-runs
 */

/** @type {Map<string, { runId: string, host?: string }>} */
const runs = new Map();

/**
 * Record which run a job writes to.
 * @param {string} jobId - job created for the run.
 * @param {string} runId - the supervisor's run name.
 * @param {string} [host] - remote alias, when the run is not local.
 * @returns {void}
 */
export function rememberRun(jobId, runId, host) {
  runs.set(jobId, { runId, ...(host === undefined ? {} : { host }) });
}

/**
 * The run behind a job.
 * @param {string} jobId - job id from `job_output`.
 * @returns {{ runId: string, host?: string } | undefined} the mapping, if any.
 */
export function runOf(jobId) {
  return runs.get(jobId);
}

/**
 * Forget a job's run once its input is closed or it is adopted elsewhere.
 * @param {string} jobId - job id to forget.
 * @returns {void}
 */
export function forgetRun(jobId) {
  runs.delete(jobId);
}

/** Drop every mapping; a plugin reload owns none of the previous mount's jobs. */
export function resetRuns() {
  runs.clear();
}
