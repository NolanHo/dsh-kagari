/**
 * Shared scheduler state between kagari preset-local plugins.
 *
 * The read and heartbeat plugins are separate modules but must agree on when a
 * child was last collected. Keeping the map in one module avoids a second
 * registration or a service just to share a timestamp.
 */

/** childId -> last successful read timestamp (Unix ms). */
const reads = new Map()

/** childId set for external AgentPort children; the native catalog does not include them. */
const externalChildren = new Set()

/** Record that the parent collected this child's terminal fact. */
export function markRead(childId, at = Date.now()) {
  if (typeof childId === 'string') reads.set(childId, at)
}

/** Latest read timestamp for a child, or undefined. */
export function lastReadAt(childId) {
  return reads.get(childId)
}

/** Forget a child once it leaves the running set. */
export function forgetRead(childId) {
  reads.delete(childId)
}

/** Record that this child was started through an external AgentPort provider. */
export function markExternal(childId) {
  if (typeof childId === 'string') externalChildren.add(childId)
}

/** Whether the child was started through an external AgentPort provider. */
export function isExternal(childId) {
  return externalChildren.has(childId)
}
