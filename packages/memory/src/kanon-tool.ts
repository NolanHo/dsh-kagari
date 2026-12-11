/**
 * `kanon_search` — intuitive named read-only search tool for the Kanon docs tree.
 *
 * Paired with `mnemon_recall` as the 2-tool Step-1 memory surface:
 * - `mnemon_recall` searches L2 atomic cross-session memories (Mnemon Native)
 * - `kanon_search` searches L3 curated `knowledge/` docs + `memory/` synthesized docs + `worklog/` logs (Path-First)
 */

import type { KanonClient, KanonSearchMode, KanonSearchResponse } from "./kanon-client.ts";
import { resolveKanonDocsRoot } from "./kanon-source.ts";

export interface ToolRegistryLike {
  register(definition: Record<string, unknown>, options?: Record<string, unknown>): () => void;
}

export interface KanonToolOptions {
  readonly client: KanonClient;
  readonly cwd?: string;
  readonly docsRoot?: string;
}

function formatSearchOutput(res: KanonSearchResponse, docsRoot: string | undefined): string {
  const surfaces = res.searchedSurfaces.join(" -> ");
  if (res.matches.length === 0) {
    return [
      `0 matches in Kanon (${surfaces}) for "${res.query}".`,
      "Private knowledge only; use `mnemon_recall` for atomic cross-session memories or `web_search` for public docs.",
    ].join("\n");
  }
  const location = docsRoot !== undefined ? `in ${docsRoot} ` : "";
  const lines = [
    `Found ${res.matches.length} document${res.matches.length === 1 ? "" : "s"} ${location}(${surfaces}):`,
  ];
  for (const match of res.matches) {
    const tag =
      match.surface === "knowledge"
        ? "[knowledge]"
        : match.surface === "worklog"
          ? "[worklog]"
          : "[memory · auto-synthesized]";
    const heading = match.heading && match.heading !== match.title ? ` — ${match.heading}` : "";
    const score = Math.round(match.score * 10) / 10;
    lines.push(`- ${tag} ${match.path} | ${match.title}${heading} (score ${score})`);
    if (match.snippet) {
      lines.push(`  > ${match.snippet.slice(0, 180)}`);
    }
  }
  lines.push("Path-first result: use `read` on the matched path(s) above before citing details.");
  return lines.join("\n");
}

export function registerKanonSearchTool(
  tools: ToolRegistryLike,
  options: KanonToolOptions,
): () => void {
  const docsRoot = resolveKanonDocsRoot(options);
  const rootLabel = docsRoot ?? "configured Kanon docs root";

  return tools.register({
    name: "kanon_search",
    description:
      `Read-only path-first search over the private Kanon knowledge tree (${rootLabel}: curated \`knowledge/\` docs first, auto-synthesized \`memory/\` docs as fallback; explicit \`worklog/\` for append-only milestone logs; excludes non-document \`artifacts/\`). ` +
      "Use for private projects, ops/runbooks, infra facts, architecture decisions, and failure patterns — open matched paths with `read` before citing. " +
      "Use `mnemon_recall` for atomic cross-session facts/preferences; use `web_search` for public info.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Search query (Chinese or English keywords, project name, error symptom).",
        },
        surface: {
          type: "string",
          enum: ["auto", "knowledge", "memory", "worklog"],
          description:
            '"auto" (default): search curated `knowledge/` first and supplement from `memory/` if needed; "knowledge", "memory", or "worklog" restricts to one surface.',
        },
        path_prefix: {
          type: "string",
          description:
            'Optional relative path prefix filter, e.g. "knowledge/ops/" or "knowledge/projects/dsh-kagari/".',
        },
        tags: {
          type: "string",
          description: "Optional comma-separated tag filter.",
        },
        limit: {
          type: "integer",
          description: "Maximum matches to return (1-15, default 6).",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["query", "searchedSurfaces", "docsRoot", "matches", "text"],
        properties: {
          query: { type: "string" },
          searchedSurfaces: { type: "array", items: { type: "string" } },
          docsRoot: { type: "string" },
          matches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "surface", "title", "heading", "score", "snippet"],
              properties: {
                path: { type: "string" },
                surface: { type: "string", enum: ["knowledge", "memory", "worklog"] },
                title: { type: "string" },
                heading: { type: "string" },
                score: { type: "number" },
                snippet: { type: "string" },
              },
            },
          },
          text: { type: "string" },
        },
      },
      render: (_args: unknown, value: { text: string }) => [{ type: "text", text: value.text }],
    },
    presentCall(args: { query?: string; surface?: string }) {
      const q = typeof args?.query === "string" ? args.query : "";
      const surf = args?.surface && args.surface !== "auto" ? ` [${args.surface}]` : "";
      return { card: "generic", kind: "search", title: `Search Kanon${surf}: ${q}` };
    },
    presentResult(_args: unknown, result: { content?: Array<{ text?: string }> }) {
      const text = (result.content ?? []).map((b) => b.text ?? "").join("");
      return { card: "generic", title: "Kanon search", content: [{ type: "text", text }] };
    },
    isConcurrencySafe: () => true,
    async execute(
      args: {
        query?: string;
        surface?: KanonSearchMode;
        path_prefix?: string;
        tags?: string;
        limit?: number;
      },
      exec: { signal?: AbortSignal },
    ) {
      const query = typeof args?.query === "string" ? args.query.trim() : "";
      if (query === "") throw new Error('kanon_search: "query" must be a non-empty string');

      const surface: KanonSearchMode =
        args.surface === "knowledge" || args.surface === "memory" || args.surface === "worklog"
          ? args.surface
          : "auto";
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(15, args.limit))
          : 6;

      let res: KanonSearchResponse;
      try {
        res = await options.client.searchTwoStage(
          {
            query,
            surface,
            pathPrefix: args.path_prefix,
            tags: args.tags,
            limit,
          },
          exec?.signal,
        );
      } catch (error) {
        if (error instanceof Error && error.message.includes("timed out")) {
          const hint =
            surface === "auto"
              ? 'narrow with `surface: "knowledge"` or `path_prefix`, or fall back to `mnemon_recall` (e.g. `mode: "keyword"`)'
              : 'narrow with `path_prefix` or shorter terms, or fall back to `mnemon_recall` (e.g. `mode: "keyword"`)';
          throw new Error(`kanon_search: ${error.message.split(" — ")[0]} — ${hint}`);
        }
        throw error;
      }
      const text = formatSearchOutput(res, docsRoot);
      return {
        query: res.query,
        searchedSurfaces: [...res.searchedSurfaces],
        docsRoot: docsRoot ?? "",
        matches: res.matches.map((m) => ({
          path: m.path,
          surface: m.surface,
          title: m.title,
          heading: m.heading,
          score: Math.round(m.score * 10) / 10 || 0,
          snippet: m.snippet,
        })),
        text,
      };
    },
  });
}
