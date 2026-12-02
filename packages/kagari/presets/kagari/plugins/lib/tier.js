/**
 * Runtime-derived prompt tiering (L0 / L1 / L2).
 *
 * 中文说明：不靠人工在每个子会话手写 tier 标签，而是从运行时事实自动推导：
 * - `root`（L0）：无 parentSession（用户直面会话，可兼调度）。
 * - `coordinator`（L1）：有 parentSession 且本步可见工具集含 `subagent`（未来多层级监督中间层）。
 * - `worker`（L2）：有 parentSession 且无 `subagent` 工具（当前所有叶子子代理）。
 * 当 assembly context 缺少 agent（例如单测或无会话调用）时安全回退到 `root`。
 */

/** @typedef {"root" | "coordinator" | "worker"} PromptTier */

export const PROMPT_TIERS = Object.freeze(["root", "coordinator", "worker"]);

/**
 * Check whether the resolved step toolSet exposes `subagent` delegation.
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
 * Derive the prompt tier for one assembly context from live session facts.
 * @param {unknown} [context] - `system-prompt/assemble` context (`{ agent, scope, toolSet }`).
 * @returns {PromptTier}
 */
export function resolvePromptTier(context) {
  if (context === null || typeof context !== "object") return "root";
  const record = /** @type {Record<string, unknown>} */ (context);
  const agent = /** @type {{ session?: { header?: { parentSession?: unknown; delegationDepth?: unknown } } } | undefined} */ (
    record.agent
  );
  const header = agent?.session?.header;
  const hasParent = typeof header?.parentSession === "string" && header.parentSession !== "";
  const depth = typeof header?.delegationDepth === "number" ? header.delegationDepth : 0;
  if (!hasParent && depth <= 0) return "root";
  return hasDelegationTool(context) ? "coordinator" : "worker";
}

/**
 * Normalize an explicit or optional tier value, defaulting to `"root"`.
 * @param {unknown} tier
 * @returns {PromptTier}
 */
export function normalizePromptTier(tier) {
  if (tier === "coordinator" || tier === "worker" || tier === "root") return tier;
  return "root";
}
