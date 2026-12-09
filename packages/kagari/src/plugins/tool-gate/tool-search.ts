/**
 * `tool_search` tool schema, execution, and card presenter for `kagari-tool-gate`.
 * @module plugins/tool-gate/tool-search
 */

import type {
  ContentBlockLike,
  ToolDefinitionLike,
  ToolExecLike,
  ToolResultLike,
} from "../../types/dsh.ts";
import { ensureGateState, matchToolQuery } from "../lib/tool-gate-state.ts";
import { staticGroupSummary, type ToolVisibilityController } from "./visibility.ts";

export interface ToolSearchGroupRow {
  readonly id: string;
  readonly summary: string;
  readonly tools: string[];
  readonly active: boolean;
}

export interface ToolSearchOutputValue {
  readonly activated: string[];
  readonly alreadyActive: string[];
  readonly truncated?: boolean;
  readonly groups: ToolSearchGroupRow[];
}

export interface ToolSearchDefinition extends ToolDefinitionLike<
  Record<string, unknown>,
  ToolSearchOutputValue
> {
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

/**
 * Construct the `tool_search` tool definition backed by `visibility`.
 */
export function createToolSearchDefinition(
  visibility: ToolVisibilityController,
): ToolSearchDefinition {
  const groupIndexHint = staticGroupSummary(visibility.groups);

  return {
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
      if (agent !== undefined) visibility.syncDeferredGlobalTools(agent);

      const catalog = visibility.liveCatalogFor(agent);
      const match = matchToolQuery(catalog, query, visibility.maxActivate);
      const state = agent !== undefined ? ensureGateState(agent) : undefined;

      const activated: string[] = [];
      const alreadyActive: string[] = [];

      if (!match.listOnly && agent !== undefined && state !== undefined) {
        for (const groupId of match.matchedGroups) state.activatedGroups.add(groupId);
        for (const toolName of match.matchedTools) {
          if (visibility.activateTool(agent, toolName)) activated.push(toolName);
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
}
