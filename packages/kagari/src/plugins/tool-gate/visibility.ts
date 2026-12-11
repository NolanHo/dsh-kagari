/**
 * Three-tier tool visibility predicates, LSP workspace scan cache, and
 * monotonic auto-activation controller for `kagari-tool-gate`.
 * @module plugins/tool-gate/visibility
 */

import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type { AgentLike, KagariContext, ToolsServiceLike } from "../../types/dsh.ts";
import type { AgentTeamsServiceLike, WorkingDirectoryServiceLike } from "../lib/host-services.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { isLeadTier, isWorkerTier, resolvePromptTier } from "../lib/tier.ts";
import {
  buildGroupCatalog,
  DEFAULT_DEFERRED_GROUPS,
  DEFAULT_LSP_EXTENSIONS,
  DEFAULT_MAX_ACTIVATE_PER_CALL,
  ensureGateState,
  mcpGroupOf,
  MNEMON_HIDDEN_MAIN_TOOLS,
  peekGateState,
  registerDeferredToolForAgent,
  TEAM_AUTO_TOOLS,
  type CatalogGroupEntry,
  type DeferredGroupDef,
} from "../lib/tool-gate-state.ts";

export interface ToolGateConfig {
  readonly enabled?: boolean;
  readonly groups?: readonly DeferredGroupDef[];
  readonly maxActivatePerCall?: number;
  readonly lspExtensions?: readonly string[];
}

export interface KagariToolGateService {
  readonly outerTools: ToolsServiceLike | undefined;
  recordDeferredPresetTool(toolName: string): void;
}

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "lib",
  "build",
  ".venv",
  "__pycache__",
  ".next",
  ".cache",
]);

const MAX_SCAN_ENTRIES = 200;
const WORKSPACE_CACHE_TTL_MS = 60_000;
const MAX_LSP_SCAN_CACHE = 256;

/** Tools whose completion may create source files, switch workdir, or enable Team state for the next step. */
export const AUTO_SYNC_TRIGGER_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "working_directory",
  "enter_worktree",
  "bash",
  "team_task_create",
]);

/** MCP resource tools deferred under `mcp:resources` (also needed when PTC root hides global names). */
const MCP_RESOURCE_TOOLS = [
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
] as const;

/** Root-only deferred groups hidden from leaf L2 workers. */
const WORKER_HIDDEN_GROUPS = new Set(["schedule", "workflow", "recall"]);
/** Root-only core tools restricted on non-root task agents (L1 coordinator & L2 worker). */
const NON_ROOT_RESTRICTED_TOOLS = new Set(["goal"]);
/** Delegation tools restricted on leaf L2 workers (in case registered globally). */
const WORKER_RESTRICTED_TOOLS = new Set(["goal", "subagent"]);

/**
 * Shallow bounded scan checking whether `rootDir` contains any file matching `extensions`.
 * Runs at depth <= 2 and visits at most `MAX_SCAN_ENTRIES` directory entries.
 */
async function workspaceHasExtension(
  rootDir: string,
  extensions: ReadonlySet<string>,
): Promise<boolean> {
  let visited = 0;
  const queue: { dir: string; depth: number }[] = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0 && visited < MAX_SCAN_ENTRIES) {
    const current = queue.shift();
    if (current === undefined) break;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SCAN_ENTRIES) return false;
      if (entry.isDirectory()) {
        if (current.depth < 2 && !SKIP_SCAN_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
        }
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      if (ext !== "" && extensions.has(ext)) return true;
    }
  }
  return false;
}

/**
 * Ensure Agent Teams is enabled for a live root (L0) session (covering resumed
 * legacy sessions created before `defaultEnabled: true`), then report whether
 * Team mode is enabled for `agent`'s tree.
 */
