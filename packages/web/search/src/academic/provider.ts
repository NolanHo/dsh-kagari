/**
 * `AcademicSearchProvider`: a `WebSearchProvider` that composes the arXiv Atom
 * API and the Semantic Scholar Graph API. Both backends are queried in
 * parallel; Semantic Scholar results come first, arXiv entries second, and the
 * merge is truncated to the request's `maxResults`. Semantic Scholar requests
 * are throttled to a minimum interval because its free tier rate-limits
 * aggressively. The provider carries no credential, so redirects follow by
 * default.
 *
 * @module dsh-web-search/academic/provider
 */

import { XMLParser } from "fast-xml-parser";
import { WebError } from "@deepseek-ai/dsh-web";
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from "@deepseek-ai/dsh-web";
import type { ArxivEntry, ArxivFeed, S2Paper, S2SearchResponse } from "./types.ts";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  createRateLimiter,
  errorMessage,
  fetchWithRetry,
  isAbortError,
  isNonNegativeInteger,
  isPositiveInteger,
  isWebAbort,
  trimTrailingSlash,
} from "../shared.ts";
import type { RateLimiter } from "../shared.ts";

/** Stable id this provider registers under. */
export const ACADEMIC_PROVIDER_ID = "academic";

/** Default arXiv Atom API query endpoint (a full endpoint, not a base). */
export const ARXIV_DEFAULT_BASE_URL = "https://export.arxiv.org/api/query";

/** Default Semantic Scholar Graph API base; `/paper/search` is appended. */
export const S2_DEFAULT_BASE_URL = "https://api.semanticscholar.org/graph/v1";

/** Default per-backend result count when the plugin config omits `count`. */
export const ACADEMIC_DEFAULT_COUNT = 5;

/** Default minimum interval between Semantic Scholar requests, in milliseconds. */
export const S2_MIN_INTERVAL_MS = 1500;

/** Default minimum interval between arXiv requests, in milliseconds (per arXiv API guidance). */
export const ARXIV_MIN_INTERVAL_MS = 3000;

/** Maximum `snippet` length for arXiv summaries and Semantic Scholar abstracts. */
const ACADEMIC_SUMMARY_LENGTH = 300;

/** Semantic Scholar fields requested; only the fields this provider maps. */
const S2_FIELDS = "title,abstract,url,publicationDate";

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = "deepseek-harness/0.0.1";

/** Matches an explicit arXiv Lucene field prefix so advanced queries pass through unchanged. */
const ARXIV_EXPLICIT_FIELD_RE = /(?:^|[\s(])(?:ti|au|abs|co|jr|cat|rn|id|all):(?=\S)/i;

/** Bare arXiv term characters safe to emit unquoted after `all:`. */
const ARXIV_SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

/** Resolved provider options (the plugin's `apply` supplies constant defaults). */
export interface AcademicSearchProviderOptions {
  /** arXiv Atom API query endpoint (a full endpoint). */
  arxivBaseURL: string;
  /** Semantic Scholar Graph API base; `/paper/search` is appended. */
  s2BaseURL: string;
  /** Per-backend result count, also the fallback bound when a request omits `maxResults`. */
  count: number;
  /** Minimum interval between Semantic Scholar requests, in milliseconds. */
  minS2IntervalMs: number;
  /** Minimum interval between arXiv requests, in milliseconds (0 disables). Defaults to 3000. */
  minArxivIntervalMs?: number;
  /** Maximum retries on HTTP 429/503 responses (0 disables). Defaults to 2. */
  maxRetries?: number;
  /** Base exponential backoff delay (ms) for retries without `Retry-After`. */
  retryBaseDelayMs?: number;
}

/**
 * Build a well-formed arXiv `search_query` string.
 *
 * Single plain words stay `all:<word>`; multi-word queries become
 * `all:<t1> AND all:<t2>` with quoted phrases and special characters safely
 * wrapped so arXiv's Lucene parser does not reject or misparse them. Explicit
 * arXiv field queries (e.g. `ti:transformer AND au:vaswani`) pass through trimmed.
 */
export function buildArxivSearchQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) return "all:";
  if (ARXIV_EXPLICIT_FIELD_RE.test(trimmed)) return trimmed;

  const tokens: string[] = [];
  const tokenRe = /"([^"]*)"|(\S+)/g;
  for (const match of trimmed.matchAll(tokenRe)) {
    const quoted = match[1];
    const bare = match[2];
    if (quoted !== undefined) {
      const inner = quoted.trim();
      if (inner.length > 0) tokens.push(`all:"${inner}"`);
      continue;
    }
    if (bare !== undefined) {
      const cleaned = bare.replace(/"/g, "");
      if (cleaned.length === 0) continue;
      tokens.push(ARXIV_SAFE_TOKEN_RE.test(cleaned) ? `all:${cleaned}` : `all:"${cleaned}"`);
    }
  }
  return tokens.length === 0 ? `all:${trimmed}` : tokens.join(" AND ");
}

