/**
 * `kagari-tool-gate` — three-tier tool visibility & `tool_search` activation.
 *
 * 中文说明：把实测 42-75+ 个工具面收敛为三层，同时零改动 DSH 内核并保 KV-Cache：
 * 1. 核心高频工具首轮常驻；
 * 2. 状态自动激活工具（`job_bypass`、`job_input`、`team_task_*`、`lsp`）按会话状态自动解锁，无需搜索；
 * 3. 低频/重型工具与全部 MCP 服务器按组延迟加载，通过 `tool_search` 单调激活（会话内永不卸载，
 *    走 DSH `developer/message` `tool-addition` 协议保前缀缓存）。
 */

import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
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
  registerDeferredToolForAgent,
} from "../lib/tool-gate-state.js";
import { isMnemonManagedAgent } from "../lib/mnemon.js";
import { isLeadTier, isWorkerTier, resolvePromptTier } from "../lib/tier.js";

export const name = "kagari-tool-gate";

export const inject = ["tools", "agents"];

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
/** Root-only deferred groups hidden from leaf L2 workers. */
const WORKER_HIDDEN_GROUPS = new Set(["schedule", "workflow", "recall"]);
/** Root-only core tools restricted on non-root task agents (L1 coordinator & L2 worker). */
const NON_ROOT_RESTRICTED_TOOLS = new Set(["goal"]);
/** Delegation tools restricted on leaf L2 workers (in case registered globally). */
const WORKER_RESTRICTED_TOOLS = new Set(["goal", "subagent"]);

/**
 * Shallow bounded scan checking whether `rootDir` contains any file matching `extensions`.
 * Runs at depth <= 2 and visits at most `MAX_SCAN_ENTRIES` directory entries.
 * @param {string} rootDir
 * @param {ReadonlySet<string>} extensions
 * @returns {boolean}
 */
function workspaceHasExtension(rootDir, extensions) {
  let visited = 0;
  /** @type {Array<{ dir: string, depth: number }>} */
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0 && visited < MAX_SCAN_ENTRIES) {
    const current = queue.shift();
    if (current === undefined) break;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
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
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} agent
 * @param {AbortSignal | undefined} [signal]
 * @returns {Promise<boolean>}
 */