async function ensureAndCheckTeamEnabled(
  ctx: KagariContext,
  agent: AgentLike,
  signal?: AbortSignal,
): Promise<boolean> {
  const teams = ctx.get?.("agentTeams") as AgentTeamsServiceLike | undefined;
  if (teams === undefined || typeof teams.isEnabled !== "function") return false;
  try {
    if (teams.isEnabled(agent) === true) return true;
    const tier = resolvePromptTier({ agent });
    if (tier === "root" && typeof teams.setEnabled === "function") {
      await teams.setEnabled(agent, true, signal);
      return teams.isEnabled(agent) === true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Whether `agent` is a leaf L2 worker. */
function isWorkerAgent(agent: AgentLike): boolean {
  return isWorkerTier(resolvePromptTier({ agent }));
}

/** Whether `agent` is an L0 Root Lead or L1 Coordinator. */
function isLeadAgent(agent: AgentLike): boolean {
  return isLeadTier(resolvePromptTier({ agent }));
}

/** Resolve configured deferred group definitions. */
export function resolveGroups(config: ToolGateConfig): readonly DeferredGroupDef[] {
  if (!Array.isArray(config.groups) || config.groups.length === 0) return DEFAULT_DEFERRED_GROUPS;
  return config.groups;
}

/** Resolve configured maximum groups activated per `tool_search` call. */
export function resolveMaxActivate(config: ToolGateConfig): number {
  return typeof config.maxActivatePerCall === "number" && config.maxActivatePerCall > 0
    ? Math.floor(config.maxActivatePerCall)
    : DEFAULT_MAX_ACTIVATE_PER_CALL;
}

/** Summarize available deferred groups into one compact line for the `tool_search` description. */
export function staticGroupSummary(groups: readonly DeferredGroupDef[]): string {
  return groups.map((group) => `${group.id} (${group.tools.join(", ")})`).join("; ");
}

/** Extract an `AgentLike` from either `{ agent, signal }` or a direct agent payload. */
export function extractAgent(payload: unknown): AgentLike | undefined {
  if (payload === null || payload === undefined || typeof payload !== "object") return undefined;
  const record = payload as { agent?: unknown };
  if (record.agent !== undefined && record.agent !== null && typeof record.agent === "object") {
    return record.agent as AgentLike;
  }
  return payload as AgentLike;
}

export interface ToolVisibilityController {
  readonly groups: readonly DeferredGroupDef[];
  readonly maxActivate: number;
  activateTool(agent: AgentLike, toolName: string): boolean;
  syncDeferredGlobalTools(
    agent: AgentLike | undefined,
    precomputedGlobals?: readonly string[],
  ): void;
  syncAutoActivations(
    agent: AgentLike | undefined,
    signal?: AbortSignal,
    options?: { readonly forceLspRescan?: boolean },
  ): Promise<void>;
  liveCatalogFor(agent: AgentLike | undefined): Map<string, CatalogGroupEntry>;
  handleToolsChange(): void;
  untrackAgent(agent: AgentLike | undefined): void;
  findAgent(sessionId: string): AgentLike | undefined;
  clear(): void;
  createGateService(): KagariToolGateService;
}

/**
 * Create the per-plugin visibility controller managing deferred tool
 * restrictions, LSP workspace scanning, and auto-activation sync.
 */
export function createToolVisibilityController(
  ctx: KagariContext,
  config: ToolGateConfig,
): ToolVisibilityController {
  const enabled = config.enabled !== false;
  const groups = resolveGroups(config);
  const maxActivate = resolveMaxActivate(config);
  const lspExtensions = new Set(
    Array.isArray(config.lspExtensions) && config.lspExtensions.length > 0
      ? config.lspExtensions.map((ext) => String(ext).toLowerCase())
      : DEFAULT_LSP_EXTENSIONS,
  );

  /** Known static deferred tool names (for fast lookup). */
  const staticDeferredNames = new Set<string>();
  for (const group of groups) {
    for (const toolName of group.tools) staticDeferredNames.add(toolName);
  }
  const teamToolSet = new Set<string>(TEAM_AUTO_TOOLS);
  const mnemonHiddenSet = new Set<string>(MNEMON_HIDDEN_MAIN_TOOLS);

  /** Preset-scoped deferred tool names registered through `kagari-tool-defer` or `job_spawn`. */
  const presetDeferredNames = new Set<string>(["job_spawn"]);

  /** Workspace -> { matched: boolean, checkedAt: number } (bounded LRU). */
  const lspScanCache = new Map<string, { readonly matched: boolean; readonly checkedAt: number }>();

  function getLspScanCache(
    dir: string,
  ): { readonly matched: boolean; readonly checkedAt: number } | undefined {
    const entry = lspScanCache.get(dir);
    if (entry === undefined) return undefined;
    // Refresh LRU recency.
    lspScanCache.delete(dir);
    lspScanCache.set(dir, entry);
    return entry;
  }

  function setLspScanCache(
    dir: string,
    entry: { readonly matched: boolean; readonly checkedAt: number },
  ): void {
    if (lspScanCache.has(dir)) {
      lspScanCache.delete(dir);
    } else {
      while (lspScanCache.size >= MAX_LSP_SCAN_CACHE) {
        const oldest = lspScanCache.keys().next().value;
        if (oldest === undefined) break;
        lspScanCache.delete(oldest);
      }
    }
    lspScanCache.set(dir, entry);
  }

  /** Live preset-owned agents tracked for dynamic `tools/change` restriction passes (cleaned up on `agent/disposed`). */
  const trackedAgents = new Set<AgentLike>();
  /** Re-entrancy depth for our own `tools.restrict()` / disposer calls (which synchronously emit `tools/change`). */
  let selfMutationDepth = 0;
  /** Agents currently running `syncDeferredGlobalTools` (prevents recursive restriction loops). */
  const syncingAgents = new WeakSet<AgentLike>();
  /** Global tool name list last synced by `tools/change`, to skip unrelated scope restrictions. */
  let lastToolsChangeGlobalKey: string | undefined;

  /**
   * Release one host tool's restriction and mark it activated monotonically.
   * @returns true if this call newly activated the tool.
   */
  function activateTool(agent: AgentLike, toolName: string): boolean {
    const state = ensureGateState(agent);
    const wasActive = state.activatedTools.has(toolName);
    state.activatedTools.add(toolName);
    const dispose = state.disposers.get(toolName);
    if (dispose !== undefined) {
      state.disposers.delete(toolName);
      selfMutationDepth += 1;
      try {
        dispose();
      } catch {
        // Already disposed when agent scope closed.
      } finally {
        selfMutationDepth -= 1;
      }
    }
    return !wasActive;
  }

  /** List global tool names currently registered on `ctx.tools` (0.2.3 `getAll()` or 0.2.2 `definitions()`). */
  function globalToolNames(): string[] {
    const raw =
      typeof ctx.tools?.getAll === "function"
        ? ctx.tools.getAll()
        : typeof ctx.tools?.definitions === "function"
          ? ctx.tools.definitions()
          : undefined;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((def) => def?.name)
      .filter((toolName): toolName is string => typeof toolName === "string");
  }

  /**
   * Mirror parent L0's activated tool set onto a `sidecar:inspector` child so the
   * forked sidecar inherits the exact same tool schema list (preserving L0 KV-Cache),
   * while `kagari-goal-review` enforces strict read-only execution at runtime.
   */
  function mirrorParentGateForInspector(agent: AgentLike): void {
    if (resolvePromptTier({ agent }) !== "sidecar:inspector") return;
    const parentId = agent.session?.header?.parentSession;
    if (typeof parentId !== "string" || parentId === "") return;
    const parent = ctx.agents?.get?.(parentId);
    const parentState = peekGateState(parent);
    if (parentState === undefined) return;
    const state = ensureGateState(agent);
    for (const groupId of parentState.activatedGroups) state.activatedGroups.add(groupId);
    for (const toolName of parentState.activatedTools) activateTool(agent, toolName);
  }

  /** Decide whether a tool should start restricted for `agent`. */
  function shouldRestrictGlobal(toolName: string, agent: AgentLike): boolean {
    if (toolName === "tool_search" || toolName === "run_code") return false;
    if (mnemonHiddenSet.has(toolName)) return true;
    const tier = resolvePromptTier({ agent });
    if (tier === "worker" && WORKER_RESTRICTED_TOOLS.has(toolName)) return true;
    if (tier === "coordinator" && NON_ROOT_RESTRICTED_TOOLS.has(toolName)) return true;
    if (presetDeferredNames.has(toolName)) return true;
    if (staticDeferredNames.has(toolName)) return true;
    if (teamToolSet.has(toolName)) return true;
    return mcpGroupOf(toolName) !== undefined;
  }

  /**
   * Idempotently restrict all deferred/MCP global and preset-scoped tools for `agent`.
   * Safe to invoke on `agent/created`, `agent/pre-step`, and `tools/change` so
   * late-starting or reconnected MCP servers can never bypass the gate.
   * Under PTC (where `ctx.tools.getAll()` only lists `run_code`), also restricts
   * all known deferred/hidden/tier-restricted tool names directly (`restrict({ deny })`
   * accepts unoffered names in DSH 0.3.0+).
   */
  function syncDeferredGlobalTools(
    agent: AgentLike | undefined,
    precomputedGlobals?: readonly string[],
  ): void {
    if (!enabled || agent === undefined || agent === null || typeof agent !== "object") return;
    if (syncingAgents.has(agent)) return;
    syncingAgents.add(agent);
    try {
      const agentTools = agent.ctx?.tools;
      if (isMnemonManagedAgent(agent)) {
        // Hide `tool_search` from mnemon-managed background subagents while keeping
        // all mnemon/host tools unrestricted for idle and skill review.
        if (agentTools !== undefined && typeof agentTools.restrict === "function") {
          const state = ensureGateState(agent);
          if (!state.disposers.has("tool_search")) {
            selfMutationDepth += 1;
            try {
              const dispose = agentTools.restrict({ deny: ["tool_search"] });
              if (typeof dispose === "function") state.disposers.set("tool_search", dispose);
            } catch {
              // Non-fatal if agent scope already closed.
            } finally {
              selfMutationDepth -= 1;
            }
          }
        }
        return;
      }

      trackedAgents.add(agent);
      const state = ensureGateState(agent);
      state.initialized = true;
      mirrorParentGateForInspector(agent);
      for (const presetTool of presetDeferredNames) {
        registerDeferredToolForAgent(agent, presetTool);
      }

      if (agentTools === undefined || typeof agentTools.restrict !== "function") return;

      // Reconcile existing restrictions: if a previously restricted tool
      // (such as `subagent`) is no longer restricted (e.g. tier upgraded to
      // `coordinator`), release its deny disposer immediately.
      for (const restrictedTool of state.disposers.keys()) {
        if (!shouldRestrictGlobal(restrictedTool, agent)) {
          activateTool(agent, restrictedTool);
        }
      }

      const globals = precomputedGlobals ?? globalToolNames();
      const isPtcRoot = globals.length === 1 && globals[0] === "run_code";
      const candidates = new Set<string>(globals);
      for (const presetTool of presetDeferredNames) candidates.add(presetTool);
      if (isPtcRoot) {
        for (const toolName of staticDeferredNames) candidates.add(toolName);
        for (const toolName of teamToolSet) candidates.add(toolName);
        for (const toolName of mnemonHiddenSet) candidates.add(toolName);
        for (const toolName of WORKER_RESTRICTED_TOOLS) candidates.add(toolName);
        for (const toolName of NON_ROOT_RESTRICTED_TOOLS) candidates.add(toolName);
        for (const toolName of MCP_RESOURCE_TOOLS) candidates.add(toolName);
      }

      for (const toolName of candidates) {
        if (!shouldRestrictGlobal(toolName, agent)) continue;
        if (state.activatedTools.has(toolName)) continue;

        // If the tool belongs to an MCP server group already activated in this session
        // (e.g. an MCP server reconnected mid-session), honor the prior activation.
        const mcpGroup = mcpGroupOf(toolName);
        if (mcpGroup !== undefined && state.activatedGroups.has(mcpGroup.id)) {
          state.activatedTools.add(toolName);
          continue;
        }

        if (state.disposers.has(toolName)) continue;
        if (!mnemonHiddenSet.has(toolName)) {
          state.deferredTools.add(toolName);
        }
        selfMutationDepth += 1;
        try {
          const dispose = agentTools.restrict({ deny: [toolName] });
          if (typeof dispose === "function") state.disposers.set(toolName, dispose);
        } catch {
          // Tool may be scoped or absent in this composition; skip cleanly.
        } finally {
          selfMutationDepth -= 1;
        }
      }
    } finally {
      syncingAgents.delete(agent);
    }
  }

  /**
   * Check state-based auto-activations (`team_task_*`, `lsp`) before each step.
   * Monotonic: once unlocked in a session, tools stay unlocked to preserve KV-Cache.
   */
  async function syncAutoActivations(
    agent: AgentLike | undefined,
    signal?: AbortSignal,
    options?: { readonly forceLspRescan?: boolean },
  ): Promise<void> {
    if (!enabled || agent === undefined || agent === null || typeof agent !== "object") return;
    syncDeferredGlobalTools(agent);
    if (isMnemonManagedAgent(agent)) return;
    const state = ensureGateState(agent);

    // 1. Agent Teams auto-activation (always enabled for L0 Root & L1 Coordinator).
    if (isLeadAgent(agent) && (await ensureAndCheckTeamEnabled(ctx, agent, signal))) {
      for (const toolName of TEAM_AUTO_TOOLS) {
        if (state.disposers.has(toolName)) activateTool(agent, toolName);
      }
    }

    // 2. LSP auto-activation when workspace contains source files matching configured extensions.
    if (state.disposers.has("lsp") && !state.activatedTools.has("lsp")) {
      const wd = ctx.get?.("workingDirectory") as WorkingDirectoryServiceLike | undefined;
      if (wd !== undefined && typeof wd.ensure === "function") {
        let dir: string | undefined;
        try {
          dir = await wd.ensure(agent, signal);
        } catch {
          dir = undefined;
        }
        if (typeof dir === "string" && dir !== "") {
          const now = Date.now();
          let cached = getLspScanCache(dir);
          const shouldRescan =
            cached === undefined ||
            now - cached.checkedAt > WORKSPACE_CACHE_TTL_MS ||
            (options?.forceLspRescan === true && !cached.matched);
          if (shouldRescan) {
            cached = { matched: await workspaceHasExtension(dir, lspExtensions), checkedAt: now };
            setLspScanCache(dir, cached);
          }
          if (cached?.matched === true) activateTool(agent, "lsp");
        }
      }
    }
  }

  /** Build the live deferred group catalog visible to `agent`. */
  function liveCatalogFor(agent: AgentLike | undefined): Map<string, CatalogGroupEntry> {
    const globals = globalToolNames();
    const isPtcRoot = globals.length === 1 && globals[0] === "run_code";
    const known = new Set<string>([
      ...globals,
      ...presetDeferredNames,
      ...(isPtcRoot ? staticDeferredNames : []),
    ]);
    const state = agent !== undefined ? ensureGateState(agent) : undefined;
    if (state !== undefined) {
      for (const toolName of state.deferredTools) known.add(toolName);
    }
    const visibleGroups =
      agent !== undefined && isWorkerAgent(agent)
        ? groups.filter((group) => !WORKER_HIDDEN_GROUPS.has(group.id))
        : groups;
    return buildGroupCatalog(visibleGroups, known);
  }

  return {
    groups,
    maxActivate,
    activateTool,
    syncDeferredGlobalTools,
    syncAutoActivations,
    liveCatalogFor,
    handleToolsChange(): void {
      if (selfMutationDepth > 0 || trackedAgents.size === 0) return;
      const globals = globalToolNames();
      const key = globals.join("\0");
      if (key === lastToolsChangeGlobalKey) return;
      lastToolsChangeGlobalKey = key;
      for (const agent of trackedAgents) syncDeferredGlobalTools(agent, globals);
    },
    untrackAgent(agent: AgentLike | undefined): void {
      if (agent !== undefined) trackedAgents.delete(agent);
    },
    findAgent(sessionId: string): AgentLike | undefined {
      for (const agent of trackedAgents) {
        if (agent.id === sessionId) return agent;
      }
      return ctx.agents?.get?.(sessionId);
    },
    clear(): void {
      lspScanCache.clear();
      trackedAgents.clear();
    },
    createGateService(): KagariToolGateService {
      return Object.freeze({
        outerTools: ctx.tools,
        recordDeferredPresetTool(toolName: string): void {
          if (presetDeferredNames.has(toolName)) return;
          presetDeferredNames.add(toolName);
          for (const agent of trackedAgents) syncDeferredGlobalTools(agent);
        },
      });
    },
  };
}