/**
 * Parse an arXiv Atom feed into its entries, normalizing a single `<entry>` to
 * an array. `fast-xml-parser` returns one `<entry>` as an object and many as an
 * array, so this method normalizes before the caller maps.
 *
 * @param xml - the Atom feed document text.
 * @returns the parsed entries; an absent or empty feed yields `[]`.
 */
export function parseArxivAtom(xml: string): ArxivEntry[] {
  const parser = new XMLParser();
  const parsed = parser.parse(xml) as ArxivFeed;
  const entry = parsed.feed?.entry;
  if (entry === undefined) return [];
  return Array.isArray(entry) ? entry : [entry];
}

/**
 * Map one arXiv entry to a normalized source, or `undefined` when it carries no
 * title. The `id`'s last path segment becomes the `/abs/` URL.
 *
 * @param entry - one parsed `<entry>`.
 * @returns the normalized source, or `undefined` when the title is blank.
 */
export function mapArxivEntry(entry: ArxivEntry): WebSearchSource | undefined {
  const title = normalizeText(entry.title);
  if (title.length === 0) return undefined;
  const id = entry.id ?? "";
  const arxivId = id.slice(id.lastIndexOf("/") + 1);
  return {
    url: `https://arxiv.org/abs/${arxivId}`,
    title,
    snippet: normalizeText(entry.summary).slice(0, ACADEMIC_SUMMARY_LENGTH),
    ...(entry.published !== null && entry.published !== undefined && entry.published.length > 0
      ? { publishedAt: entry.published }
      : {}),
  };
}

/**
 * Map one Semantic Scholar paper to a normalized source, or `undefined` when it
 * carries no title or no URL (an unciteable entry must not emit `url: ""`).
 *
 * @param paper - one entry of the response's `data[]`.
 * @returns the normalized source, or `undefined` when the title or URL is blank.
 */
export function mapS2Paper(paper: S2Paper): WebSearchSource | undefined {
  const title = (paper.title ?? "").trim();
  const url = (paper.url ?? "").trim();
  if (title.length === 0 || url.length === 0) return undefined;
  return {
    url,
    title,
    snippet: (paper.abstract ?? "").slice(0, ACADEMIC_SUMMARY_LENGTH),
    ...(paper.publicationDate !== null &&
    paper.publicationDate !== undefined &&
    paper.publicationDate.length > 0
      ? { publishedAt: paper.publicationDate }
      : {}),
  };
}

/** Trim and collapse newlines, matching the arXiv title/summary normalization of the source port. */
function normalizeText(text: string | null | undefined): string {
  return (text ?? "").trim().replace(/\n/g, " ");
}

/** The arXiv + Semantic Scholar-backed search provider. */
export class AcademicSearchProvider implements WebSearchProvider {
  readonly id = ACADEMIC_PROVIDER_ID;

  private readonly minArxivIntervalMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly s2Limiter: RateLimiter;
  private readonly arxivLimiter: RateLimiter;

  constructor(private readonly options: AcademicSearchProviderOptions) {
    this.minArxivIntervalMs = options.minArxivIntervalMs ?? ARXIV_MIN_INTERVAL_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.s2Limiter = createRateLimiter(options.minS2IntervalMs);
    this.arxivLimiter = createRateLimiter(this.minArxivIntervalMs);
  }

