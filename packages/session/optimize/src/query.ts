// Row-filtering session-query provider.
//
// The listing path does not need subagent child Sessions: the workspace tree
// hides them and the parent's `subagentCatalog` projection carries their
// identities. Side conversations (`origin: "side"`) and rewind children
// (`origin: "rewind"`) stay in `listSessions` so sidechat/workspace clients can
// resolve them; `ui-workspace` hides `side` from the sidebar and
// `sessionController.search()` excludes both `subagent` and `side`. The filter
// lives on the public `listSessions` method so the cold-read `load` path (which
// resolves children by id through the inherited corpus) keeps working unchanged.
import type { Context } from "@deepseek-ai/cordis";
import {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
} from "@deepseek-ai/dsh-session-query";
import type {
  SessionObservation,
  SessionObservationOptions,
  SessionRecord,
} from "@deepseek-ai/dsh-session-query";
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

/** Keeps the SQLite search backend and narrows the public listing surface. */
export default class OptimizedSessionQuery extends SqliteSessionQueryEngine {
  static override Config = Config;

  private readonly rowFilter: RowFilter;
  /** Single-flight gates for concurrent cold `observeSession` decodes. */
  private readonly inflightObservations = new Map<string, Promise<void>>();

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
   * Coalesce concurrent cold `observeSession` reads for the same Session so
   * parallel callers (e.g. `commands.list` + `skills.list` + `subagents`) do
   * not decode and validate a multi-hundred-MB log twice simultaneously.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and projection selection.
   * @returns a caller-owned observation lease.
   */
  override async observeSession(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    const signal = options.signal;
    signal?.throwIfAborted();
    if (this.ctx.sessions.get(sessionId) !== undefined) {
      return super.observeSession(sessionId, options);
    }
    const key = `${sessionId}\0${options.projectionMode ?? "all"}`;
    const active = this.inflightObservations.get(key);
    if (active !== undefined) {
      await waitWithAbort(active, signal);
      return super.observeSession(sessionId, options);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inflightObservations.set(key, gate);
    try {
      return await super.observeSession(sessionId, options);
    } finally {
      if (this.inflightObservations.get(key) === gate) {
        this.inflightObservations.delete(key);
      }
      release();
    }
  }

  /**
   * List the Sessions this deployment shows, newest first.
   * @param signal - optional cancellation for the persistence listing.
   * @returns the inherited records with excluded row classes removed.
   */
  override async listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
    signal?.throwIfAborted();
    const registry = this.ctx.get("workspaceRegistry");
    const archived =
      this.rowFilter.hideArchived && registry !== undefined
        ? new Set<SessionId>(registry.archivedSessionIds)
        : undefined;

    // Fast path: when subagents are excluded, read only root rows directly from
    // the SQL catalog instead of cloning and sorting 10k+ subagent records.
    if (!this.rowFilter.includeSubagents) {
      const persistence = this.ctx.get("sessionPersistence") as
        | {
            listCatalog?(options?: { includeSubagents?: boolean; signal?: AbortSignal }): Promise<
              | readonly {
                  readonly header: SessionRecord["header"];
                  readonly formatStatus?: SessionRecord["formatStatus"];
                }[]
              | undefined
            >;
          }
        | undefined;
      if (typeof persistence?.listCatalog === "function") {
        const catalog = await persistence.listCatalog({
          includeSubagents: false,
          signal,
        });
        signal?.throwIfAborted();
        if (catalog !== undefined) {
          const byId = new Map<SessionId, SessionRecord>();
          for (const { header, formatStatus } of catalog) {
            if (header.origin === "subagent") continue;
            if (archived !== undefined && archived.has(header.id)) continue;
            byId.set(header.id, {
              header: structuredClone(header),
              live: false,
              persisted: true,
              ...(formatStatus === undefined ? {} : { formatStatus }),
            });
          }
          for (const session of this.ctx.sessions.list()) {
            if (session.header.origin === "subagent") continue;
            if (archived !== undefined && archived.has(session.id)) continue;
            const durable = byId.get(session.id);
            byId.set(session.id, {
              header: structuredClone(session.header),
              live: true,
              persisted: durable !== undefined,
              formatStatus: "current",
            });
          }
          return [...byId.values()].sort(
            (left, right) =>
              right.header.createdAt - left.header.createdAt ||
              left.header.id.localeCompare(right.header.id),
          );
        }
      }
    }

    const records = await super.listSessions(signal);
    return records.filter((record) => {
      if (!this.rowFilter.includeSubagents && record.header.origin === "subagent") return false;
      if (archived !== undefined && archived.has(record.header.id)) return false;
      return true;
    });
  }
}

export { OptimizedSessionQuery };

function waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}
