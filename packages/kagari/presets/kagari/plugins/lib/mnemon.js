/**
 * Identity helpers for `dsh-mnemon` background task/review agents.
 *
 * 中文说明：识别 `dsh-mnemon` 自己生成的后台任务/复盘子代理（`mnemon-run-v1-*`、
 * `mnemon-task-v1-*`、`mnemon-review-v1-*`、`mnemon-review-owner-v1-*` 及其子代理）。
 * `tool-gate`、`turn-guard` 与 `watchdog:stalled` 统一复用这里的判据，避免对
 * Mnemon 内部后台代理施加额外工具门控、卡住用户主回合，或向主会话推送误报监控。
 * @module lib/mnemon
 */

/**
 * Whether a session/agent id belongs to a `dsh-mnemon` background agent.
 * @param {unknown} id
 * @returns {boolean}
 */
export function isMnemonAgentId(id) {
  return typeof id === "string" && id.startsWith("mnemon-");
}

/**
 * Whether `agent` is managed by `dsh-mnemon` (or is a child of a Mnemon review owner).
 * @param {any} agent
 * @returns {boolean}
 */
export function isMnemonManagedAgent(agent) {
  if (agent === undefined || agent === null || typeof agent !== "object") return false;
  const id = typeof agent.id === "string" ? agent.id : agent.session?.header?.id;
  if (isMnemonAgentId(id)) return true;
  return isMnemonAgentId(agent.session?.header?.parentSession);
}