async function ensureAndCheckTeamEnabled(ctx, agent, signal) {
  const teams = ctx.get?.("agentTeams");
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

/**
 * Whether `agent` is a leaf L2 worker.
 * @param {Record<string, any>} agent
 * @returns {boolean}
 */
function isWorkerAgent(agent) {
  return isWorkerTier(resolvePromptTier({ agent }));
}

/**
 * Whether `agent` is an L0 Root Lead or L1 Coordinator.
 * @param {Record<string, any>} agent
 * @returns {boolean}
 */
function isLeadAgent(agent) {
  return isLeadTier(resolvePromptTier({ agent }));
}

/**
 * Resolve configured deferred group definitions.
 * @param {Record<string, any>} config
 */
function resolveGroups(config) {
  if (!Array.isArray(config.groups) || config.groups.length === 0) return DEFAULT_DEFERRED_GROUPS;
  return config.groups;
}

/**
 * Summarize available deferred groups into one compact line for the `tool_search` description.
 * @param {readonly { id: string, summary: string, tools: readonly string[] }[]} groups
 * @returns {string}
 */
function staticGroupSummary(groups) {
  return groups.map((group) => `${group.id} (${group.tools.join(", ")})`).join("; ");
}

/**
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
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
  const staticDeferredNames = new Set();
  for (const group of groups) {
    for (const toolName of group.tools) staticDeferredNames.add(toolName);
  }
  const teamToolSet = new Set(TEAM_AUTO_TOOLS);
  const mnemonHiddenSet = new Set(MNEMON_HIDDEN_MAIN_TOOLS);

  /** Preset-scoped deferred tool names registered through `kagari-tool-defer` or `job_spawn`. */
  const presetDeferredNames = new Set(["job_spawn"]);

  /** Workspace -> { matched: boolean, checkedAt: number }. */
  const lspScanCache = new Map();

  /** Live agents tracked for dynamic `tools/change` restriction passes (cleaned up on `agent/disposed`). */
  const trackedAgents = new Set();

  /**
   * Release one host tool's restriction and mark it activated monotonically.
   * @param {Record<string, any>} agent
   * @param {string} toolName
   * @returns {boolean} true if this call newly activated the tool.
   */
  function activateTool(agent, toolName) {
    const state = ensureGateState(agent);
    const wasActive = state.activatedTools.has(toolName);
    state.activatedTools.add(toolName);
    const dispose = state.disposers.get(toolName);
    if (dispose !== undefined) {
      state.disposers.delete(toolName);
      try {
        dispose();
      } catch {
        // Already disposed when agent scope closed.
      }
    }
    return !wasActive;
  }

  /**
   * List global tool names currently registered on `ctx.tools`.
   * @returns {string[]}
   */
  function globalToolNames() {
    if (typeof ctx.tools.definitions !== "function") return [];
    return ctx.tools
      .definitions()
      .map((def) => def?.name)
      .filter((n) => typeof n === "string");
  }

  /**
   * Decide whether a global tool should start restricted for `agent`.
   * @param {string} toolName
   * @param {Record<string, any>} agent
   * @returns {boolean}
   */
  function shouldRestrictGlobal(toolName, agent) {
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
   * @param {Record<string, any> | undefined} agent
   */
  function syncDeferredGlobalTools(agent) {
    if (!enabled || agent === undefined || agent === null || typeof agent !== "object") return;
    if (isMnemonManagedAgent(agent)) return;
    trackedAgents.add(agent);
    const state = ensureGateState(agent);
    state.initialized = true;
    for (const presetTool of presetDeferredNames) {
      registerDeferredToolForAgent(agent, presetTool);
    }

    const agentTools = agent.ctx?.tools;
    if (agentTools === undefined || typeof agentTools.restrict !== "function") return;

    for (const toolName of globalToolNames()) {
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
      try {
        const dispose = agentTools.restrict({ deny: [toolName] });
        if (typeof dispose === "function") state.disposers.set(toolName, dispose);
      } catch {
        // Tool may be scoped or absent in this composition; skip cleanly.
      }
    }
  }

  /**
   * Check state-based auto-activations (`team_task_*`, `lsp`) before each step.
   * Monotonic: once unlocked in a session, tools stay unlocked to preserve KV-Cache.
   * @param {Record<string, any> | undefined} agent
   * @param {AbortSignal | undefined} signal
   */
  async function syncAutoActivations(agent, signal) {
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
      const wd = ctx.get?.("workingDirectory");
      if (wd !== undefined && typeof wd.ensure === "function") {
        let dir;
        try {
          dir = await wd.ensure(agent, signal);
        } catch {
          dir = undefined;
        }
        if (typeof dir === "string" && dir !== "") {
          const now = Date.now();
          let cached = lspScanCache.get(dir);
          if (cached === undefined || now - cached.checkedAt > WORKSPACE_CACHE_TTL_MS) {
            cached = { matched: workspaceHasExtension(dir, lspExtensions), checkedAt: now };
            lspScanCache.set(dir, cached);
          }
          if (cached.matched) activateTool(agent, "lsp");
        }
      }
    }
  }

  /**
   * Build the live deferred group catalog visible to `agent`.
   * @param {Record<string, any> | undefined} agent
   */
  function liveCatalogFor(agent) {
    const known = new Set([...globalToolNames(), ...presetDeferredNames]);
    const state = agent !== undefined ? ensureGateState(agent) : undefined;
    if (state !== undefined) {
      for (const name of state.deferredTools) known.add(name);
    }
    const visibleGroups =
      agent !== undefined && isWorkerAgent(agent)
        ? groups.filter((group) => !WORKER_HIDDEN_GROUPS.has(group.id))
        : groups;
    return buildGroupCatalog(visibleGroups, known);
  }

  // Publish isolated service for `kagari-tool-defer` inside the same `tool-gate` isolate realm.
  ctx.provide(
    "kagariToolGate",
    Object.freeze({
      outerTools: ctx.tools,
      /**
       * Record one preset-scoped tool deferred via `kagari-tool-defer`.
       * @param {string} toolName
       */
      recordDeferredPresetTool(toolName) {
        presetDeferredNames.add(toolName);
      },
      /**
       * Wrap a preset tool's `when` predicate so it stays hidden until activated.
       * @param {string} toolName
       * @param {((actCtx: any) => boolean | Promise<boolean>) | undefined} innerWhen
       */
      whenFor(toolName, innerWhen) {
        presetDeferredNames.add(toolName);
        return async (actCtx) => {
          if (enabled && actCtx?.agent !== undefined) {
            syncDeferredGlobalTools(actCtx.agent);
            const state = ensureGateState(actCtx.agent);
            if (!state.activatedTools.has(toolName)) return false;
          }
          return innerWhen === undefined ? true : Boolean(await innerWhen(actCtx));
        };
      },
    }),
  );

  // Restrict deferred host/MCP tools and sync step-1 auto-activations (team_task_*, lsp)
  // right inside serial `agent/created` so step 1 `resolve()` sees the exact initial tool set.
  // DSH passes `{ agent, source, signal }` as the `agent/created` payload.
  ctx.effect(
    () =>
      ctx.on("agent/created", async (payload) => {
        const agent = payload?.agent ?? payload;
        await syncAutoActivations(agent, payload?.signal);
      }),
    "kagari-tool-gate.agent-created",
  );

  ctx.effect(
    () =>
      ctx.on("agent/disposed", (payload) => {
        const agent = payload?.agent ?? payload;
        if (agent !== undefined) trackedAgents.delete(agent);
      }),
    "kagari-tool-gate.agent-disposed",
  );

  // Catch MCP servers / global tools registered asynchronously after `agent/created`
  // (e.g. slow stdio startup or mid-session reconnect) before the next step's `resolve()`.
  ctx.effect(
    () =>
      ctx.on("tools/change", () => {
        const allAgents = new Set(trackedAgents);
        if (typeof ctx.agents?.list === "function") {
          for (const agent of ctx.agents.list()) allAgents.add(agent);
        }
        for (const agent of allAgents) syncDeferredGlobalTools(agent);
      }),
    "kagari-tool-gate.tools-change",
  );

  // Sync state-based auto-activations (team_task_*, lsp) before each step.
  ctx.effect(
    () =>
      ctx.on("agent/pre-step", async (event, next) => {
        await syncAutoActivations(event?.agent, event?.signal);
        return next();
      }),
    "kagari-tool-gate.pre-step",
  );

  // Also initialize any already-live agents in this scope.
  if (typeof ctx.agents?.list === "function") {
    for (const agent of ctx.agents.list()) syncDeferredGlobalTools(agent);
  }

  const groupIndexHint = staticGroupSummary(groups);

  ctx.tools.register({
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
        const lines = [];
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
    async execute(args, exec) {
      const query = typeof args?.query === "string" ? args.query : "";
      const agent = exec.agent;
      if (agent !== undefined) syncDeferredGlobalTools(agent);

      const catalog = liveCatalogFor(agent);
      const match = matchToolQuery(catalog, query, maxActivate);
      const state = agent !== undefined ? ensureGateState(agent) : undefined;

      /** @type {string[]} */
      const activated = [];
      /** @type {string[]} */
      const alreadyActive = [];

      if (!match.listOnly && agent !== undefined && state !== undefined) {
        for (const groupId of match.matchedGroups) state.activatedGroups.add(groupId);
        for (const toolName of match.matchedTools) {
          if (activateTool(agent, toolName)) activated.push(toolName);
          else alreadyActive.push(toolName);
        }
      }

      const groupRows = [...catalog.values()].map((entry) => ({
        id: entry.id,
        summary: entry.summary,
        tools: entry.tools,
        active:
          state !== undefined &&
          entry.tools.every(
            (name) => state.activatedTools.has(name) || !state.deferredTools.has(name),
          ),
      }));

      return {
        activated,
        alreadyActive,
        ...(match.truncated ? { truncated: true } : {}),
        groups: groupRows,
      };
    },
  });
}
