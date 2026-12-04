/**
 * Pure per-agent tool-gate state, group catalog, and query matcher.
 *
 * 中文说明：管理每个 Agent 实例的工具门控状态（挂在 `WeakMap<Agent, GateState>` 上，
 * 无进程单例，单调激活永不卸载以保 KV-Cache）：
 * - 具名分组表：web-deep / schedule / workflow / pty / git / recall / media / skills / lsp / memory；
 * - 动态 MCP 分组：`mcp__<server>__<tool>` 自动按 server 归入 `mcp:<server>`；
 * - `tool_search` 查询支持按组名、工具名关键字或 `*`（仅列目录不激活）匹配。
 */

/**
 * @typedef {object} DeferredGroupDef
 * @property {string} id
 * @property {string} summary
 * @property {readonly string[]} tools
 */

/**
 * @typedef {object} GateState
 * @property {Set<string>} activatedTools
 * @property {Set<string>} activatedGroups
 * @property {Map<string, () => void>} disposers
 * @property {Set<string>} deferredTools
 * @property {boolean} initialized
 */

/**
 * Default deferred tool groups.
 * @type {readonly DeferredGroupDef[]}
 */
export const DEFAULT_DEFERRED_GROUPS = Object.freeze([
  Object.freeze({
    id: "web-deep",
    summary: "Deep web search & extraction via Exa",
    tools: Object.freeze(["exa_search", "exa_fetch"]),
  }),
  Object.freeze({
    id: "schedule",
    summary: "Scheduled follow-ups and recurring reminders",
    tools: Object.freeze(["schedule_create", "schedule_edit", "schedule_list", "schedule_view"]),
  }),
  Object.freeze({
    id: "workflow",
    summary: "Multi-step PTC workflows and bounded ralph loops",
    tools: Object.freeze(["workflow", "ralph"]),
  }),
  Object.freeze({
    id: "pty",
    summary: "Interactive PTY terminal sessions (job_input activates automatically once spawned)",
    tools: Object.freeze(["job_spawn"]),
  }),
  Object.freeze({
    id: "git",
    summary: "Git worktree creation and session working directory switching",
    tools: Object.freeze(["create_worktree", "working_directory"]),
  }),
  Object.freeze({
    id: "recall",
    summary: "Full-text search over past sessions",
    tools: Object.freeze(["session_recall"]),
  }),
  Object.freeze({
    id: "media",
    summary: "Rich artifact presentation cards",
    tools: Object.freeze(["present"]),
  }),
  Object.freeze({
    id: "skills",
    summary: "Full skill inventory including on-demand skills",
    tools: Object.freeze(["skill_index"]),
  }),
  Object.freeze({
    id: "lsp",
    summary: "Language-server definition, reference, implementation, and hover queries",
    tools: Object.freeze(["lsp"]),
  }),
  Object.freeze({
    id: "memory",
    summary:
      "Explicit memory space writes and view actions (daily reads use mnemon_recall & kanon_search; runtime memory stays available for automatic idle review)",
    tools: Object.freeze(["mnemon_view_action", "mnemon_remember"]),
  }),
]);

/**
 * Redundant/low-frequency Mnemon tools hidden from main kagari dialogue via per-agent
 * restriction while staying registered globally for Mnemon's background subagents.
 * Intentionally excludes `mnemon_subagent_result` (probed on parent by review admission
 * and required by delegated Mnemon children) and `mnemon_runtime_memory` (probed on
 * parent by `canReview(parent)` to enable automatic idle review).
 * @type {readonly string[]}
 */
export const MNEMON_HIDDEN_MAIN_TOOLS = Object.freeze([
  "mnemon_view_route",
  "mnemon_related",
  "mnemon_memory_bodies",
  "mnemon_status",
  "mnemon_link",
  "mnemon_forget",
  "mnemon_memory_body_create",
  "mnemon_memory_body_update",
  "mnemon_memory_body_merge",
  "mnemon_document_search",
  "mnemon_document_create",
  "mnemon_document_manage",
]);

/**
 * Tools auto-activated by Team state (never via tool_search on workers).
 * @type {readonly string[]}
 */
export const TEAM_AUTO_TOOLS = Object.freeze([
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
]);

/**
 * Default source extensions that auto-activate `lsp` when found in the workspace.
 * @type {readonly string[]}
 */
export const DEFAULT_LSP_EXTENSIONS = Object.freeze([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".java",
]);

/** Max tools activated by a broad multi-group query in one `tool_search` call. */
export const DEFAULT_MAX_ACTIVATE_PER_CALL = 16;

/** @type {WeakMap<object, GateState>} */
const states = new WeakMap();

/**
 * Return or initialize one agent's gate state.
 * @param {object} agent
 * @returns {GateState}
 */
export function ensureGateState(agent) {
  let state = states.get(agent);
  if (state === undefined) {
    state = {
      activatedTools: new Set(),
      activatedGroups: new Set(),
      disposers: new Map(),
      deferredTools: new Set(),
      initialized: false,
    };
    states.set(agent, state);
  }
  return state;
}

/**
 * Peek one agent's gate state without creating it.
 * @param {object | undefined} agent
 * @returns {GateState | undefined}
 */
export function peekGateState(agent) {
  if (agent === undefined || agent === null || typeof agent !== "object") return undefined;
  return states.get(agent);
}

