/**
 * Shared scheduler state between kagari preset-local plugins.
 *
 * The read and heartbeat plugins are separate modules but must agree on when a
 * child was last collected. Keeping the map in one module avoids a second
 * registration or a service just to share a timestamp.
 */

/** childId -> last successful read timestamp (Unix ms).
 * @type {Map<string, number>}
 */
const reads = new Map()

/**
 * Record that the parent collected this child's terminal fact.
 * @param {string} childId - child Session id.
 * @param {number} [at] - Unix ms of the read.
 */
export function markRead(childId, at = Date.now()) {
  if (typeof childId === 'string') reads.set(childId, at)
}

/**
 * Latest read timestamp for a child, or undefined.
 * @param {string} childId - child Session id.
 * @returns {number | undefined} the last read, if any.
 */
export function lastReadAt(childId) {
  return reads.get(childId)
}

/**
 * Forget a child once it leaves the running set.
 * @param {string} childId - child Session id.
 */
export function forgetRead(childId) {
  reads.delete(childId)
}

/**
 * Incremental tool-call watermark, kept separate from the read heartbeat.
 * A pending read with no observed event must not advance this to wall-clock
 * now, or tool calls in that window are skipped forever.
 */
/**
 * childId -> last observed event time.
 * @type {Map<string, number>}
 */
const snapshots = new Map()

/**
 * Record the last observed event time used as the activity baseline.
 * @param {unknown} childId - child Session id.
 * @param {unknown} at - observed event time in Unix ms.
 */
export function markSnapshot(childId, at) {
  if (typeof childId === 'string' && typeof at === 'number') snapshots.set(childId, at)
}

/**
 * Latest observed-event baseline for a child, or undefined.
 * @param {string} childId - child Session id.
 * @returns {number | undefined} the baseline, if any.
 */
export function lastSnapshotAt(childId) {
  return snapshots.get(childId)
}
