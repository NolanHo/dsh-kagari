// The persistence wrapper: keeps the upstream JSONL backend as the authority and
// serves `list()` from a derived index that refreshes only what changed.
//
// Why a wrapper instead of a subclass: the JSONL provider class is not exported
// (`session-persistence-jsonl` exports only `name`/`Config`/`apply`). So this class
// registers `sessionPersistence` itself, mounts the upstream plugin in an isolated
// service slot (`ctx.isolate('sessionPersistence')`), and forwards every write/read
// path to it — nothing but the listing changes.
//
// Why incremental: a corpus-wide stamp (artifact count, total bytes, newest mtime)
// invalidates on any single event append, and a Session writes events on every turn,
// so a stamp-keyed cache re-listed all 9,694 Sessions after any activity — roughly ten
// seconds per listing. The index therefore keys on each Session's own artifact
// identity and re-reads only the Sessions whose file changed.
import { stat as fsStat } from "node:fs/promises";
import Schema from "@deepseek-ai/schemastery";
import SessionPersistence from "@deepseek-ai/dsh-session-persistence";
import * as jsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import {
  catalogRows,
  debug,
  disposeState,
  loadIndex,
  persistIndex,
  persistIndexDelta,
  scanCorpus,
  stateFor,
  statsFor,
  type Row,
} from "./store.ts";

/** Loader schema: the JSONL backend's keys plus the index settings. */
export const Config = Schema.object({
  root: Schema.string().required(),
  compression: Schema.string(),
  listConcurrency: Schema.natural(),

  /** Absolute path of the derived index database. */
  indexPath: Schema.string().required(),
  /** Absolute session-corpus root; normally equals `root`. */
  corpusRoot: Schema.string().required(),
});

export default class IndexedJsonlPersistence extends SessionPersistence {
  /** Override the inherited loader schema so the index keys survive validation. */
  static Config = Config;

  /** Plain properties: readable through the cordis proxy, unlike `#` fields. */
  readonly listSettings: { indexPath: string; corpusRoot: string };
  readonly innerReady: Promise<any>;

  /**
   * @param ctx - owning plugin context.
   * @param config - the JSONL backend config plus the index settings.
   */
  constructor(ctx: any, config: any) {
    super(ctx);
    this.listSettings = {
      indexPath: config.indexPath,
      corpusRoot: config.corpusRoot,
    };
    // The upstream backend runs in its own service slot so both registrations can
    // coexist; every method below forwards to it once it is ready.
    const isolated = ctx.isolate("sessionPersistence");
    const fiber = isolated.plugin(jsonlPersistence, {
      root: config.root,
      ...(config.compression === undefined ? {} : { compression: config.compression }),
      ...(config.listConcurrency === undefined ? {} : { listConcurrency: config.listConcurrency }),
    });
    this.innerReady = fiber.await().then(() => {
      const inner = isolated.get("sessionPersistence");
      if (inner === undefined)
        throw new Error("session-optimize: upstream JSONL backend did not register");
      return inner;
    });
    // Disposed after this wrapper (effects unwind last-in-first-out), so handles
    // opened through the inner backend are released before it goes away.
    ctx.effect(
      () => () => {
        void fiber.dispose();
      },
      "session-optimize: inner JSONL backend",
    );
    ctx.effect(
      () => () => {
        disposeState(this.indexKey);
      },
      "session-optimize: index handle",
    );
  }

  /** @returns the index bucket key for this provider instance. */
  private get indexKey(): string {
    return this.listSettings.indexPath;
  }

  /** @returns index counters for diagnostics and probes. */
  get indexStats(): { listed: number; refreshed: number; fellBack: number; cachedRows: number } {
    return statsFor(this.indexKey);
  }

  /** @param header - new Session header. @param options - backend create options. */
  async create(header: any, options?: any): Promise<any> {
    const handle = await (await this.innerReady).create(header, options);
    const state = stateFor(this.indexKey);
    state.catalogCheckedAt = undefined;
    state.listCheckedAt = undefined;
    return handle;
  }

  /** @param id - Session id. @param access - read or write. @param options - cancellation. */
  async open(id: any, access: any, options?: any): Promise<any> {
    return (await this.innerReady).open(id, access, options);
  }

  /** Flush pending durable work upstream. */
  async flush(): Promise<void> {
    return (await this.innerReady).flush();
  }

