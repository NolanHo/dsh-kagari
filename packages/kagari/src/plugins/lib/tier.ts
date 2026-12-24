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
const MAX_PENDING_TIERS = 256;
const PENDING_TIER_TTL_MS = 60_000;
const markedTiers = new Map<string, "coordinator" | "worker">();
const tierListeners = new Set<(sessionId: string, tier: "coordinator" | "worker") => void>();

interface PendingSpawnTier {
  readonly parentId: string;
  readonly label?: string;
  readonly tier: "coordinator" | "worker";
  readonly createdAt: number;
}

const pendingSpawnTiers: PendingSpawnTier[] = [];

function prunePendingSpawnTiers(now = Date.now()): void {
  for (let index = pendingSpawnTiers.length - 1; index >= 0; index -= 1) {
    const entry = pendingSpawnTiers[index];
    if (entry === undefined || now - entry.createdAt > PENDING_TIER_TTL_MS) {
      pendingSpawnTiers.splice(index, 1);
    }
  }
  while (pendingSpawnTiers.length > MAX_PENDING_TIERS) {
    pendingSpawnTiers.shift();
  }
}

/**
 * Subscribe to explicit `markAgentTier()` updates so plugins in isolated realms
 * (such as `kagari-tool-gate`) can immediately reconcile tool visibility.
 */
export function onAgentTierMarked(
  listener: (sessionId: string, tier: "coordinator" | "worker") => void,
): () => void {
  tierListeners.add(listener);
  return () => {
    tierListeners.delete(listener);
  };
}

/**
 * Register a pending spawned child tier BEFORE `startActivation` runs, so
 * synchronous `agent/created` listeners fired inside `startActivation` classify
 * the child with its declared tier instead of racing ahead of `markAgentTier`.
 * Returns an idempotent disposer that releases the pending entry in `finally`.
 */
export function registerPendingAgentTier(
  parentId: unknown,
  label: unknown,
  tier: "coordinator" | "worker",
): () => void {
  if (typeof parentId !== "string" || parentId === "") return () => {};
  prunePendingSpawnTiers();
  const normalizedLabel =
    typeof label === "string" && label.trim() !== "" ? label.trim() : undefined;
  const entry: PendingSpawnTier = {
    parentId,
    ...(normalizedLabel === undefined ? {} : { label: normalizedLabel }),
    tier,
    createdAt: Date.now(),
  };
  pendingSpawnTiers.push(entry);
  return () => {
    const idx = pendingSpawnTiers.indexOf(entry);
    if (idx !== -1) pendingSpawnTiers.splice(idx, 1);
  };
}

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
    for (const listener of [...tierListeners]) {
      try {
        listener(sessionId, tier);
      } catch {
        // Observer failure must not disrupt tier bookkeeping.
      }
    }
  }
}

export function clearAgentTier(sessionId: unknown): void {
  if (typeof sessionId === "string" && sessionId !== "") {
    markedTiers.delete(sessionId);
  }
}

/** Remove all pending spawn-tier entries registered for a disposed parent session. */
export function clearPendingAgentTiersForParent(parentId: unknown): void {
  if (typeof parentId !== "string" || parentId === "") return;
  for (let index = pendingSpawnTiers.length - 1; index >= 0; index -= 1) {
    if (pendingSpawnTiers[index]?.parentId === parentId) {
      pendingSpawnTiers.splice(index, 1);
    }
  }
}

