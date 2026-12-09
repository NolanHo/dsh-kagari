/**
 * `kagari-kanon-source` — `dsh-mnemon` `narrative` Source backed by Kanon.
 *
 * Replaces `dsh-mnemon-source-documents` in the `default-three-tier` strategy so
 * the deployment's configured Kanon docs tree (`knowledge/` + `memory/` + `worklog/`)
 * stays the sole cross-workspace document source of truth while integrating natively
 * with Mnemon's view projection, retrieval budgets, and Turn Memory Bar UI.
 */

import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, normalize, posix, resolve, sep } from "node:path";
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
  KanonClient,
  type KanonMatch,
  type KanonResultSurface,
  type KanonSearchMode,
} from "./kanon-client.ts";

const HEALTH_CACHE_TTL_MS = 15_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
export const DEFAULT_OFFLINE_BACKOFF_INITIAL_MS = 15_000;
export const DEFAULT_OFFLINE_BACKOFF_MAX_MS = 300_000;
const ALLOWED_WRITE_ROOTS = new Set(["knowledge", "memory", "worklog"]);
const FORBIDDEN_WRITE_PREFIXES = ["memory/inbox/", "artifacts/", "vault/", "_archive/", "_shelf/"];
const WORKLOG_FILE_PATTERN = /(^|\/)worklog\.md$/;
const SAFE_DOC_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _./-]*$/;
const WORKLOG_APPEND_ONLY_ERROR =
  "worklog.md is append-only: keep every existing entry as an unchanged prefix and append new entries.";

export interface KanonSourceConfig {
  readonly endpoint?: string;
  /** Local root directory of the Kanon docs tree (preferred key; enables local writes and path hints). */
  readonly cwd?: string;
  /** Alias for `cwd` retained for backward compatibility. */
  readonly docsRoot?: string;
  readonly timeoutMs?: number;
  /** Bounded timeout in ms for turn health probes (default 1500). */
  readonly healthTimeoutMs?: number;
  /** Initial backoff in ms after an offline health probe before retrying (default 15000). */
  readonly offlineBackoffInitialMs?: number;
  /** Maximum exponential backoff in ms while Kanon stays offline (default 300000). */
  readonly offlineBackoffMaxMs?: number;
  readonly writeEnabled?: boolean;
  readonly client?: KanonClient;
}

export function resolveKanonDocsRoot(config: {
  readonly cwd?: string;
  readonly docsRoot?: string;
}): string | undefined {
  const raw = config.cwd?.trim() || config.docsRoot?.trim();
  return raw ? resolve(raw) : undefined;
}

export const KANON_MEMORY_PLUGIN_DESCRIPTOR: MemoryPluginDescriptor = defineMemoryPlugin({
  apiVersion: MEMORY_PLUGIN_API_VERSION,
  packageName: "dsh-kagari-memory",
  label: {
    en: "Kanon Knowledge Tree",
    "zh-CN": "Kanon 知识文档树",
  },
  description: {
    en: "Path-first narrative document source over a configured Kanon docs tree (knowledge/ curated docs + memory/ auto-synthesized docs + worklog/ milestone logs), replacing dsh-mnemon-source-documents.",
    "zh-CN":
      "基于 Kanon 知识文档树（knowledge 精修知识 + memory 自动沉淀记忆文档 + worklog 里程碑日志）的 Path-First 文档源，取代内置项目档案。",
  },
  roles: ["source"],
  provides: [{ id: "narrative" }],
});

/**
 * Validate a relative Markdown path under `knowledge/`, `memory/`, or `worklog/`
 * (excluding `memory/inbox/` and non-document `artifacts/`).
 */
export function validateKanonWritePath(rawPath: string): {
  relPath: string;
  surface: KanonResultSurface;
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
      `kanon write path "${normalized}" must start with "knowledge/", "memory/", or "worklog/" (artifacts/ is non-document storage)`,
    );
  }
  if (!normalized.endsWith(".md")) {
    throw new Error(`kanon write path "${normalized}" must end with .md`);
  }
  return { relPath: normalized, surface: rootSegment as KanonResultSurface };
}

