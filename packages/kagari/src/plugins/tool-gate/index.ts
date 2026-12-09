/**
 * `kagari-tool-gate` — three-tier tool visibility & `tool_search` activation.
 *
 * 中文说明：把实测 42-75+ 个工具面收敛为三层，同时零改动 DSH 内核并保 KV-Cache：
 * 1. 核心高频工具首轮常驻；
 * 2. 状态自动激活工具（`job_bypass`、`job_input`、`team_task_*`、`lsp`）按会话状态自动解锁，无需搜索；
 * 3. 低频/重型工具与全部 MCP 服务器按组延迟加载，通过 `tool_search` 单调激活（会话内永不卸载，
 *    走 DSH `developer/message` `tool-addition` 协议保前缀缓存）。
 * @module plugins/tool-gate
 */

import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type {
  AgentLike,
  ContentBlockLike,
  Disposer,
  KagariContext,
  ToolDefinitionLike,
  ToolExecLike,
  ToolResultLike,
  ToolsServiceLike,
} from "../../types/dsh.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { isLeadTier, isWorkerTier, onAgentTierMarked, resolvePromptTier } from "../lib/tier.ts";
import {
  DEFAULT_DEFERRED_GROUPS,
  DEFAULT_LSP_EXTENSIONS,
  DEFAULT_MAX_ACTIVATE_PER_CALL,
  MNEMON_HIDDEN_MAIN_TOOLS,
  TEAM_AUTO_TOOLS,
  buildGroupCatalog,
  ensureGateState,
  matchToolQuery,
  mcpGroupOf,
  peekGateState,
  registerDeferredToolForAgent,
  type CatalogGroupEntry,
  type DeferredGroupDef,
} from "../lib/tool-gate-state.ts";

export const name = "kagari-tool-gate";

export const inject = ["tools", "agents"];

export interface ToolGateConfig {
  readonly enabled?: boolean;
  readonly groups?: readonly DeferredGroupDef[];
  readonly maxActivatePerCall?: number;
  readonly lspExtensions?: readonly string[];
}

export type ToolWhenPredicate = (actCtx: {
  readonly agent?: AgentLike;
  readonly [key: string]: unknown;
}) => boolean | Promise<boolean>;

export interface KagariToolGateService {
  readonly outerTools: ToolsServiceLike | undefined;
  recordDeferredPresetTool(toolName: string): void;
  whenFor(
    toolName: string,
    innerWhen?: ToolWhenPredicate,
  ): (actCtx: { readonly agent?: AgentLike; readonly [key: string]: unknown }) => Promise<boolean>;
}

interface AgentTeamsServiceLike {
  isEnabled?(agent: AgentLike): boolean;
  setEnabled?(agent: AgentLike, enabled: boolean, signal?: AbortSignal): Promise<unknown> | unknown;
}

interface WorkingDirectoryServiceLike {
  ensure?(agent: AgentLike, signal?: AbortSignal): Promise<string>;
}

interface ToolSearchGroupRow {
  readonly id: string;
  readonly summary: string;
  readonly tools: string[];
  readonly active: boolean;
}

interface ToolSearchOutputValue {
  readonly activated: string[];
  readonly alreadyActive: string[];
  readonly truncated?: boolean;
  readonly groups: ToolSearchGroupRow[];
}

interface ToolSearchDefinition extends ToolDefinitionLike {
  readonly output: {
    readonly schema: Record<string, unknown>;
    readonly render: (
      args: Record<string, unknown>,
      value: ToolSearchOutputValue,
    ) => readonly ContentBlockLike[];
  };
  presentCall(args: Record<string, unknown> | undefined): {
    readonly card: string;
    readonly title: string;
  };
  presentResult(
    args: Record<string, unknown> | undefined,
    result: ToolResultLike,
  ): {
    readonly card: string;
    readonly title: string;
    readonly content: readonly ContentBlockLike[];
  };
  isConcurrencySafe(): boolean;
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
const AUTO_SYNC_TRIGGER_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "working_directory",
  "enter_worktree",
  "bash",
  "team_task_create",
]);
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
function resolveGroups(config: ToolGateConfig): readonly DeferredGroupDef[] {
  if (!Array.isArray(config.groups) || config.groups.length === 0) return DEFAULT_DEFERRED_GROUPS;
  return config.groups;
}