/**
 * Check whether an agent is managed by `kagari-tool-gate` and has activated `toolName`.
 * When `kagari-tool-gate` is not mounted for `agent` (e.g. standalone unit tests),
 * returns `true` so standalone tools keep working unchanged.
 * @param {object | undefined} agent
 * @param {string} toolName
 * @returns {boolean}
 */
export function isToolActivated(agent, toolName) {
  const state = peekGateState(agent);
  if (state === undefined) return true;
  if (!state.deferredTools.has(toolName)) return true;
  return state.activatedTools.has(toolName);
}

/**
 * Mark one agent as managed by `kagari-tool-gate` for a deferred tool name.
 * @param {object} agent
 * @param {string} toolName
 * @returns {void}
 */
export function registerDeferredToolForAgent(agent, toolName) {
  const state = ensureGateState(agent);
  state.deferredTools.add(toolName);
}

/**
 * Extract the dynamic MCP group id for a tool name, if it belongs to an MCP server.
 * Matches DSH's `mcp__<server>__<tool>` convention plus MCP resource tools.
 * @param {string} toolName
 * @returns {{ id: string, summary: string } | undefined}
 */
export function mcpGroupOf(toolName) {
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const sep = rest.indexOf("__");
    const server = sep > 0 ? rest.slice(0, sep) : rest;
    if (server !== "") {
      return {
        id: `mcp:${server}`,
        summary: `MCP tools from server "${server}"`,
      };
    }
  }
  if (toolName === "list_mcp_resources" || toolName === "read_mcp_resource") {
    return {
      id: "mcp:resources",
      summary: "MCP resource listing and reading",
    };
  }
  return undefined;
}

/**
 * Build a tool -> group map from static groups plus dynamic MCP tools.
 * @param {readonly DeferredGroupDef[]} groups
 * @param {Iterable<string>} knownTools
 * @returns {Map<string, { id: string, summary: string, tools: string[] }>}
 */
export function buildGroupCatalog(groups, knownTools) {
  /** @type {Map<string, { id: string, summary: string, tools: string[] }>} */
  const catalog = new Map();
  /** @type {Map<string, string>} */
  const toolToGroup = new Map();
  const known = new Set(knownTools);

  for (const group of groups) {
    const present = group.tools.filter((name) => known.has(name));
    if (present.length === 0) continue;
    catalog.set(group.id, {
      id: group.id,
      summary: group.summary,
      tools: [...present],
    });
    for (const name of present) toolToGroup.set(name, group.id);
  }

  for (const name of [...known].sort()) {
    if (toolToGroup.has(name)) continue;
    const mcp = mcpGroupOf(name);
    if (mcp === undefined) continue;
    let entry = catalog.get(mcp.id);
    if (entry === undefined) {
      entry = { id: mcp.id, summary: mcp.summary, tools: [] };
      catalog.set(mcp.id, entry);
    }
    entry.tools.push(name);
    toolToGroup.set(name, mcp.id);
  }

  return catalog;
}

/**
 * Match a `tool_search` query against available groups.
 * Returns exact group matches first; otherwise matches by substring on group id,
 * tool names, or summary. Query `"*"` or `"list"` lists groups without selecting any.
 * @param {Map<string, { id: string, summary: string, tools: string[] }>} catalog
 * @param {string} rawQuery
 * @param {number} [maxTools=DEFAULT_MAX_ACTIVATE_PER_CALL]
 * @returns {{
 *   listOnly: boolean,
 *   matchedGroups: string[],
 *   matchedTools: string[],
 *   truncated: boolean,
 * }}
 */
export function matchToolQuery(catalog, rawQuery, maxTools = DEFAULT_MAX_ACTIVATE_PER_CALL) {
  const query = rawQuery.trim().toLowerCase();
  if (query === "" || query === "*" || query === "list" || query === "all") {
    return { listOnly: true, matchedGroups: [], matchedTools: [], truncated: false };
  }

  // Exact group id match always activates the entire group (even for large MCP servers).
  const exactGroup = catalog.get(query);
  if (exactGroup !== undefined) {
    return {
      listOnly: false,
      matchedGroups: [exactGroup.id],
      matchedTools: [...exactGroup.tools],
      truncated: false,
    };
  }

  // Exact tool name match activates its owning group so sibling tools stay coherent.
  for (const entry of catalog.values()) {
    if (entry.tools.some((name) => name.toLowerCase() === query)) {
      return {
        listOnly: false,
        matchedGroups: [entry.id],
        matchedTools: [...entry.tools],
        truncated: false,
      };
    }
  }

  // Tokenized keyword match across group id, tool names, and summary.
  const tokens = query.split(/[\s,]+/u).filter(Boolean);
  /** @type {string[]} */
  const matchedGroups = [];
  /** @type {string[]} */
  const matchedTools = [];
  let truncated = false;

  for (const entry of catalog.values()) {
    const haystack = `${entry.id} ${entry.summary} ${entry.tools.join(" ")}`.toLowerCase();
    const hit = tokens.every((token) => haystack.includes(token));
    if (!hit) continue;
    if (matchedTools.length > 0 && matchedTools.length + entry.tools.length > maxTools) {
      truncated = true;
      continue;
    }
    matchedGroups.push(entry.id);
    for (const tool of entry.tools) {
      if (matchedTools.length >= maxTools && matchedGroups.length > 1) {
        truncated = true;
        break;
      }
      matchedTools.push(tool);
    }
  }

  return { listOnly: false, matchedGroups, matchedTools, truncated };
}