  /** @param id - Session id. @param options - cancellation. */
  async stat(id: any, options?: any): Promise<any> {
    const signal: AbortSignal | undefined = options?.signal;
    signal?.throwIfAborted?.();
    const state = stateFor(this.indexKey);
    if (state.rows === undefined) loadIndex(this.listSettings.indexPath, state);
    const cachedRow = state.rows?.get(id);
    const cachedIdentity = state.identities?.get(id);
    const location = cachedRow?.location as { kind?: string; path?: string } | undefined;
    if (
      cachedRow !== undefined &&
      cachedIdentity !== undefined &&
      cachedIdentity.size >= 0 &&
      location?.kind === "jsonl" &&
      typeof location.path === "string"
    ) {
      try {
        const info = await fsStat(location.path);
        signal?.throwIfAborted?.();
        if (info.size === cachedIdentity.size && info.mtimeMs === cachedIdentity.mtime) {
          return cachedRow;
        }
      } catch {
        // File vanished or moved; fall through to the authoritative backend.
      }
    }
    const snapshot = await (await this.innerReady).stat(id, options);
    state.catalogCheckedAt = undefined;
    state.listCheckedAt = undefined;
    if (state.rows !== undefined && state.identities !== undefined) {
      if (snapshot === undefined) {
        if (state.rows.delete(id) || state.identities.delete(id)) {
          persistIndexDelta(
            this.listSettings.indexPath,
            state,
            state.rows,
            state.identities,
            [],
            [id],
          );
        }
      } else {
        const snapLocation = snapshot.location as { kind?: string; path?: string } | undefined;
        if (snapLocation?.kind === "jsonl" && typeof snapLocation.path === "string") {
          try {
            const info = await fsStat(snapLocation.path);
            state.rows.set(id, snapshot as Row);
            state.identities.set(id, { size: info.size, mtime: info.mtimeMs });
            persistIndexDelta(
              this.listSettings.indexPath,
              state,
              state.rows,
              state.identities,
              [id],
              [],
            );
          } catch {
            // Non-fatal: cache refreshes on the next listing.
          }
        }
      }
    }
    return snapshot;
  }

  /**
   * List the stored catalog through SQL, excluding subagent rows when asked.
   * Falls back to the full listing when any artifact changed so the SQL answer
   * cannot omit a new Session or keep a removed one.
   * @param options - cancellation and row-class selection.
   * @returns parsed snapshots, or undefined when the full listing must answer.
   */
  async listCatalog(options?: {
    includeSubagents?: boolean;
    signal?: AbortSignal;
  }): Promise<readonly any[] | undefined> {
    const settings = this.listSettings;
    const state = stateFor(this.indexKey);
    const signal = options?.signal;
    signal?.throwIfAborted?.();
    if (state.rows === undefined) loadIndex(settings.indexPath, state);
    // A live host calls list on every sidebar refresh. Walk the corpus at most
    // once per window; live Sessions are overlaid by the query provider, and
    // cold artifacts change only when another writer appends.
    if (state.catalogCheckedAt !== undefined && Date.now() - state.catalogCheckedAt < 5_000) {
      return catalogRows(settings.indexPath, state, options?.includeSubagents ?? true);
    }
    const walked = scanCorpus(settings.corpusRoot, signal);
    const cachedIdentities = state.identities ?? new Map();
    if (cachedIdentities.size !== walked.size) return undefined;
    for (const [id, identity] of walked) {
      const known = cachedIdentities.get(id);
      if (known === undefined || known.mtime !== identity.mtime) return undefined;
      if (known.size !== -1 && known.size !== identity.size) return undefined;
    }
    state.catalogCheckedAt = Date.now();
    return catalogRows(settings.indexPath, state, options?.includeSubagents ?? true);
  }