/** Clear both marked tier and pending child spawn-tier entries for a disposed session. */
export function disposeAgentTier(sessionId: unknown): void {
  clearAgentTier(sessionId);
  clearPendingAgentTiersForParent(sessionId);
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

const COORDINATOR_LABEL_RE = /^(?:coordinator|roundtable)(?:\b|[-_:]|$)|\[L1\]/i;

function isCoordinatorLabel(label: unknown): boolean {
  return typeof label === "string" && COORDINATOR_LABEL_RE.test(label.trim());
}

function durableHeaderTier(header: SessionHeaderLike | undefined): "coordinator" | "worker" | undefined {
  if (header === undefined || header === null || typeof header !== "object") return undefined;
  if (header.tier === "coordinator" || header.tier === "L1") return "coordinator";
  if (header.tier === "worker" || header.tier === "L2") return "worker";
  if (header.role === "coordinator") return "coordinator";
  const label = typeof header.title === "string" ? header.title : header.label;
  if (isCoordinatorLabel(label)) {
    return "coordinator";
  }
  return undefined;
}

function ownSessionEvents(agent: Partial<AgentLike>) {
  const session = agent.session;
  if (session === undefined || typeof session.snapshotEvents !== "function") return undefined;
  const inherited =
    typeof session.inheritedEventCount === "number" && session.inheritedEventCount > 0
      ? Math.floor(session.inheritedEventCount)
      : 0;
  try {
    const events = session.snapshotEvents();
    if (!Array.isArray(events)) return undefined;
    return inherited > 0 ? events.slice(inherited) : events;
  } catch {
    return undefined;
  }
}

function extractChildLabel(agent: Partial<AgentLike>): string | undefined {
  const header = agent.session?.header;
  if (typeof header?.label === "string" && header.label.trim() !== "") return header.label.trim();
  const events = ownSessionEvents(agent);
  if (events !== undefined) {
    for (const event of events) {
      if (
        event?.type === "subagent/descriptor" &&
        typeof event.data?.label === "string" &&
        event.data.label.trim() !== ""
      ) {
        return event.data.label.trim();
      }
    }
  }
  if (typeof header?.title === "string" && header.title.trim() !== "") return header.title.trim();
  return undefined;
}

function consumePendingAgentTier(
  agentId: unknown,
  parentId: unknown,
  childLabel: string | undefined,
): "coordinator" | "worker" | undefined {
  if (typeof parentId !== "string" || parentId === "" || pendingSpawnTiers.length === 0) {
    return undefined;
  }
  prunePendingSpawnTiers();
  let matchIndex = -1;
  if (childLabel !== undefined) {
    matchIndex = pendingSpawnTiers.findIndex(
      (entry) => entry.parentId === parentId && entry.label === childLabel,
    );
  }
  if (matchIndex === -1 && childLabel === undefined) {
    matchIndex = pendingSpawnTiers.findIndex((entry) => entry.parentId === parentId);
  }
  if (matchIndex === -1) return undefined;
  const matched = pendingSpawnTiers[matchIndex];
  if (matched === undefined) return undefined;
  if (typeof agentId === "string" && agentId !== "") {
    pendingSpawnTiers.splice(matchIndex, 1);
    markAgentTier(agentId, matched.tier);
  }
  return matched.tier;
}

function durableSessionTier(agent: Partial<AgentLike>): "coordinator" | "worker" | undefined {
  const events = ownSessionEvents(agent);
  if (events === undefined || events.length === 0) return undefined;
  let explicitTier: "coordinator" | "worker" | undefined;
  let inferredCoordinator = false;
  for (const event of events) {
    if (event === undefined || event === null || typeof event !== "object") continue;
    if (event.type === "plugin:kagari/tier" || event.type === "kagari/tier") {
      const tier = event.data?.tier;
      if (tier === "coordinator" || tier === "L1") explicitTier = "coordinator";
      else if (tier === "worker" || tier === "L2") explicitTier = "worker";
      continue;
    }
    if (event.type === "subagent/descriptor" && isCoordinatorLabel(event.data?.label)) {
      inferredCoordinator = true;
      continue;
    }
    if (event.type === "session/title" && isCoordinatorLabel(event.data?.title)) {
      inferredCoordinator = true;
      continue;
    }
    if (event.type === "request/header") {
      const header = event.data?.header as { readonly tools?: unknown } | undefined;
      if (
        Array.isArray(header?.tools) &&
        header.tools.some(
          (tool: unknown) =>
            tool !== null &&
            typeof tool === "object" &&
            (tool as { readonly name?: unknown }).name === "subagent",
        )
      ) {
        inferredCoordinator = true;
      }
    }
  }
  if (explicitTier !== undefined) return explicitTier;
  return inferredCoordinator ? "coordinator" : undefined;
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

  const pending = consumePendingAgentTier(agentId, header?.parentSession, extractChildLabel(agent));
  if (pending !== undefined) return pending;

  const durable = durableHeaderTier(header) ?? durableSessionTier(agent);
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
