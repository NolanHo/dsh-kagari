/**
 * Structural mirror of the host `sessionQuery` slice this plugin consumes.
 *
 * The service is provided by the deployment (`dsh-session-query` backed by a
 * SQLite FTS index), so the recall plugin carries no dependency on it: every
 * member below is the narrow shape the pipeline actually reads, and the host
 * half declares it on the cordis context in `contract.ts`.
 */

/** One Session metadata record as the query engine returns it. */
export interface RecallSessionRecordLike {
  /** Cloned session header from the live-preferred corpus. */
  readonly header: {
    /** Session identity. */
    readonly id: string;
    /** Absolute working directory the session was created in, when recorded. */
    readonly cwd?: string;
    /** Creation time in Unix epoch milliseconds. */
    readonly createdAt: number;
  };
}

/** One event record as search and filters return it. */
export interface RecallEventRecordLike {
  /** Session that owns the event. */
  readonly sessionId: string;
  /** Monotonic event seq within the session. */
  readonly seq: number;
  /** Durable event type discriminator. */
  readonly type: string;
  /** Event timestamp in Unix epoch milliseconds. */
  readonly time: number;
}

/** One event full-text hit: the record plus a bounded plain-text excerpt. */
export interface RecallEventHitLike extends RecallEventRecordLike {
  /** Folded surface placement (`current` / `shadowed` / `log-only`), when reported. */
  readonly surface?: string;
  /** Plain text excerpt selected around the match. */
  readonly snippet: string;
  /** Full semantic text of the indexed document, when the provider exposes it. */
  readonly text?: string;
}

/** One grouped cross-session hit ranked by its strongest matching event. */
export interface RecallSessionHitLike extends RecallSessionRecordLike {
  /** Strongest matching event for this session. */
  readonly bestMatch: RecallEventHitLike;
}

/** One cursor-paginated result page. */
export interface RecallSearchPageLike<T> {
  /** Results for this page. */
  readonly items: readonly T[];
  /** Opaque continuation cursor, absent on the final page. */
  readonly nextCursor?: string;
}

/** Event-search page bound to the indexed target-session observation. */
export type RecallEventSearchPageLike = RecallSearchPageLike<RecallEventHitLike>;

/** Session metadata predicate; array entries are ANDed, clause values ORed. */
export type RecallSessionFilter =
  | { readonly kind: "id"; readonly values: readonly string[] }
  | { readonly kind: "cwd"; readonly values: readonly (string | null)[] }
  | { readonly kind: "created-at"; readonly from?: number; readonly to?: number }
  | { readonly kind: "availability"; readonly values: readonly string[] };

/** Event predicate a provider may apply before relevance ranking. */
export type RecallEventFilter =
  | { readonly kind: "type"; readonly values: readonly string[] }
  | { readonly kind: "surface"; readonly values: readonly string[] }
  | { readonly kind: "seq"; readonly from?: number; readonly to?: number };

/** Cross-session full-text search request. */
export interface RecallSessionSearchRequest {
  /** Full-text query interpreted as data, never executable FTS syntax. */
  readonly query: string;
  /** Session predicates applied before event ranking. */
  readonly sessionFilters?: readonly RecallSessionFilter[];
  /** Event predicates applied before event ranking. */
  readonly eventFilters?: readonly RecallEventFilter[];
  /** Maximum sessions in this page. */
  readonly limit?: number;
  /** Opaque cursor returned for the identical normalized request. */
  readonly cursor?: string;
}

/** Within-session full-text search request. */
export interface RecallEventSearchRequest {
  /** Session whose live-preferred logical log is searched. */
  readonly sessionId: string;
  /** Full-text query interpreted as data. */
  readonly query: string;
  /** Event predicates applied before ranking. */
  readonly filters?: readonly RecallEventFilter[];
  /** Maximum events in this page. */
  readonly limit?: number;
  /** Opaque cursor returned for the identical normalized request. */
  readonly cursor?: string;
}

/** One raw Session event as the bounded read returns it. */
export interface RecallRawEventLike {
  /** Durable event type discriminator. */
  readonly type: string;
  /** Monotonic event seq within the session. */
  readonly seq: number;
  /** Event timestamp in Unix epoch milliseconds. */
  readonly time: number;
  /** Surface placement; `'append'` for a message that extended the tail. */
  readonly surfaceOp?: unknown;
  /** Event payload. */
  readonly data: unknown;
}

/** Bounded raw read around one seq. */
export interface RecallEventWindowLike {
  /** Cloned header of the observed session. */
  readonly session: {
    /** Session identity. */
    readonly id: string;
    /** Absolute working directory, when recorded. */
    readonly cwd?: string;
    /** Creation time in Unix epoch milliseconds. */
    readonly createdAt: number;
  };
  /** Exact target event. */
  readonly target: RecallRawEventLike;
  /** Raw events from `startSeq` through `endSeq`, ascending. */
  readonly events: readonly RecallRawEventLike[];
  /** First seq included in `events`. */
  readonly startSeq: number;
  /** Last seq included in `events`. */
  readonly endSeq: number;
}

/** Bounded raw read request. */
export interface RecallEventReadRequest {
  /** Session that owns the target event. */
  readonly sessionId: string;
  /** Target event seq. */
  readonly seq: number;
  /** Number of preceding raw events to include. */
  readonly before?: number;
  /** Number of following raw events to include. */
  readonly after?: number;
}

/** Cancellation control shared by every query call. */
export interface RecallSearchExecContext {
  /** Abort caller waiting and interrupt provider work where supported. */
  readonly signal?: AbortSignal;
}

/** The host query engine slice this plugin calls. */
export interface RecallQueryEngine {
  /**
   * Search the logical corpus and group hits by session.
   * @param request - query text, metadata filters, page size, cursor.
   * @param exec - optional cancellation.
   * @returns session hits ranked by their strongest matching event.
   */
  searchSessions(
    request: RecallSessionSearchRequest,
    exec?: RecallSearchExecContext,
  ): Promise<RecallSearchPageLike<RecallSessionHitLike>>;
  /**
   * Search events within one logical session.
   * @param request - target session, query text, filters, page size, cursor.
   * @param exec - optional cancellation.
   * @returns matching event hits.
   */
  searchEvents(
    request: RecallEventSearchRequest,
    exec?: RecallSearchExecContext,
  ): Promise<RecallEventSearchPageLike>;
  /**
   * Read one event plus bounded raw neighboring log context.
   * @param request - session, target seq, and neighbor counts.
   * @param signal - optional cancellation.
   * @returns the target event and a bounded raw window.
   */
  readEvent(request: RecallEventReadRequest, signal?: AbortSignal): Promise<RecallEventWindowLike>;
}
