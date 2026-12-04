/**
 * Process-wide identity registry for Inspector Sidecar children (currently
 * `kagari-goal-review`, extensible to future read-only oversight sidecars).
 *
 * 中文说明：登记只读监察型 Sidecar 子会话及其动作模式（`pause` / `complete`）与只读工具
 * 调用计数。监察子会话以 fork L0 前缀运行以吃满 KV-Cache，但不进入 `subagent/catalog`，
 * 工具面统一由严格只读白名单与调用预算（如 pause 最多 3 次快速只读核查）守卫。
 * @module lib/review-children
 */

/** @typedef {{ action: "pause" | "complete", toolCalls: number }} InspectorRecord */

/** @type {Map<string, InspectorRecord>} */
const reviewing = new Map();

/**
 * @param {string} childId
 * @param {"pause" | "complete"} [action]
 */
export function markReviewChild(childId, action = "complete") {
  if (typeof childId === "string" && childId !== "") {
    reviewing.set(childId, { action, toolCalls: 0 });
  }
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
 * Return the review action (`"pause"` or `"complete"`) for an active inspector child.
 * @param {unknown} childId
 * @returns {"pause" | "complete" | undefined}
 */
export function reviewChildAction(childId) {
  return typeof childId === "string" ? reviewing.get(childId)?.action : undefined;
}

/**
 * Increment and return the number of read-only tool calls executed by an inspector child.
 * @param {unknown} childId
 * @returns {number}
 */
export function incrementReviewToolCalls(childId) {
  if (typeof childId !== "string") return 0;
  const record = reviewing.get(childId);
  if (record === undefined) return 0;
  record.toolCalls += 1;
  return record.toolCalls;
}
