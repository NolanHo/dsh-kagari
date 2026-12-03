/**
 * Process-wide identity registry for internal goal-review children.
 *
 * Goal review runs as an internal ephemeral Agent, not a cataloged subagent, so
 * the host emits no child settlement notice. The registry tracks each review
 * child's action (`"pause"` or `"complete"`) so hard tool gates block all tools
 * during pause review and block mutating/delegation tools during complete review.
 * @module lib/review-children
 */

/** @type {Map<string, "pause" | "complete">} */
const reviewing = new Map();

/**
 * @param {string} childId
 * @param {"pause" | "complete"} [action]
 */
export function markReviewChild(childId, action = "complete") {
  if (typeof childId === "string" && childId !== "") reviewing.set(childId, action);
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

/**
 * Return the review action (`"pause"` or `"complete"`) for an active review child.
 * @param {unknown} childId
 * @returns {"pause" | "complete" | undefined}
 */
export function reviewChildAction(childId) {
  return typeof childId === "string" ? reviewing.get(childId) : undefined;
}
