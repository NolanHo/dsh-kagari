/**
 * Process-wide identity registry for internal goal-review children.
 *
 * Goal review runs as an internal ephemeral Agent, not a cataloged subagent, so
 * the host emits no child settlement notice. The registry still blocks a review
 * child from operating goals or delegating further work; it is marked before the
 * execution is published and cleared when that execution is disposed.
 */
/** @type {Set<string>} */
const reviewing = new Set();

/** @param {string} childId */
export function markReviewChild(childId) {
  if (typeof childId === "string" && childId !== "") reviewing.add(childId);
}

/** @param {string} childId */
export function clearReviewChild(childId) {
  reviewing.delete(childId);
}

/**
 * @param {unknown} childId
 * @returns {boolean}
 */
export function isReviewChild(childId) {
  return typeof childId === "string" && reviewing.has(childId);
}
