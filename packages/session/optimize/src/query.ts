// Row-filtering session-query provider.
//
// The listing path does not need subagent child Sessions: the workspace tree
// hides them and the parent's `subagentCatalog` projection carries their
// identities. Serving them costs rows, bytes, and one summary per child. The
// filter lives on the public `listSessions` method so the cold-read `load`
// path (which resolves children by id through the inherited corpus) keeps
// working unchanged.
import type { Context } from "@deepseek-ai/cordis";
import {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
} from "@deepseek-ai/dsh-session-query";
import { assertSessionHeadersCompatible } from "@deepseek-ai/dsh-session-query";
import type { SessionRecord } from "@deepseek-ai/dsh-session-query";
import type { SessionPersistenceSnapshot } from "@deepseek-ai/dsh-session-persistence";
import type { SessionId } from "@deepseek-ai/dsh-session";
import {
  SESSION_QUERY_SQLITE_DEFAULT_LIMIT,
  SESSION_QUERY_SQLITE_MAX_LIMIT,
  SESSION_QUERY_SQLITE_SNIPPET_CHARS,
  SqliteSessionQueryEngine,
} from "@deepseek-ai/dsh-session-query-sqlite";
import type { Config as SqliteConfig } from "@deepseek-ai/dsh-session-query-sqlite";
import type {} from "@deepseek-ai/dsh-workspace";
import z from "@deepseek-ai/schemastery";

// Schemastery has no schema composition, so the base provider's fields are
// restated here. They are part of the mounted row's config contract; a change
// in the upstream schema must be mirrored in this block.
/** Base query configuration plus the listing row classes this deployment keeps. */
export const Config = z.object({
  path: z.string().required(),
  openAt: z.union(["startup", "first-search", "never"] as const).default("startup"),
  journalMode: z.union(["wal", "delete", "truncate", "persist"] as const).default("wal"),
  defaultLimit: z
    .number()
    .step(1)
    .min(1)
    .max(SESSION_QUERY_SQLITE_MAX_LIMIT)
    .default(SESSION_QUERY_SQLITE_DEFAULT_LIMIT),
  maxLimit: z
    .number()
    .step(1)
    .min(1)
    .max(SESSION_QUERY_SQLITE_MAX_LIMIT)
    .default(SESSION_QUERY_SQLITE_MAX_LIMIT),
  snippetChars: z.number().step(1).min(1).default(SESSION_QUERY_SQLITE_SNIPPET_CHARS),
  readWindowMax: z.number().step(1).min(0).default(SESSION_QUERY_READ_WINDOW_MAX),
  persistedReadConcurrency: z
    .number()
    .step(1)
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
  preparedSessionCacheSize: z
    .number()
    .step(1)
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .default(SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE),
  /** Keep `origin: "subagent"` Sessions in `listSessions`. */
  includeSubagents: z.boolean().default(false),
  /** Drop Sessions the workspace registry marks archived. */
  hideArchived: z.boolean().default(true),
});

/** The extended loader configuration. */
export interface OptimizeConfig extends SqliteConfig {
  readonly includeSubagents?: boolean;
  readonly hideArchived?: boolean;
}

interface RowFilter {
  readonly includeSubagents: boolean;
  readonly hideArchived: boolean;
}

/** The optional catalog face of the index-backed persistence provider. */
interface CatalogPersistence {
  listCatalog?(options?: {
    includeSubagents?: boolean;
    signal?: AbortSignal;
  }): Promise<readonly SessionPersistenceSnapshot[] | undefined>;
}

/** Keeps the SQLite search backend and narrows the public listing surface. */
export default class OptimizedSessionQuery extends SqliteSessionQueryEngine {
  static Config = Config;

  private readonly rowFilter: RowFilter;

  /**
   * @param ctx - owning plugin context.
   * @param config - base query settings plus the row filter.
   */
  constructor(ctx: Context, config: OptimizeConfig) {
    super(ctx, config);
    this.rowFilter = {
      includeSubagents: config.includeSubagents ?? false,
      hideArchived: config.hideArchived ?? true,
    };
  }

  /**
   * List the Sessions this deployment shows, newest first.
   * @param signal - optional cancellation for the persistence listing.
   * @returns the inherited records with excluded row classes removed.
   */
  override async listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
    const records = await super.listSessions(signal);
    const registry = this.ctx.get("workspaceRegistry");
    const archived =
      this.rowFilter.hideArchived && registry !== undefined
        ? new Set<SessionId>(registry.archivedSessionIds)
        : undefined;
    return records.filter((record) => {
      if (!this.rowFilter.includeSubagents && record.header.origin === "subagent") return false;
      if (archived !== undefined && archived.has(record.header.id)) return false;
      return true;
    });
  }
}

export { OptimizedSessionQuery };