  available(): boolean {
    return (
      URL.canParse(this.options.arxivBaseURL) &&
      URL.canParse(this.options.s2BaseURL) &&
      isPositiveInteger(this.options.count) &&
      isPositiveInteger(this.options.minS2IntervalMs) &&
      isNonNegativeInteger(this.minArxivIntervalMs) &&
      isNonNegativeInteger(this.maxRetries)
    );
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const count = this.options.count;
    // Degrade to the surviving backend rather than failing the whole call:
    // Semantic Scholar's free tier rate-limits aggressively, and the arXiv
    // half remains a complete answer. An abort still surfaces; any other
    // failure only throws when both backends rejected.
    const [s2, arxiv] = await Promise.allSettled([
      this.searchSemanticScholar(request.query, count, signal),
      this.searchArxiv(request.query, count, signal),
    ]);
    const abortReason = [s2, arxiv].find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected" && isWebAbort(result.reason, signal),
    );
    if (abortReason !== undefined) {
      if (abortReason.reason instanceof WebError && abortReason.reason.code === "WEB_ABORTED") {
        throw abortReason.reason;
      }
      throw new WebError("Academic search aborted", "WEB_ABORTED", { cause: abortReason.reason });
    }
    if (signal?.aborted === true) {
      throw new WebError("Academic search aborted", "WEB_ABORTED", { cause: signal.reason });
    }
    if (s2.status === "rejected" && arxiv.status === "rejected") {
      throw new WebError(
        `Academic search failed on all backends — Semantic Scholar: ${errorMessage(s2.reason)}; arXiv: ${errorMessage(arxiv.reason)}`,
        "WEB_PROVIDER_ERROR",
        { cause: new AggregateError([s2.reason, arxiv.reason], "Academic search failed") },
      );
    }
    // No local truncation: the seam enforces `maxResults` and sets `truncated`,
    // so an over-cap merge surfaces the refine-the-query hint to the model.
    return {
      sources: [
        ...(s2.status === "fulfilled" ? s2.value : []),
        ...(arxiv.status === "fulfilled" ? arxiv.value : []),
      ],
      truncated: false,
    };
  }

  /** Query Semantic Scholar, honoring the serialized minimum-interval throttle. */
  private async searchSemanticScholar(
    query: string,
    count: number,
    signal?: AbortSignal,
  ): Promise<WebSearchSource[]> {
    const url = new URL(`${trimTrailingSlash(this.options.s2BaseURL)}/paper/search`);
    url.searchParams.set("query", query);
    url.searchParams.set("limit", String(count));
    url.searchParams.set("fields", S2_FIELDS);
    const response = await this.fetchResponse(
      url.toString(),
      "Semantic Scholar",
      this.s2Limiter,
      signal,
    );
    try {
      const payload = (await response.json()) as S2SearchResponse;
      return (payload.data ?? [])
        .map(mapS2Paper)
        .filter((source): source is WebSearchSource => source !== undefined);
    } catch (error: unknown) {
      if (isAbortError(error, signal))
        throw new WebError("Academic search aborted", "WEB_ABORTED", { cause: error });
      throw new WebError(
        `Semantic Scholar returned an unprocessable response body: ${String(error)}`,
        "WEB_PROVIDER_ERROR",
        { cause: error },
      );
    }
  }

  /** Query arXiv, honoring the serialized minimum-interval throttle, and map the parsed Atom entries. */
  private async searchArxiv(
    query: string,
    count: number,
    signal?: AbortSignal,
  ): Promise<WebSearchSource[]> {
    const url = new URL(this.options.arxivBaseURL);
    url.searchParams.set("search_query", buildArxivSearchQuery(query));
    url.searchParams.set("start", "0");
    url.searchParams.set("max_results", String(count));
    url.searchParams.set("sortBy", "relevance");
    url.searchParams.set("sortOrder", "descending");
    const response = await this.fetchResponse(url.toString(), "arXiv", this.arxivLimiter, signal);
    let text: string;
    try {
      text = await response.text();
    } catch (error: unknown) {
      if (isAbortError(error, signal))
        throw new WebError("Academic search aborted", "WEB_ABORTED", { cause: error });
      throw new WebError(
        `arXiv returned an unprocessable response body: ${String(error)}`,
        "WEB_PROVIDER_ERROR",
        { cause: error },
      );
    }
    let entries: ArxivEntry[];
    try {
      entries = parseArxivAtom(text);
    } catch (error: unknown) {
      throw new WebError(
        `arXiv returned an unparseable Atom feed: ${String(error)}`,
        "WEB_PROVIDER_ERROR",
        { cause: error },
      );
    }
    return entries
      .map(mapArxivEntry)
      .filter((source): source is WebSearchSource => source !== undefined);
  }

  /** Fetch with a user-agent, serialized throttle, and bounded 429/503 retries; redirects follow by default. */
  private async fetchResponse(
    url: string,
    backend: string,
    limiter: RateLimiter,
    signal?: AbortSignal,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetchWithRetry(
        url,
        {
          headers: {
            accept: "application/xml, application/json, */*",
            "user-agent": USER_AGENT,
          },
        },
        {
          limiter,
          maxRetries: this.maxRetries,
          retryBaseDelayMs: this.retryBaseDelayMs,
          signal,
        },
      );
    } catch (error: unknown) {
      if (isAbortError(error, signal))
        throw new WebError("Academic search aborted", "WEB_ABORTED", { cause: error });
      throw new WebError(
        `${backend} search request failed: ${String(error)}`,
        "WEB_PROVIDER_ERROR",
        { cause: error },
      );
    }
    if (!response.ok) {
      throw new WebError(`${backend} API error (HTTP ${response.status})`, "WEB_PROVIDER_ERROR");
    }
    return response;
  }
}
