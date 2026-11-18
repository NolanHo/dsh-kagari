/**
 * Process-wide identity registry for internal goal-review children.
 *
 * The reviewer is started with caller delivery, so the host intentionally emits
 * no settlement notice for it. kagari-wake's subagent/end fallback would still
 * record a pending wake, and kagari-spawn would let the reviewer delegate. Both
 * plugins consult this registry rather than learning about the other plugin.
 */
const reviewing = new Set();

/** @param {string} childId */
export function markReviewChild(childId) {
  if (typeof childId === "string" && childId !== "") reviewing.add(childId);
}

/** @param {string} childId */
export function clearReviewChild(childId) {
  reviewing.delete(childId);
}

/** @param {unknown} childId */
export function isReviewChild(childId) {
  return typeof childId === "string" && reviewing.has(childId);
}
