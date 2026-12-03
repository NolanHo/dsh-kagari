/**
 * `kagari-kanon-source` — `dsh-mnemon` `narrative` Source backed by Kanon + `/root/docs`.
 *
 * Replaces `dsh-mnemon-source-documents` in the `default-three-tier` strategy so
 * the human-curated `/root/docs` tree (`canon/` + `memory/`) stays the sole
 * cross-workspace document source of truth while integrating natively with
 * Mnemon's view projection, retrieval budgets, and Turn Memory Bar UI.
 */

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, normalize, posix, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  COMPOSABLE_MEMORY_API_VERSION,
  MEMORY_PLUGIN_API_VERSION,
  type MemoryEvidence,
  type MemoryEvidenceItem,
  type MemoryJsonValue,
  type MemoryMutationReceipt,
  type MemoryPluginDescriptor,
  type MemoryProjectionRequest,
  type MemorySourceDefinition,
  type MemorySourceFacts,
  type MemorySourceRuntime,
  type MemoryViewContribution,
  type MemoryViewRequest,
} from "dsh-mnemon/contracts";
import {
  createMemoryMutationReceipt,
  defineMemoryPlugin,
  defineMemorySource,
  memoryInputInteger,
  memoryInputRecord,
  memoryInputText,
  truncateMemoryText,
} from "dsh-mnemon/extension-sdk";
import {
  DEFAULT_KANON_DOCS_ROOT,
  KanonClient,
  type KanonMatch,
  type KanonSearchMode,
} from "./kanon-client.ts";

const HEALTH_CACHE_TTL_MS = 15_000;
const ALLOWED_WRITE_ROOTS = new Set(["canon", "memory"]);
const FORBIDDEN_WRITE_PREFIXES = ["memory/inbox/", "artifacts/", "vault/", "_archive/", "_shelf/"];

export interface KanonSourceConfig {
  readonly endpoint?: string;
  readonly docsRoot?: string;
  readonly timeoutMs?: number;
  readonly writeEnabled?: boolean;
  readonly client?: KanonClient;
}

export const KANON_MEMORY_PLUGIN_DESCRIPTOR: MemoryPluginDescriptor = defineMemoryPlugin({
  apiVersion: MEMORY_PLUGIN_API_VERSION,
  packageName: "dsh-kagari-memory",
  label: {
    en: "Kanon Knowledge Tree",
    "zh-CN": "Kanon 知识文档树",
  },
  description: {
    en: "Path-first narrative document source over /root/docs (canon curated docs + memory auto-synthesized docs), replacing dsh-mnemon-source-documents.",
    "zh-CN":
      "基于 Kanon 与 /root/docs（canon 精修典籍 + memory 自动沉淀记忆文档）的 Path-First 文档源，取代内置项目档案。",
  },
  roles: ["source"],
  provides: [{ id: "narrative" }],
});

/**
 * Validate a relative Markdown path under `canon/` or `memory/` (excluding `memory/inbox/` and `artifacts/`).
 */
export function validateKanonWritePath(rawPath: string): {
  relPath: string;
  surface: "canon" | "memory";
} {
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (trimmed === "" || isAbsolute(trimmed) || trimmed.startsWith("/")) {
    throw new Error(`kanon write path must be relative to docs root, got "${rawPath}"`);
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error(`kanon write path escapes docs root: "${rawPath}"`);
  }
  for (const forbidden of FORBIDDEN_WRITE_PREFIXES) {
    if (normalized.startsWith(forbidden)) {
      throw new Error(
        `kanon write refused for "${normalized}": ${forbidden} is reserved (non-document or raw inbox)`,
      );
    }
  }
  const rootSegment = normalized.split("/")[0] ?? "";
  if (!ALLOWED_WRITE_ROOTS.has(rootSegment)) {
    throw new Error(
      `kanon write path "${normalized}" must start with "canon/" or "memory/" (artifacts/ is non-document storage)`,
    );
  }
  if (!normalized.endsWith(".md")) {
    throw new Error(`kanon write path "${normalized}" must end with .md`);
  }
  return { relPath: normalized, surface: rootSegment as "canon" | "memory" };
}

function ensureFrontmatter(
  content: string,
  meta: { title?: string; docType?: string; surface: "canon" | "memory" },
): string {
  const trimmed = content.trimStart();
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return `${trimmed.trimEnd()}\n`;
  }
  const today = new Date().toISOString().slice(0, 10);
  const type = meta.docType?.trim() || (meta.surface === "memory" ? "Memory" : "Note");
  const title = meta.title?.trim() || "Untitled";
  return [
    "---",
    `type: ${type}`,
    `title: ${JSON.stringify(title)}`,
    "status: active",
    `timestamp: ${today}`,
    "---",
    "",
    trimmed.trimEnd(),
    "",
  ].join("\n");
}

