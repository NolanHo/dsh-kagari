/**
 * HTTP client for Kanon's path-first document search API (`kanon-server`).
 *
 * Keeps all network details isolated, typed, and timeout-bounded so both the
 * `dsh-mnemon` narrative Source and the `kanon_search` tool share one transport.
 */

export const DEFAULT_KANON_ENDPOINT = "http://127.0.0.1:39090";
export const DEFAULT_KANON_TIMEOUT_MS = 15_000;

export type KanonSearchMode = "auto" | "knowledge" | "memory" | "worklog";
export type KanonResultSurface = "knowledge" | "memory" | "worklog";

export interface KanonMatch {
  readonly path: string;
  readonly title: string;
  readonly heading: string;
  readonly kind: string;
  readonly docType: string;
  readonly tags: readonly string[];
  readonly status: string;
  readonly score: number;
  readonly matched: readonly string[];
  readonly snippet: string;
  readonly surface: KanonResultSurface;
}

export interface KanonIndexHealth {
  readonly root: string;
  readonly currentSeq: number;
  readonly indexedSeq: number;
  readonly lag: number;
  readonly documentCount: number;
  readonly stale: boolean;
}

export interface KanonSearchRequest {
  readonly query: string;
  readonly surface?: KanonSearchMode;
  readonly pathPrefix?: string;
  readonly tags?: string;
  readonly status?: string;
  readonly limit?: number;
}

export interface KanonSearchResponse {
  readonly query: string;
  readonly mode: KanonSearchMode;
  readonly searchedSurfaces: readonly KanonResultSurface[];
  readonly matches: readonly KanonMatch[];
  readonly indexedSeq?: number;
}

