/**
 * Pure per-agent tool-gate state, group catalog, and query matcher.
 * @module plugins/lib/tool-gate-state
 */

export interface DeferredGroupDef {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

export interface CatalogGroupEntry {
  readonly id: string;
  readonly summary: string;
  readonly tools: string[];
}

export interface GateState {
  readonly activatedTools: Set<string>;
  readonly activatedGroups: Set<string>;
  readonly disposers: Map<string, () => void>;
  readonly deferredTools: Set<string>;
  initialized: boolean;
}

export interface ToolQueryMatch {
  readonly listOnly: boolean;
  readonly matchedGroups: string[];
  readonly matchedTools: string[];
  readonly truncated: boolean;
}

export const DEFAULT_DEFERRED_GROUPS: readonly DeferredGroupDef[] = Object.freeze([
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
    summary: "Git worktree management and session working directory switching",
    tools: Object.freeze([
      "create_worktree",
      "enter_worktree",
      "exit_worktree",
      "working_directory",
    ]),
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

export const MNEMON_HIDDEN_MAIN_TOOLS: readonly string[] = Object.freeze([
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

export const TEAM_AUTO_TOOLS: readonly string[] = Object.freeze([
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
]);

export const DEFAULT_LSP_EXTENSIONS: readonly string[] = Object.freeze([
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

export const DEFAULT_MAX_ACTIVATE_PER_CALL = 16;

const states = new WeakMap<object, GateState>();

export function ensureGateState(agent: object): GateState {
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

export function peekGateState(agent: object | undefined): GateState | undefined {
  if (agent === undefined || agent === null || typeof agent !== "object") return undefined;
  return states.get(agent);
}

export function isToolActivated(agent: object | undefined, toolName: string): boolean {
  const state = peekGateState(agent);
  if (state === undefined) return true;
  if (!state.deferredTools.has(toolName)) return true;
  return state.activatedTools.has(toolName);
}

export function registerDeferredToolForAgent(agent: object, toolName: string): void {
  const state = ensureGateState(agent);
  state.deferredTools.add(toolName);
}

export function mcpGroupOf(toolName: string): { readonly id: string; readonly summary: string } | undefined {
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
  if (
    toolName === "list_mcp_resources" ||
    toolName === "list_mcp_resource_templates" ||
    toolName === "read_mcp_resource"
  ) {
    return {
      id: "mcp:resources",
      summary: "MCP resource listing and reading",
    };
  }
  return undefined;
}

export function buildGroupCatalog(
  groups: readonly DeferredGroupDef[],
  knownTools: Iterable<string>,
): Map<string, CatalogGroupEntry> {
  const catalog = new Map<string, CatalogGroupEntry>();
  const toolToGroup = new Map<string, string>();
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

export function matchToolQuery(
  catalog: Map<string, CatalogGroupEntry>,
  rawQuery: string,
  maxTools = DEFAULT_MAX_ACTIVATE_PER_CALL,
): ToolQueryMatch {
  const query = rawQuery.trim().toLowerCase();
  if (query === "" || query === "*" || query === "list" || query === "all") {
    return { listOnly: true, matchedGroups: [], matchedTools: [], truncated: false };
  }

  const exactGroup = catalog.get(query);
  if (exactGroup !== undefined) {
    return {
      listOnly: false,
      matchedGroups: [exactGroup.id],
      matchedTools: [...exactGroup.tools],
      truncated: false,
    };
  }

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

  const tokens = query.split(/[\s,]+/u).filter(Boolean);
  const matchedGroups: string[] = [];
  const matchedTools: string[] = [];
  let truncated = false;

  for (const entry of catalog.values()) {
    const haystack = `${entry.id} ${entry.summary} ${entry.tools.join(" ")}`.toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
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