/** Summarize available deferred groups into one compact line for the `tool_search` description. */
function staticGroupSummary(groups: readonly DeferredGroupDef[]): string {
  return groups.map((group) => `${group.id} (${group.tools.join(", ")})`).join("; ");
}

/** Extract an `AgentLike` from either `{ agent, signal }` or a direct agent payload. */
function extractAgent(payload: unknown): AgentLike | undefined {
  if (payload === null || payload === undefined || typeof payload !== "object") return undefined;
  const record = payload as { agent?: unknown };
  if (record.agent !== undefined && record.agent !== null && typeof record.agent === "object") {
    return record.agent as AgentLike;
  }
  return payload as AgentLike;
}

export function apply(ctx: KagariContext, config: ToolGateConfig = {}): void {
  const enabled = config.enabled !== false;
  const groups = resolveGroups(config);
  const maxActivate =
    typeof config.maxActivatePerCall === "number" && config.maxActivatePerCall > 0
      ? Math.floor(config.maxActivatePerCall)
      : DEFAULT_MAX_ACTIVATE_PER_CALL;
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

  /** Decide whether a global tool should start restricted for `agent`. */
  function shouldRestrictGlobal(toolName: string, agent: AgentLike): boolean {
    if (toolName === "tool_search") return false;
    if (mnemonHiddenSet.has(toolName)) return true;
    const tier = resolvePromptTier({ agent });
    if (tier === "worker" && WORKER_RESTRICTED_TOOLS.has(toolName)) return true;
    if (tier === "coordinator" && NON_ROOT_RESTRICTED_TOOLS.has(toolName)) return true;
    if (staticDeferredNames.has(toolName)) return true;
    if (teamToolSet.has(toolName)) return true;
    return mcpGroupOf(toolName) !== undefined;
  }

  /**
   * Idempotently restrict all currently registered deferred/MCP global tools for `agent`
   * and register preset deferred names. Safe to invoke on `agent/created`, `agent/pre-step`,
   * and `tools/change` so late-starting or reconnected MCP servers can never bypass the gate.
   */
  function syncDeferredGlobalTools(
    agent: AgentLike | undefined,
    precomputedGlobals?: readonly string[],
  ): void {
    if (!enabled || agent === undefined || agent === null || typeof agent !== "object") return;
    if (isMnemonManagedAgent(agent)) return;
    if (syncingAgents.has(agent)) return;
    syncingAgents.add(agent);
    try {
      trackedAgents.add(agent);
      const state = ensureGateState(agent);
      state.initialized = true;
      mirrorParentGateForInspector(agent);
      for (const presetTool of presetDeferredNames) {
        registerDeferredToolForAgent(agent, presetTool);
      }

      const agentTools = agent.ctx?.tools;
      if (agentTools === undefined || typeof agentTools.restrict !== "function") return;

      // Reconcile existing restrictions: if a previously restricted global tool
      // (such as `subagent`) is no longer restricted (e.g. tier upgraded to
      // `coordinator`), release its deny disposer immediately.
      for (const restrictedTool of state.disposers.keys()) {
        if (!shouldRestrictGlobal(restrictedTool, agent)) {
          activateTool(agent, restrictedTool);
        }
      }

      const globals = precomputedGlobals ?? globalToolNames();
      for (const toolName of globals) {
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
    if (isMnemonManagedAgent(agent)) return;
    syncDeferredGlobalTools(agent);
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
    const known = new Set<string>([...globalToolNames(), ...presetDeferredNames]);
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

  const gateService: KagariToolGateService = Object.freeze({
    outerTools: ctx.tools,
    recordDeferredPresetTool(toolName: string): void {
      presetDeferredNames.add(toolName);
    },
    whenFor(toolName: string, innerWhen?: ToolWhenPredicate) {
      presetDeferredNames.add(toolName);
      return async (actCtx: {
        readonly agent?: AgentLike;
        readonly [key: string]: unknown;
      }): Promise<boolean> => {
        if (enabled && actCtx?.agent !== undefined) {
          syncDeferredGlobalTools(actCtx.agent);
          const state = ensureGateState(actCtx.agent);
          if (!state.activatedTools.has(toolName)) return false;
        }
        return innerWhen === undefined ? true : Boolean(await innerWhen(actCtx));
      };
    },
  });

  // Publish isolated service for `kagari-tool-defer` inside the same `tool-gate` isolate realm.
  ctx.provide?.("kagariToolGate", gateService);

  // Restrict deferred host/MCP tools and sync step-1 auto-activations (team_task_*, lsp)
  // right inside serial `agent/created` so step 1 `resolve()` sees the exact initial tool set.
  // DSH passes `{ agent, source, signal }` as the `agent/created` payload.
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/created",
      async (
        payload: { readonly agent?: AgentLike; readonly signal?: AbortSignal } | AgentLike,
      ) => {
        const agent = extractAgent(payload);
        const signal =
          payload !== null && typeof payload === "object" && "signal" in payload
            ? (payload.signal as AbortSignal | undefined)
            : undefined;
        await syncAutoActivations(agent, signal);
      },
    );
  }, "kagari-tool-gate.agent-created");

  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("agent/disposed", (payload: { readonly agent?: AgentLike } | AgentLike) => {
      const agent = extractAgent(payload);
      if (agent !== undefined) trackedAgents.delete(agent);
    });
  }, "kagari-tool-gate.agent-disposed");

  // Catch MCP servers / global tools registered asynchronously after `agent/created`
  // (e.g. slow stdio startup or mid-session reconnect) before the next step's `resolve()`.
  // Scoped strictly to `trackedAgents` (preset-owned agents); never iterate global
  // `ctx.agents.list()`, which includes agents bound to other presets (e.g. `standard`).
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on("tools/change", () => {
      if (selfMutationDepth > 0 || trackedAgents.size === 0) return;
      const globals = globalToolNames();
      const key = globals.join("\0");
      if (key === lastToolsChangeGlobalKey) return;
      lastToolsChangeGlobalKey = key;
      for (const agent of trackedAgents) syncDeferredGlobalTools(agent, globals);
    });
  }, "kagari-tool-gate.tools-change");

  // Sync state-based auto-activations (team_task_*, lsp) before each step.
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "agent/pre-step",
      async (
        event: { readonly agent?: AgentLike; readonly signal?: AbortSignal } | undefined,
        next: () => Promise<unknown>,
      ) => {
        await syncAutoActivations(event?.agent, event?.signal);
        return next();
      },
    );
  }, "kagari-tool-gate.pre-step");

  // Re-sync auto-activations immediately when workspace/file/team tools finish
  // (before the next step's `tools.resolve()` runs, which precedes `agent/pre-step`).
  ctx.effect?.((): Disposer | void => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "tools/post-execute",
      async (
        exec: ToolExecLike | undefined,
        result: { readonly isError?: boolean } | undefined,
        next: () => Promise<unknown>,
      ) => {
        const decision = await next();
        if (
          result?.isError !== true &&
          exec?.agent !== undefined &&
          typeof exec.name === "string" &&
          AUTO_SYNC_TRIGGER_TOOLS.has(exec.name)
        ) {
          try {
            await syncAutoActivations(exec.agent, exec.signal, { forceLspRescan: true });
          } catch {
            // Non-fatal: never break a completed tool result.
          }
        }
        return decision;
      },
    );
  }, "kagari-tool-gate.post-execute");

  // Reconcile immediately when `kagari-spawn` marks a child's tier after `startActivation`.
  ctx.effect?.((): Disposer => {
    const offTier = onAgentTierMarked((sessionId) => {
      let target: AgentLike | undefined;
      for (const agent of trackedAgents) {
        if (agent.id === sessionId) {
          target = agent;
          break;
        }
      }
      target ??= ctx.agents?.get?.(sessionId);
      if (target !== undefined) {
        void syncAutoActivations(target).catch(() => undefined);
      }
    });
    return () => {
      offTier();
      lspScanCache.clear();
      trackedAgents.clear();
    };
  }, "kagari-tool-gate.tier-and-cleanup");

  const groupIndexHint = staticGroupSummary(groups);

  const toolSearchDef: ToolSearchDefinition = {
    name: "tool_search",
    // 中文：按组或关键字按需激活延迟加载的工具（含 MCP 服务器），激活后会话内单调保留
    // 以保 KV-Cache。传入 `*` 仅查看当前可用延迟组目录。
    description:
      "Discover and activate deferred tools for this session by group name or keyword (e.g. `schedule`, `workflow`, `pty`, `recall`, `web-deep`, `mcp:playwright`, or `*` to list all available deferred groups). " +
      "Activated tools stay available for the rest of the session (append-only for KV-Cache stability). " +
      `Built-in deferred groups: ${groupIndexHint}; plus any configured MCP servers as \`mcp:<server>\`.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description:
            'Group id, tool name, keyword (e.g. "schedule", "workflow", "pty", "mcp:playwright"), or "*" to list all available deferred groups without activating them.',
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["activated", "alreadyActive", "groups"],
        properties: {
          activated: { type: "array", items: { type: "string" } },
          alreadyActive: { type: "array", items: { type: "string" } },
          truncated: { type: "boolean" },
          groups: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "summary", "tools", "active"],
              properties: {
                id: { type: "string" },
                summary: { type: "string" },
                tools: { type: "array", items: { type: "string" } },
                active: { type: "boolean" },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines: string[] = [];
        if (value.activated.length > 0) {
          lines.push(`Activated tools (available next step): ${value.activated.join(", ")}`);
        }
        if (value.alreadyActive.length > 0) {
          lines.push(`Already active: ${value.alreadyActive.join(", ")}`);
        }
        if (value.truncated === true) {
          lines.push("Note: query matched many groups; refine with an exact group id for more.");
        }
        if (value.activated.length === 0 && value.alreadyActive.length === 0) {
          lines.push("Available deferred tool groups:");
        } else {
          lines.push("", "Deferred tool groups:");
        }
        if (value.groups.length === 0) {
          lines.push("  (none)");
        } else {
          for (const g of value.groups) {
            const tag = g.active ? "[active]" : "[deferred]";
            lines.push(`- ${g.id} ${tag}: ${g.summary} (${g.tools.join(", ")})`);
          }
        }
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    presentCall(args) {
      const q = typeof args?.query === "string" ? args.query : "*";
      return { card: "generic", title: `Search tools: ${q}` };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Tool search", content: [{ type: "text", text }] };
    },
    isConcurrencySafe: () => true,
    async execute(
      args: Record<string, unknown>,
      exec: ToolExecLike,
    ): Promise<ToolSearchOutputValue> {
      const query = typeof args?.query === "string" ? args.query : "";
      const agent = exec.agent;
      if (agent !== undefined) syncDeferredGlobalTools(agent);

      const catalog = liveCatalogFor(agent);
      const match = matchToolQuery(catalog, query, maxActivate);
      const state = agent !== undefined ? ensureGateState(agent) : undefined;

      const activated: string[] = [];
      const alreadyActive: string[] = [];

      if (!match.listOnly && agent !== undefined && state !== undefined) {
        for (const groupId of match.matchedGroups) state.activatedGroups.add(groupId);
        for (const toolName of match.matchedTools) {
          if (activateTool(agent, toolName)) activated.push(toolName);
          else alreadyActive.push(toolName);
        }
      }

      const groupRows: ToolSearchGroupRow[] = [...catalog.values()].map((entry) => ({
        id: entry.id,
        summary: entry.summary,
        tools: entry.tools,
        active:
          state !== undefined &&
          entry.tools.every(
            (toolName) => state.activatedTools.has(toolName) || !state.deferredTools.has(toolName),
          ),
      }));

      return {
        activated,
        alreadyActive,
        ...(match.truncated ? { truncated: true } : {}),
        groups: groupRows,
      };
    },
  };

  ctx.tools?.register(toolSearchDef, {
    when: ({ agent }: { readonly agent?: AgentLike }) =>
      agent === undefined || !isMnemonManagedAgent(agent),
  });
}