function formatMatchLine(match: KanonMatch): string {
  const badge = match.surface === "canon" ? "[canon]" : "[memory]";
  const heading = match.heading && match.heading !== match.title ? ` § ${match.heading}` : "";
  const snippet = match.snippet ? ` — ${truncateMemoryText(match.snippet, 160)}` : "";
  return `${badge} ${match.path} — ${match.title}${heading}${snippet}`;
}

function matchToEvidenceItem(match: KanonMatch, revision: string): MemoryEvidenceItem {
  return {
    id: match.path,
    text: formatMatchLine(match),
    score: match.score,
    revision,
    provenance: {
      path: match.path,
      surface: match.surface,
      title: match.title,
      heading: match.heading,
      docType: match.docType,
      status: match.status,
      tags: [...match.tags],
      matched: [...match.matched],
    },
  };
}

export function createKanonMemorySource(config: KanonSourceConfig = {}): MemorySourceDefinition {
  const docsRoot = resolve(config.docsRoot?.trim() || DEFAULT_KANON_DOCS_ROOT);
  const writeEnabled = config.writeEnabled !== false;
  const client =
    config.client ??
    new KanonClient({
      endpoint: config.endpoint,
      timeoutMs: config.timeoutMs,
    });

  return defineMemorySource({
    manifest: {
      apiVersion: COMPOSABLE_MEMORY_API_VERSION,
      kind: "source",
      typeId: "kanon",
      packageName: "dsh-kagari-memory",
      role: "narrative",
      capabilities: writeEnabled
        ? ["status", "project", "search", "read", "write"]
        : ["status", "project", "search", "read"],
      consistency: "namespace-pinned-live-read",
      routes: [
        {
          id: "search",
          description:
            "Path-first search over the Kanon docs tree (canon/ curated knowledge first, memory/ auto-synthesized knowledge docs as fallback; excludes artifacts/).",
          capability: "search",
          inputSchema: {
            type: "object",
            required: ["query"],
            additionalProperties: false,
            properties: {
              query: { type: "string" },
              surface: { type: "string", enum: ["auto", "canon", "memory"] },
              pathPrefix: { type: "string" },
              tags: { type: "string" },
              limit: { type: "integer" },
            },
          },
          maxCalls: 6,
          maxResults: 10,
          maxCharacters: 6_000,
        },
      ],
      actions: writeEnabled
        ? [
            {
              id: "write",
              description:
                "Write a Markdown document under canon/ or memory/ with frontmatter validation (never writes to artifacts/ or memory/inbox/).",
              capability: "write",
              inputSchema: {
                type: "object",
                required: ["path", "content"],
                additionalProperties: false,
                properties: {
                  path: { type: "string" },
                  title: { type: "string" },
                  docType: { type: "string" },
                  content: { type: "string" },
                },
              },
            },
          ]
        : [],
      management: {
        label: "Kanon Knowledge Tree",
        description: `Path-first knowledge docs at ${docsRoot} via ${client.endpoint}`,
      },
    },
    create(runtimeCtx): MemorySourceRuntime {
      let cachedHealth:
        | { checkedAt: number; revision: string; docCount: number; ok: boolean }
        | undefined;

      async function probeHealth(signal?: AbortSignal) {
        const now = Date.now();
        if (cachedHealth !== undefined && now - cachedHealth.checkedAt < HEALTH_CACHE_TTL_MS) {
          return cachedHealth;
        }
        try {
          const health = await client.health(signal);
          cachedHealth = {
            checkedAt: now,
            revision: `seq:${health.indexedSeq}`,
            docCount: health.documentCount,
            ok: true,
          };
        } catch {
          cachedHealth = {
            checkedAt: now,
            revision: cachedHealth?.revision ?? "offline",
            docCount: cachedHealth?.docCount ?? 0,
            ok: false,
          };
        }
        return cachedHealth;
      }

      return {
        async facts(_request: MemoryViewRequest, signal?: AbortSignal): Promise<MemorySourceFacts> {
          const status = await probeHealth(signal);
          return {
            sourceInstanceKey: runtimeCtx.sourceInstanceKey,
            sourceTypeId: "kanon",
            role: "narrative",
            availability: status.ok ? "ready" : "degraded",
            revision: status.revision,
            capabilities: writeEnabled
              ? ["status", "project", "search", "read", "write"]
              : ["status", "project", "search", "read"],
            routeIds: ["search"],
            actionIds: writeEnabled ? ["write"] : [],
            hints: {
              endpoint: client.endpoint,
              docsRoot,
              documentCount: status.docCount,
            },
          };
        },

        async project(
          request: MemoryProjectionRequest,
          signal?: AbortSignal,
        ): Promise<MemoryViewContribution> {
          const status = await probeHealth(signal);
          const readGrant = {
            id: `kanon-grant:${randomUUID()}`,
            sourceInstanceKey: runtimeCtx.sourceInstanceKey,
            schema: "kanon-docs/v1",
            value: {
              endpoint: client.endpoint,
              docsRoot,
              surfaces: ["canon", "memory"],
            },
            revision: status.revision,
            consistency: "namespace-pinned-live-read" as const,
          };

          if (!request.includeProjection || request.maxCharacters <= 0) {
            return { fragments: [], readGrant };
          }

          const cover = truncateMemoryText(
            [
              `KANON KNOWLEDGE TREE (${status.ok ? `${status.docCount} docs indexed` : "server offline"})`,
              "Surfaces: canon/ (curated authoritative knowledge, default) and memory/ (auto-synthesized session knowledge docs). artifacts/ is non-document storage and never indexed.",
              "Use `kanon_search` to discover exact document paths, then `read` matched files before citing facts.",
            ].join("\n"),
            request.maxCharacters,
          );

          return {
            fragments: [
              {
                id: `${runtimeCtx.sourceInstanceKey}:cover`,
                sourceInstanceKey: runtimeCtx.sourceInstanceKey,
                mode: "routed",
                text: cover,
                revision: status.revision,
              },
            ],
            readGrant,
            presentation: {
              visibleItems: status.docCount,
              totalItems: status.docCount,
            },
          };
        },

        async query({ view, route, input, signal }): Promise<MemoryEvidence> {
          const rec = memoryInputRecord(input, "kanon search input");
          const query = memoryInputText(rec.query, "query", 500);
          if (!query) throw new Error("kanon search requires a non-empty query");

          const rawSurface = memoryInputText(rec.surface, "surface", 20, false);
          const surface: KanonSearchMode =
            rawSurface === "canon" || rawSurface === "memory" ? rawSurface : "auto";
          const pathPrefix = memoryInputText(rec.pathPrefix, "pathPrefix", 240, false);
          const tags = memoryInputText(rec.tags, "tags", 240, false);
          const limit = memoryInputInteger(rec.limit, 6, 1, 10);

          const res = await client.searchTwoStage(
            { query, surface, pathPrefix, tags, limit },
            signal,
          );
          const rev = res.indexedSeq !== undefined ? `seq:${res.indexedSeq}` : "live";
          const items = res.matches.map((match) => matchToEvidenceItem(match, rev));

          return {
            id: `kanon-ev:${randomUUID()}`,
            viewId: view.id,
            routeId: route.id,
            sourceInstanceKey: runtimeCtx.sourceInstanceKey,
            observedAt: new Date().toISOString(),
            items,
            truncated: false,
            metadata: {
              searchedSurfaces: [...res.searchedSurfaces],
              docsRoot,
            },
            output: {
              query: res.query,
              searchedSurfaces: [...res.searchedSurfaces],
              docsRoot,
              matches: res.matches.map((m) => ({
                path: m.path,
                surface: m.surface,
                title: m.title,
                heading: m.heading,
                score: Math.round(m.score * 10) / 10,
                snippet: m.snippet,
              })),
            } as MemoryJsonValue,
          };
        },

        async mutate({ view, offer, input }): Promise<MemoryMutationReceipt> {
          if (!writeEnabled) {
            return createMemoryMutationReceipt(
              view.id,
              offer.id,
              runtimeCtx.sourceInstanceKey,
              undefined,
              { error: "kanon source is configured read-only" },
              "failed",
            );
          }
          const rec = memoryInputRecord(input, "kanon write input");
          const rawPath = memoryInputText(rec.path, "path", 300);
          const rawContent = memoryInputText(rec.content, "content", 500_000);
          if (!rawPath || !rawContent) {
            throw new Error("kanon write requires non-empty path and content");
          }
          const title = memoryInputText(rec.title, "title", 200, false);
          const docType = memoryInputText(rec.docType, "docType", 60, false);

          const { relPath, surface } = validateKanonWritePath(rawPath);
          const absPath = resolve(docsRoot, relPath);
          const normalizedRoot = normalize(`${docsRoot}/`);
          if (!normalize(absPath).startsWith(normalizedRoot)) {
            throw new Error(`kanon write path escaped docsRoot: "${rawPath}"`);
          }

          const finalText = ensureFrontmatter(rawContent, { title, docType, surface });
          await mkdir(dirname(absPath), { recursive: true });
          const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
          await writeFile(tmpPath, finalText, "utf8");
          await rename(tmpPath, absPath);

          cachedHealth = undefined;
          return createMemoryMutationReceipt(
            view.id,
            offer.id,
            runtimeCtx.sourceInstanceKey,
            undefined,
            {
              path: relPath,
              surface,
              bytes: Buffer.byteLength(finalText, "utf8"),
              ...(surface === "canon"
                ? {
                    reminder:
                      "New canon/ files must be listed in canon.yaml and verified with check_canon.py.",
                  }
                : {}),
            },
            "committed",
          );
        },
      };
    },
  });
}
