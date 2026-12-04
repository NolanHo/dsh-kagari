/**
 * Explicit runtime agent tier & Sidecar classification (`root` / `coordinator` /
 * `worker` / `sidecar:inspector` / `sidecar:infra`).
 *
 * 中文说明：把运行时所有会话划为清晰的四类：
 * - `root`（L0）：无 parentSession 的根会话（面向主人，当前默认兼任 L1 团队领导）。
 * - `coordinator`（L1）：显式以 coordinator 角色或 `tier: "coordinator"` 派发的中层协调者，
 *   可继续派发 L2 与操作 Team 看板。
 * - `worker`（L2）：所有默认派发的任务子代理（叶子执行者/顾问），不可再嵌套派发，
 *   需要并行协作时通过 `send_message` 向上级提出 `PARALLEL_SUGGESTION:`。
 * - `sidecar:inspector`：只读监察型 Sidecar（如 `kagari-goal-review`），刻意复用 L0 前缀
 *   保 KV-Cache，工具被收口为严格只读白名单。
 * - `sidecar:infra`：基础设施型 Sidecar（如 `dsh-mnemon` 后台代理），完全跳过业务宪法与
 *   工具门控，不引入无关 prompt 膨胀。
 *
 * 通过 `markAgentTier()` 由 `kagari-spawn` 在创建子会话时显式落标，彻底消除过去靠
 * `maxDepth` 猜测导致「depth-1 implementer 被误判 L1、真 L1 在 tool-gate 被误判 L2」
 * 的双向反转缺陷。
 * @module lib/tier
 */

import { isMnemonManagedAgent } from "./mnemon.js";
import { isReviewChild } from "./review-children.js";

/** @typedef {"root" | "coordinator" | "worker"} TaskTier */
/** @typedef {"sidecar:inspector" | "sidecar:infra"} SidecarTier */
/** @typedef {TaskTier | SidecarTier} PromptTier */

export const TASK_TIERS = Object.freeze(["root", "coordinator", "worker"]);
export const PROMPT_TIERS = Object.freeze([
  "root",
  "coordinator",
  "worker",
  "sidecar:inspector",
  "sidecar:infra",
]);

/**
 * Process-wide explicit tier marks for live child sessions (`sessionId -> "coordinator" | "worker"`).
 * Populated by `kagari-spawn` so `tool-gate`, `spawn`, and `constitution` agree from step 1.
 * @type {Map<string, "coordinator" | "worker">}
 */
const markedTiers = new Map();

/**
 * Explicitly mark a child session's task tier (`"coordinator"` or `"worker"`).
 * @param {unknown} sessionId
 * @param {"coordinator" | "worker"} tier
 */
export function markAgentTier(sessionId, tier) {
  if (typeof sessionId !== "string" || sessionId === "") return;
  if (tier === "coordinator" || tier === "worker") {
    markedTiers.set(sessionId, tier);
  }
}

/**
 * Remove an explicit tier mark when a child session is disposed or reset in tests.
 * @param {unknown} sessionId
 */
export function clearAgentTier(sessionId) {
  if (typeof sessionId === "string" && sessionId !== "") {
    markedTiers.delete(sessionId);
  }
}

/**
 * Read the explicit tier mark for a session id, if any.
 * @param {unknown} sessionId
 * @returns {"coordinator" | "worker" | undefined}
 */
export function getMarkedAgentTier(sessionId) {
  return typeof sessionId === "string" ? markedTiers.get(sessionId) : undefined;
}

/**
 * Check whether the resolved step toolSet exposes `subagent` delegation.
 * Used only as a legacy/test fallback when no explicit tier mark exists.
 * @param {unknown} context - `system-prompt/assemble` or section context.
 * @returns {boolean}
 */
