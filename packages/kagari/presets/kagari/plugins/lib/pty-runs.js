/**
 * Job id -> shellout run, scoped per `ctx.jobs` registry.
 *
 * `kagari-interactive` starts runs; `kagari-shell-adopt` picks up runs that
 * outlived their session. Both end with a job id that is not the run's name,
 * while `job_input` only has the job id — so the mapping lives in one place
 * instead of being guessed from either side, keyed per registry instance so
 * reloads or parallel compositions never wipe each other's state.
 * @module lib/pty-runs
 */

import { unwrapService } from "./cordis-identity.js";

/** @type {WeakMap<object, Map<string, { runId: string, host?: string }>>} */
const scopedRuns = new WeakMap();

/**
 * Fallback map when a caller omits the registry scope.
 * @type {Map<string, { runId: string, host?: string }>}
 */
const defaultRuns = new Map();

/**
 * Resolve the map for one jobs registry.
 * @param {object | undefined} scope - `ctx.jobs` instance.
 * @returns {Map<string, { runId: string, host?: string }>}
 */
function tableFor(scope) {
  const key = unwrapService(scope);
  if (key === undefined) return defaultRuns;
  let table = scopedRuns.get(key);
  if (table === undefined) {
    table = new Map();
    scopedRuns.set(key, table);
  }
  return table;
}

/**
 * Record which run a job writes to.
 * @param {string} jobId - job created for the run.
 * @param {string} runId - the supervisor's run name.
 * @param {string} [host] - remote alias, when the run is not local.
 * @param {object} [scope] - owning `ctx.jobs` registry.
 * @returns {void}
 */
export function rememberRun(jobId, runId, host, scope) {
  tableFor(scope).set(jobId, { runId, ...(host === undefined ? {} : { host }) });
}

/**
 * The run behind a job.
 * @param {string} jobId - job id from `job_output`.
 * @param {object} [scope] - owning `ctx.jobs` registry.
 * @returns {{ runId: string, host?: string } | undefined} the mapping, if any.
 */
export function runOf(jobId, scope) {
  return tableFor(scope).get(jobId);
}

/**
 * Forget a job's run once its input is closed or the job is removed.
 * @param {string} jobId - job id to forget.
 * @param {object} [scope] - owning `ctx.jobs` registry.
 * @returns {void}
 */
export function forgetRun(jobId, scope) {
  tableFor(scope).delete(jobId);
}

/**
 * Whether any PTY run is currently mapped in one registry scope.
 * @param {object} [scope] - owning `ctx.jobs` registry.
 * @returns {boolean}
 */
export function hasAnyRun(scope) {
  return tableFor(scope).size > 0;
}

/**
 * Drop every mapping in one registry scope.
 * @param {object} [scope] - owning `ctx.jobs` registry.
 * @returns {void}
 */
export function resetRuns(scope) {
  tableFor(scope).clear();
}