function isWithinRealRoot(candidate: string, realRoot: string): boolean {
  return candidate === realRoot || candidate.startsWith(`${realRoot}${sep}`);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function resolveDeepestExistingAncestor(targetDir: string): Promise<string> {
  let cursor = targetDir;
  for (;;) {
    try {
      return await realpath(cursor);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      cursor = parent;
    }
  }
}

async function assertWritePathInsideRealRoot(
  docsRoot: string,
  absPath: string,
  rawPath: string,
): Promise<string> {
  const realRoot = await realpath(docsRoot);
  const realAncestor = await resolveDeepestExistingAncestor(dirname(absPath));
  if (!isWithinRealRoot(realAncestor, realRoot)) {
    throw new Error(`kanon write path escaped docsRoot via symlink: "${rawPath}"`);
  }
  try {
    const stat = await lstat(absPath);
    if (stat.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(absPath);
      } catch {
        throw new Error(`kanon write path is a dangling symlink: "${rawPath}"`);
      }
      if (!isWithinRealRoot(realTarget, realRoot)) {
        throw new Error(`kanon write path symlink escaped docsRoot: "${rawPath}"`);
      }
    }
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  return realRoot;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

function sanitizeDocType(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    out += code <= 0x1f || code === 0x7f ? " " : value[index]!;
  }
  return out.replace(/\s+/g, " ").trim();
}

function ensureFrontmatter(
  content: string,
  meta: { title?: string; docType?: string; surface: KanonResultSurface },
): string {
  const trimmed = content.trimStart();
  if (trimmed.startsWith("---\n") || trimmed.startsWith("---\r\n")) {
    return `${trimmed.trimEnd()}\n`;
  }
  const today = new Date().toISOString().slice(0, 10);
  const sanitizedDocType = meta.docType === undefined ? undefined : sanitizeDocType(meta.docType);
  const rawType =
    sanitizedDocType ||
    (meta.surface === "memory" ? "Memory" : meta.surface === "worklog" ? "Worklog" : "Note");
  const typeYaml = SAFE_DOC_TYPE_PATTERN.test(rawType) ? rawType : JSON.stringify(rawType);
  const title = meta.title?.trim() || "Untitled";
  return [
    "---",
    `type: ${typeYaml}`,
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
  const badge =
    match.surface === "knowledge"
      ? "[knowledge]"
      : match.surface === "worklog"
        ? "[worklog]"
        : "[memory]";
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
  const docsRoot = resolveKanonDocsRoot(config);
  const writeEnabled = docsRoot !== undefined && config.writeEnabled !== false;
  const healthTimeoutMs =
    typeof config.healthTimeoutMs === "number" &&
    Number.isFinite(config.healthTimeoutMs) &&
    config.healthTimeoutMs > 0
      ? Math.floor(config.healthTimeoutMs)
      : DEFAULT_HEALTH_TIMEOUT_MS;
  const offlineBackoffInitialMs =
    typeof config.offlineBackoffInitialMs === "number" &&
    Number.isFinite(config.offlineBackoffInitialMs) &&
    config.offlineBackoffInitialMs > 0
      ? Math.floor(config.offlineBackoffInitialMs)
      : DEFAULT_OFFLINE_BACKOFF_INITIAL_MS;
  const offlineBackoffMaxMs = Math.max(
    offlineBackoffInitialMs,
    typeof config.offlineBackoffMaxMs === "number" &&
      Number.isFinite(config.offlineBackoffMaxMs) &&
      config.offlineBackoffMaxMs > 0
      ? Math.floor(config.offlineBackoffMaxMs)
      : DEFAULT_OFFLINE_BACKOFF_MAX_MS,
  );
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
            "Path-first search over the Kanon docs tree (knowledge/ curated knowledge first, memory/ auto-synthesized knowledge docs as fallback; explicit worklog/ optional; excludes artifacts/).",
          capability: "search",
          inputSchema: {
            type: "object",
            required: ["query"],
            additionalProperties: false,
            properties: {
              query: { type: "string" },
              surface: { type: "string", enum: ["auto", "knowledge", "memory", "worklog"] },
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
                "Write a Markdown document under knowledge/, memory/, or worklog/ with frontmatter validation (never writes to artifacts/ or memory/inbox/; existing worklog.md files are append-only).",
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
        description:
          docsRoot !== undefined
            ? `Path-first knowledge docs at ${docsRoot} via ${client.endpoint}`
            : `Path-first knowledge docs via ${client.endpoint} (read-only: configure cwd to enable local writes)`,
      },
    },
    create(runtimeCtx): MemorySourceRuntime {
      type HealthSnapshot = {
        checkedAt: number;
        nextCheckAt: number;
        revision: string;
        docCount: number;
        ok: boolean;
        consecutiveFailures: number;
      };
      let cachedHealth: HealthSnapshot | undefined;
      let inFlightHealth: Promise<HealthSnapshot> | undefined;
      let healthEpoch = 0;

      function invalidateHealthCache(): void {
        healthEpoch += 1;
        cachedHealth = undefined;
        inFlightHealth = undefined;
      }

      async function probeHealth(signal?: AbortSignal): Promise<HealthSnapshot> {
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
        }
        const now = Date.now();
        if (cachedHealth !== undefined && now < cachedHealth.nextCheckAt) {
          return cachedHealth;
        }
        if (inFlightHealth === undefined) {
          const epoch = healthEpoch;
          // Run the shared health probe strictly under its own timeout signal so
          // a single caller aborting cannot poison `cachedHealth` for other callers.
          const timeoutSignal = AbortSignal.timeout(healthTimeoutMs);
          inFlightHealth = (async (): Promise<HealthSnapshot> => {
            try {
              const health = await client.health(timeoutSignal);
              const checkedAt = Date.now();
              const snapshot: HealthSnapshot = {
                checkedAt,
                nextCheckAt: checkedAt + HEALTH_CACHE_TTL_MS,
                revision: `seq:${health.indexedSeq}`,
                docCount: health.documentCount,
                ok: true,
                consecutiveFailures: 0,
              };
              if (epoch === healthEpoch) cachedHealth = snapshot;
              return snapshot;
            } catch {
              const checkedAt = Date.now();
              const prevFailures =
                epoch === healthEpoch && cachedHealth !== undefined && !cachedHealth.ok
                  ? cachedHealth.consecutiveFailures
                  : 0;
              const consecutiveFailures = prevFailures + 1;
              const shift = Math.min(consecutiveFailures - 1, 30);
              const backoffMs = Math.min(offlineBackoffMaxMs, offlineBackoffInitialMs * 2 ** shift);
              const snapshot: HealthSnapshot = {
                checkedAt,
                nextCheckAt: checkedAt + backoffMs,
                revision: cachedHealth?.revision ?? "offline",
                docCount: cachedHealth?.docCount ?? 0,
                ok: false,
                consecutiveFailures,
              };
              if (epoch === healthEpoch) cachedHealth = snapshot;
              return snapshot;
            } finally {
              if (epoch === healthEpoch) inFlightHealth = undefined;
            }
          })();
        }
        return raceWithAbort(inFlightHealth, signal);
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
              ...(docsRoot !== undefined ? { docsRoot } : {}),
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
              ...(docsRoot !== undefined ? { docsRoot } : {}),
              surfaces: ["knowledge", "memory", "worklog"],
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
              "Surfaces: knowledge/ (curated authoritative knowledge, default), memory/ (auto-synthesized session knowledge docs), worklog/ (append-only milestone logs). artifacts/ is non-document storage and never indexed.",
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
            rawSurface === "knowledge" || rawSurface === "canon"
              ? "knowledge"
              : rawSurface === "memory" || rawSurface === "worklog"
                ? rawSurface
                : "auto";
          const pathPrefix = memoryInputText(rec.pathPrefix, "pathPrefix", 240, false);
          const tags = memoryInputText(rec.tags, "tags", 240, false);
          const limit = memoryInputInteger(rec.limit, 6, 1, 10);

          const res = await client.searchTwoStage(
            { query, surface, pathPrefix, tags, limit },
            signal,
          );
          if (cachedHealth !== undefined && !cachedHealth.ok) {
            invalidateHealthCache();
          }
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
              ...(docsRoot !== undefined ? { docsRoot } : {}),
            },
            output: {
              query: res.query,
              searchedSurfaces: [...res.searchedSurfaces],
              ...(docsRoot !== undefined ? { docsRoot } : {}),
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
          if (!writeEnabled || docsRoot === undefined) {
            return createMemoryMutationReceipt(
              view.id,
              offer.id,
              runtimeCtx.sourceInstanceKey,
              undefined,
              {
                error:
                  docsRoot === undefined
                    ? "kanon source has no configured cwd/docsRoot (read-only)"
                    : "kanon source is configured read-only",
              },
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
          const realRoot = await assertWritePathInsideRealRoot(docsRoot, absPath, rawPath);

          let existingWorklog: string | undefined;
          if (WORKLOG_FILE_PATTERN.test(relPath)) {
            try {
              existingWorklog = await readFile(absPath, "utf8");
            } catch (error) {
              const code =
                error && typeof error === "object" && "code" in error
                  ? String((error as { code?: unknown }).code)
                  : "";
              if (code !== "ENOENT") throw error;
            }
          }

          let finalText: string;
          if (existingWorklog !== undefined) {
            if (!rawContent.startsWith(existingWorklog)) {
              return createMemoryMutationReceipt(
                view.id,
                offer.id,
                runtimeCtx.sourceInstanceKey,
                undefined,
                {
                  path: relPath,
                  error: WORKLOG_APPEND_ONLY_ERROR,
                },
                "failed",
              );
            }
            finalText = rawContent.endsWith("\n") ? rawContent : `${rawContent}\n`;
          } else {
            finalText = ensureFrontmatter(rawContent, { title, docType, surface });
          }

          await mkdir(dirname(absPath), { recursive: true });
          const realParent = await realpath(dirname(absPath));
          if (!isWithinRealRoot(realParent, realRoot)) {
            throw new Error(`kanon write path escaped docsRoot via symlink: "${rawPath}"`);
          }
          const tmpPath = `${absPath}.tmp-${process.pid}-${randomUUID()}`;
          try {
            await writeFile(tmpPath, finalText, "utf8");
            await rename(tmpPath, absPath);
          } catch (error) {
            await unlink(tmpPath).catch(() => undefined);
            throw error;
          }

          invalidateHealthCache();
          return createMemoryMutationReceipt(
            view.id,
            offer.id,
            runtimeCtx.sourceInstanceKey,
            undefined,
            {
              path: relPath,
              surface,
              bytes: Buffer.byteLength(finalText, "utf8"),
              ...(surface === "knowledge"
                ? {
                    reminder:
                      "New knowledge/ files must stay covered by knowledge.yaml and pass check_canon.py.",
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