export interface KanonClientOptions {
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface RawKanonMatch {
  path?: unknown;
  title?: unknown;
  heading?: unknown;
  kind?: unknown;
  doc_type?: unknown;
  tags?: unknown;
  status?: unknown;
  score?: unknown;
  matched?: unknown;
  snippet?: unknown;
}

interface RawKanonQueryResponse {
  matches?: RawKanonMatch[] | null;
  index?: {
    root?: unknown;
    current_seq?: unknown;
    indexed_seq?: unknown;
    lag?: unknown;
    document_count?: unknown;
    stale?: unknown;
  };
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function inferSurface(path: string, requested: KanonResultSurface): KanonResultSurface {
  if (path.startsWith("memory/")) return "memory";
  if (path.startsWith("worklog/")) return "worklog";
  if (path.startsWith("knowledge/") || path.startsWith("canon/")) return "knowledge";
  return requested;
}

function normalizeMatch(raw: RawKanonMatch, requested: KanonResultSurface): KanonMatch | undefined {
  const path = asString(raw.path).trim();
  if (path === "") return undefined;
  return {
    path,
    title: asString(raw.title, path),
    heading: asString(raw.heading),
    kind: asString(raw.kind, "markdown"),
    docType: asString(raw.doc_type, "doc"),
    tags: asStringArray(raw.tags),
    status: asString(raw.status, "active"),
    score: asNumber(raw.score, 0),
    matched: asStringArray(raw.matched),
    snippet: asString(raw.snippet).replace(/\s+/gu, " ").trim(),
    surface: inferSurface(path, requested),
  };
}

export class KanonClient {
  readonly endpoint: string;
  readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: KanonClientOptions = {}) {
    const rawEndpoint = options.endpoint?.trim() || DEFAULT_KANON_ENDPOINT;
    this.endpoint = rawEndpoint.replace(/\/+$/u, "");
    this.timeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs >= 1
        ? Math.floor(options.timeoutMs)
        : DEFAULT_KANON_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timeoutError = new Error(
      `kanon request timed out after ${this.timeoutMs}ms — narrow the query with surface: "knowledge" or path_prefix, or fall back to mnemon_recall (mode: "keyword")`,
    );
    const timer = setTimeout(() => controller.abort(timeoutError), this.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error("kanon request aborted");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const response = await this.fetchImpl(`${this.endpoint}${path}`, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `kanon HTTP ${response.status} on ${path}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
        );
      }
      return (await response.json()) as T;
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason === timeoutError) {
        throw timeoutError;
      }
      if (error instanceof Error && error.message.startsWith("kanon ")) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`kanon server unreachable at ${this.endpoint}: ${reason}`);
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  async health(signal?: AbortSignal): Promise<KanonIndexHealth> {
    const raw = await this.requestJson<Record<string, unknown>>(
      "/v1/index/health",
      { method: "GET" },
      signal,
    );
    return {
      root: asString(raw.root),
      currentSeq: asNumber(raw.current_seq),
      indexedSeq: asNumber(raw.indexed_seq),
      lag: asNumber(raw.lag),
      documentCount: asNumber(raw.document_count),
      stale: raw.stale === true,
    };
  }

  async querySurface(
    surface: KanonResultSurface,
    req: Omit<KanonSearchRequest, "surface">,
    signal?: AbortSignal,
  ): Promise<{ matches: KanonMatch[]; indexedSeq?: number }> {
    const limit = Math.max(1, Math.min(20, Math.floor(req.limit ?? 6)));
    const body: Record<string, unknown> = {
      query: req.query,
      limit,
      surface,
    };
    if (req.pathPrefix?.trim()) body.pathPrefix = req.pathPrefix.trim();
    if (req.tags?.trim()) body.tags = req.tags.trim();
    if (req.status?.trim()) body.status = req.status.trim();

    const raw = await this.requestJson<RawKanonQueryResponse>(
      "/v1/query",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      signal,
    );
    const list = Array.isArray(raw.matches) ? raw.matches : [];
    const matches = list
      .map((item) => normalizeMatch(item, surface))
      .filter((item): item is KanonMatch => item !== undefined);
    const indexedSeq =
      typeof raw.index?.indexed_seq === "number" ? raw.index.indexed_seq : undefined;
    return { matches, indexedSeq };
  }

  /**
   * Two-stage trust-aware search:
   * - `knowledge`: curated authoritative surface only (`knowledge/`).
   * - `memory`: auto-synthesized session memory documents only (`memory/`).
   * - `worklog`: append-only task milestone logs (`worklog/`).
   * - `auto` (default): query `knowledge` and `memory` in parallel, then rank curated
   *   `knowledge` matches first and fill remaining slots up to `limit` with deduplicated
   *   `memory` matches.
   */
  async searchTwoStage(
    req: KanonSearchRequest,
    signal?: AbortSignal,
  ): Promise<KanonSearchResponse> {
    const query = req.query.trim();
    if (query === "") {
      throw new Error("kanon_search: query must be a non-empty string");
    }
    const requestedMode: KanonSearchMode = req.surface ?? "auto";
    const normalizedPrefix =
      req.pathPrefix?.trim().replaceAll("\\", "/").replace(/^\/+/u, "") ?? "";
    const mode: KanonSearchMode =
      requestedMode !== "auto"
        ? requestedMode
        : normalizedPrefix === "worklog" || normalizedPrefix.startsWith("worklog/")
          ? "worklog"
          : normalizedPrefix === "memory" || normalizedPrefix.startsWith("memory/")
            ? "memory"
            : normalizedPrefix === "knowledge" ||
                normalizedPrefix.startsWith("knowledge/") ||
                normalizedPrefix === "canon" ||
                normalizedPrefix.startsWith("canon/")
              ? "knowledge"
              : "auto";
    const limit = Math.max(1, Math.min(20, Math.floor(req.limit ?? 6)));

    if (mode === "knowledge" || mode === "memory" || mode === "worklog") {
      const res = await this.querySurface(mode, { ...req, query, limit }, signal);
      return {
        query,
        mode,
        searchedSurfaces: [mode],
        matches: res.matches.slice(0, limit),
        indexedSeq: res.indexedSeq,
      };
    }

    const [knowledgeOutcome, memoryOutcome] = await Promise.allSettled([
      this.querySurface("knowledge", { ...req, query, limit }, signal),
      this.querySurface("memory", { ...req, query, limit }, signal),
    ]);

    if (knowledgeOutcome.status === "rejected" && memoryOutcome.status === "rejected") {
      throw knowledgeOutcome.reason;
    }

    const seen = new Set<string>();
    const combined: KanonMatch[] = [];
    const searchedSurfaces: KanonResultSurface[] = [];
    let indexedSeq: number | undefined;

    if (knowledgeOutcome.status === "fulfilled") {
      searchedSurfaces.push("knowledge");
      indexedSeq = knowledgeOutcome.value.indexedSeq;
      for (const m of knowledgeOutcome.value.matches) {
        if (combined.length >= limit) break;
        if (!seen.has(m.path)) {
          seen.add(m.path);
          combined.push(m);
        }
      }
    }

    if (memoryOutcome.status === "fulfilled") {
      searchedSurfaces.push("memory");
      indexedSeq = indexedSeq ?? memoryOutcome.value.indexedSeq;
      for (const m of memoryOutcome.value.matches) {
        if (combined.length >= limit) break;
        if (!seen.has(m.path)) {
          seen.add(m.path);
          combined.push(m);
        }
      }
    }

    return {
      query,
      mode,
      searchedSurfaces,
      matches: combined,
      indexedSeq,
    };
  }
}