  /**
   * List stored Sessions, answering from the index and re-reading only the Sessions
   * whose artifact changed since the last listing.
   * @param options - cancellation.
   * @returns the same snapshots the upstream backend returns.
   */
  async list(options?: any): Promise<readonly any[]> {
    const settings = this.listSettings;
    const state = stateFor(this.indexKey);
    const signal = options?.signal;
    signal?.throwIfAborted?.();
    try {
      if (state.rows === undefined) loadIndex(settings.indexPath, state);
      // A sidebar refresh can call list() repeatedly across mounted consumers.
      // Keep the same five-second corpus window as listCatalog: live Sessions are
      // overlaid by the query provider, and cold artifacts only change when a
      // writer appends.
      if (state.listCheckedAt !== undefined && Date.now() - state.listCheckedAt < 5_000) {
        state.listed += 1;
        return [...(state.rows ?? new Map()).values()];
      }
      const walked = scanCorpus(settings.corpusRoot, signal);
      // Every Session file stays in the listing: age cannot select rows here because
      // the corpus reports a stat-derived mtime whose epoch is unrelated to Date.now().
      // Callers that want fewer rows filter the listing themselves.
      const cachedRows = state.rows ?? new Map<string, Row>();
      const cachedIdentities = state.identities ?? new Map();

      const changed: string[] = [];
      for (const [id, identity] of walked) {
        const known = cachedIdentities.get(id);
        if (known === undefined || known.mtime !== identity.mtime) {
          changed.push(id);
          continue;
        }
        // size -1 marks an artifact that failed to read at this identity: retry it only
        // when the file moves on.
        if (known.size !== -1 && known.size !== identity.size) changed.push(id);
      }
      const removed = [...cachedIdentities.keys()].filter((id) => !walked.has(id));

      if (changed.length === 0 && removed.length === 0 && cachedRows.size === walked.size) {
        state.listCheckedAt = Date.now();
        state.listed += 1;
        return [...cachedRows.values()];
      }

      const inner = await this.innerReady;
      // A missing index, or a change set spanning a large share of the corpus,
      // is one bulk upstream listing. The per-Session `stat` path scans every
      // project directory for each id, so rebuilding 9,797 Sessions that way
      // measured 53 s against ~2 s for one listing.
      if (cachedRows.size === 0 || changed.length > Math.max(128, walked.size / 4)) {
        const snapshots = await inner.list(options);
        const complete = new Map<string, Row>();
        for (const snapshot of snapshots) complete.set(snapshot.header.id, snapshot as Row);
        for (const id of walked.keys()) {
          if (!complete.has(id))
            throw new Error(`session-optimize: upstream listing omitted ${id}`);
        }
        state.refreshed += changed.length;
        state.listed += 1;
        persistIndex(settings.indexPath, state, complete, new Map(walked));
        state.listCheckedAt = Date.now();
        debug(`bulk rebuild: ${complete.size} Sessions in ${changed.length} changed ids`);
        return snapshots;
      }
      const rows = new Map(cachedRows);
      const identities = new Map(cachedIdentities);
      for (const id of removed) {
        rows.delete(id);
        identities.delete(id);
      }
      for (const id of changed) {
        const identity = walked.get(id);
        if (identity === undefined) continue;
        try {
          const snapshot = await inner.stat(id, options);
          if (snapshot === undefined) {
            rows.delete(id);
            identities.set(id, { size: -1, mtime: identity.mtime });
            continue;
          }
          rows.set(id, snapshot);
          identities.set(id, identity);
        } catch (error) {
          // Never poison an index entry or spam logs when a caller cancels the listing.
          if (signal?.aborted || (error as { name?: string } | null)?.name === "AbortError") {
            throw error;
          }
          // An unreadable Session keeps its previous row and is not re-read until its
          // artifact changes; otherwise a handful of broken logs cost every listing.
          const known = identities.get(id);
          identities.set(id, { size: -1, mtime: identity.mtime });
          if (known?.size !== -1 || known.mtime !== identity.mtime) {
            console.error(
              "[session-optimize] stat failed for",
              id,
              String((error as Error)?.message ?? error).slice(0, 200),
            );
          }
        }
      }
      // A missing row is a correctness failure, not a cache miss: an unreadable
      // Session must not disappear from the list. Rebuild the complete answer
      // through the authoritative upstream backend and fail loudly if it omits
      // a corpus Session too.
      if (rows.size !== walked.size) {
        const snapshots = await inner.list(options);
        const complete = new Map<string, Row>();
        for (const snapshot of snapshots) complete.set(snapshot.header.id, snapshot as Row);
        for (const id of walked.keys()) {
          if (!complete.has(id))
            throw new Error(`session-optimize: upstream listing omitted ${id}`);
        }
        state.refreshed += changed.length;
        state.listed += 1;
        state.fellBack += 1;
        persistIndex(settings.indexPath, state, complete, new Map(walked));
        state.listCheckedAt = Date.now();
        console.error(
          `[session-optimize] incomplete index (${rows.size}/${walked.size}); served the complete upstream list`,
        );
        return snapshots;
      }
      state.refreshed += changed.length;
      state.listed += 1;
      persistIndexDelta(settings.indexPath, state, rows, identities, changed, removed);
      state.listCheckedAt = Date.now();
      return [...rows.values()];
    } catch (error) {
      if (signal?.aborted === true) throw error;
      state.fellBack += 1;
      console.error(
        "[session-optimize] persistence list fallback:",
        String((error as any)?.message ?? error).slice(0, 200),
      );
      return (await this.innerReady).list(options);
    }
  }
}