export function hasDelegationTool(context) {
  if (context === null || typeof context !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (context);
  const toolSet = record.toolSet;
  if (toolSet === null || toolSet === undefined) return false;
  if (typeof toolSet === "object") {
    const candidate = /** @type {Record<string, unknown>} */ (toolSet);
    if (typeof candidate.view === "function") {
      try {
        const map = candidate.view(record.scope ?? record.agent);
        if (map !== null && typeof map === "object" && typeof map.has === "function") {
          return map.has("subagent") === true;
        }
      } catch {
        return false;
      }
    }
    if (typeof candidate.has === "function") {
      return candidate.has("subagent") === true;
    }
    if (Array.isArray(toolSet)) {
      return toolSet.some((item) =>
        typeof item === "string" ? item === "subagent" : item?.name === "subagent",
      );
    }
  }
  return false;
}

/**
 * Extract the live agent object from either an assembly context or a bare agent.
 * @param {unknown} context
 * @returns {Record<string, any> | undefined}
 */
function extractAgent(context) {
  if (context === null || typeof context !== "object") return undefined;
  const record = /** @type {Record<string, any>} */ (context);
  if (record.agent !== undefined && record.agent !== null && typeof record.agent === "object") {
    return record.agent;
  }
  if (record.session !== undefined || typeof record.id === "string") {
    return record;
  }
  return undefined;
}

/**
 * Check durable header metadata for a resumed coordinator session whose in-memory
 * tier mark was cleared across a host restart.
 * @param {Record<string, any> | undefined} header
 * @returns {"coordinator" | "worker" | undefined}
 */
function durableHeaderTier(header) {
  if (header === undefined || header === null || typeof header !== "object") return undefined;
  if (header.tier === "coordinator" || header.tier === "L1") return "coordinator";
  if (header.tier === "worker" || header.tier === "L2") return "worker";
  if (header.role === "coordinator") return "coordinator";
  const label = typeof header.title === "string" ? header.title : header.label;
  if (typeof label === "string" && /^coordinator(?:\b|[-_:]|$)/i.test(label.trim())) {
    return "coordinator";
  }
  return undefined;
}

/**
 * Resolve the runtime tier for an assembly context or live agent.
 * @param {unknown} [context] - `system-prompt/assemble` context (`{ agent, scope, toolSet }`) or a live agent.
 * @returns {PromptTier}
 */
export function resolvePromptTier(context) {
  if (context === null || typeof context !== "object") return "root";
  const agent = extractAgent(context);
  if (agent === undefined) return "root";

  const agentId = typeof agent.id === "string" ? agent.id : agent.session?.header?.id;
  if (isMnemonManagedAgent(agent)) return "sidecar:infra";
  if (isReviewChild(agentId)) return "sidecar:inspector";

  const explicit = getMarkedAgentTier(agentId);
  if (explicit !== undefined) return explicit;

  const header = agent.session?.header;
  const hasParent = typeof header?.parentSession === "string" && header.parentSession !== "";
  const depth = typeof header?.delegationDepth === "number" ? header.delegationDepth : 0;
  if (!hasParent && depth <= 0) return "root";

  const durable = durableHeaderTier(header);
  if (durable !== undefined) return durable;

  // Legacy/test fallback when a caller explicitly supplies a resolved toolSet.
  const record = /** @type {Record<string, unknown>} */ (context);
  if (record.toolSet !== undefined) {
    return hasDelegationTool(context) ? "coordinator" : "worker";
  }
  return "worker";
}

/**
 * Normalize an explicit or optional tier value, defaulting to `"root"`.
 * Accepts `"L0"` / `"L1"` / `"L2"` aliases as well as canonical keys.
 * @param {unknown} tier
 * @returns {PromptTier}
 */
export function normalizePromptTier(tier) {
  if (tier === "L0" || tier === "root") return "root";
  if (tier === "L1" || tier === "coordinator") return "coordinator";
  if (tier === "L2" || tier === "worker") return "worker";
  if (tier === "sidecar:inspector" || tier === "sidecar:infra") return tier;
  return "root";
}

/** @param {PromptTier} tier */
export function isLeadTier(tier) {
  return tier === "root" || tier === "coordinator";
}

/** @param {PromptTier} tier */
export function isWorkerTier(tier) {
  return tier === "worker";
}

/** @param {PromptTier} tier */
export function isSidecarTier(tier) {
  return tier === "sidecar:inspector" || tier === "sidecar:infra";
}
