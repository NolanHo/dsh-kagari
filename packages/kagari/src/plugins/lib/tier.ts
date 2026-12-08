/**
 * Explicit runtime agent tier & Sidecar classification (`root` / `coordinator` /
 * `worker` / `sidecar:inspector` / `sidecar:infra`).
 * @module plugins/lib/tier
 */
import type { AgentLike, SessionHeaderLike } from "../../types/dsh.ts";
import { isMnemonManagedAgent } from "./mnemon.ts";
import { isReviewChild } from "./review-children.ts";

export type TaskTier = "root" | "coordinator" | "worker";
export type SidecarTier = "sidecar:inspector" | "sidecar:infra";
export type PromptTier = TaskTier | SidecarTier;

export const TASK_TIERS = Object.freeze(["root", "coordinator", "worker"] as const);
export const PROMPT_TIERS = Object.freeze([
  "root",
  "coordinator",
  "worker",
  "sidecar:inspector",
  "sidecar:infra",
] as const);

const MAX_MARKED_TIERS = 2_000;
const markedTiers = new Map<string, "coordinator" | "worker">();

export function markAgentTier(sessionId: unknown, tier: "coordinator" | "worker"): void {
  if (typeof sessionId !== "string" || sessionId === "") return;
  if (tier === "coordinator" || tier === "worker") {
    if (markedTiers.has(sessionId)) {
      markedTiers.delete(sessionId);
    } else if (markedTiers.size >= MAX_MARKED_TIERS) {
      const oldest = markedTiers.keys().next().value;
      if (oldest !== undefined) markedTiers.delete(oldest);
    }
    markedTiers.set(sessionId, tier);
  }
}

export function clearAgentTier(sessionId: unknown): void {
  if (typeof sessionId === "string" && sessionId !== "") {
    markedTiers.delete(sessionId);
  }
}

export function getMarkedAgentTier(sessionId: unknown): "coordinator" | "worker" | undefined {
  return typeof sessionId === "string" ? markedTiers.get(sessionId) : undefined;
}

/** Check whether the resolved step toolSet exposes `subagent` delegation. */
export function hasDelegationTool(context: unknown): boolean {
  if (context === null || typeof context !== "object") return false;
  const record = context as Record<string, unknown>;
  const toolSet = record.toolSet;
  if (toolSet === null || toolSet === undefined || typeof toolSet !== "object") return false;
  const candidate = toolSet as {
    view?: (scope: unknown) => { has?: (name: string) => boolean } | null | undefined;
    has?: (name: string) => boolean;
  };
  if (typeof candidate.view === "function") {
    try {
      const map = candidate.view(record.scope ?? record.agent);
      if (map !== null && map !== undefined && typeof map.has === "function") {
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
    return toolSet.some((item: unknown) =>
      typeof item === "string"
        ? item === "subagent"
        : typeof item === "object" &&
          item !== null &&
          (item as { name?: unknown }).name === "subagent",
    );
  }
  return false;
}

function extractAgent(context: unknown): Partial<AgentLike> | undefined {
  if (context === null || typeof context !== "object") return undefined;
  const record = context as Record<string, unknown>;
  if (record.agent !== undefined && record.agent !== null && typeof record.agent === "object") {
    return record.agent as Partial<AgentLike>;
  }
  if (record.session !== undefined || typeof record.id === "string") {
    return record as Partial<AgentLike>;
  }
  return undefined;
}

function durableHeaderTier(header: SessionHeaderLike | undefined): "coordinator" | "worker" | undefined {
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

export function resolvePromptTier(context?: unknown): PromptTier {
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

  const record = context as Record<string, unknown>;
  if (record.toolSet !== undefined) {
    return hasDelegationTool(context) ? "coordinator" : "worker";
  }
  return "worker";
}

export function normalizePromptTier(tier: unknown): PromptTier {
  if (tier === "L0" || tier === "root") return "root";
  if (tier === "L1" || tier === "coordinator") return "coordinator";
  if (tier === "L2" || tier === "worker") return "worker";
  if (tier === "sidecar:inspector" || tier === "sidecar:infra") return tier;
  return "root";
}

export function isLeadTier(tier: PromptTier): boolean {
  return tier === "root" || tier === "coordinator";
}

export function isWorkerTier(tier: PromptTier): boolean {
  return tier === "worker";
}

export function isSidecarTier(tier: PromptTier): boolean {
  return tier === "sidecar:inspector" || tier === "sidecar:infra";
}
