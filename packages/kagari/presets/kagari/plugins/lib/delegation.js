/**
 * Deployment-wide delegation posture shared by kagari's preset-local plugins.
 *
 * `subagent` owns the `delegation` config row but does not render prompt text;
 * `discipline` renders the advice. The two plugins apply in an arbitrary order,
 * so the value lives here and the discipline section reads it at prompt
 * assembly time. It selects wording only: no tool schema or behavior reads it.
 */

/** Default posture when the deployment declares none. */
const DEFAULT_WAIT_BY_DEFAULT = true

let waitByDefault = DEFAULT_WAIT_BY_DEFAULT

/** Whether the discipline should advise blocking after a spawn. */
export function getWaitByDefault() {
  return waitByDefault
}

/**
 * Set the documented default posture. The config loader rejects non-booleans;
 * this guard keeps a programmatic caller from silently changing the advice.
 * @param {unknown} value - `true` advises waiting when no independent work remains.
 */
export function setWaitByDefault(value) {
  if (typeof value !== 'boolean') {
    throw new Error('kagari: "delegation.waitByDefault" must be a boolean')
  }
  waitByDefault = value
}

/** Test seam: restore the deployment default between plugin mounts. */
export function resetWaitByDefault() {
  waitByDefault = DEFAULT_WAIT_BY_DEFAULT
}
