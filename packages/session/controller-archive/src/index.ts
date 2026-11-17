/**
 * Archived-aware Session API.
 *
 * The product keeps an explicit archive set (`workspaceRegistry.archivedSessionIds`,
 * 304 entries at the time of writing) and already marks those rows as archived in the
 * client, but `session/list` still builds a summary and ships a row for every stored
 * Session: 9,699 rows / 7.27 MB / ~1.5 s per page load. This plugin applies the archive
 * set to the two endpoints that return Session rows.
 *
 * Why here and not in the persistence provider: `SessionQuery.load()` resolves a cold
 * Session by finding it in `persistence.list()`, so filtering there would turn archived
 * Sessions into not-found and make unarchiving impossible. The list endpoints are the
 * only place that can drop a row without touching how a Session is opened.
 *
 * Why an instance patch instead of a subclass: the stock controller is mounted by the
 * application bundle and its endpoints are discovered from class-level markers. Mounting
 * a subclass from an out-of-tree package has to fight both module resolution (a bare
 * `@deepseek-ai/*` specifier resolves from this package's path, where the app's packages
 * do not exist) and activation ordering. Wrapping the live instance keeps the marker
 * descriptor, the service identity, and the lifecycle exactly as the application built
 * them; only the returned rows change.
 *
 * @module dsh-session-controller-archive
 */

export const name = "session-controller-archive";

/** Row classes a deployment can exclude from the listing endpoints. */
interface Resolved {
  /** Drop Sessions the workspace registry marks archived. */
  hideArchived: boolean;
  /** Keep subagent child Sessions (`header.origin === 'subagent'`) in the listing. */
  includeSubagents: boolean;
  /** Summarize only the kept records instead of every stored Session. */
  fastList: boolean;
  /** Build the search index in the background at startup instead of during the first query. */
  warmSearch: boolean;
  /** Warm the list summaries/projection cache at startup instead of the first page load. */
  warmList: boolean;
}

/**
 * Keep only the rows this deployment wants in a listing.
 * @param value - the endpoint's value, either `{ items }` or a bare array.
 * @param archived - ids the registry marks archived.
 * @param options - which row classes to drop.
 * @returns the same value with the excluded rows removed.
 */
function filterRows(value: any, archived: Set<string>, options: Resolved): any {
  const keep = (item: any): boolean => {
    if (item === undefined || item === null) return false;
    if (options.hideArchived && archived.has(item.sessionId)) return false;
    if (!options.includeSubagents && item.origin === "subagent") return false;
    return true;
  };
  if (value === undefined || value === null) return value;
  if (Array.isArray(value)) return value.filter(keep);
  if (Array.isArray(value.items)) return { ...value, items: value.items.filter(keep) };
  return value;
}

/**
 * Keep only the Session records a deployment wants to summarize.
 * @param records - `SessionRecord` values from the query service.
 * @param archived - ids the registry marks archived.
 * @param options - which record classes to drop.
 * @returns the kept records.
 */
function filterRecords(records: any, archived: Set<string>, options: Resolved): any[] {
  const list: any[] = Array.isArray(records) ? records : [];
  return list.filter((record: any) => {
    const header = record?.header ?? {};
    if (options.hideArchived && archived.has(header.id)) return false;
    if (!options.includeSubagents && header.origin === "subagent") return false;
    return true;
  });
}

/**
 * Read the current archive set, tolerating a host that does not expose the registry.
 * @param branch - injection branch that carries the controller.
 * @returns the archived Session ids, empty when the registry is unavailable.
 */
function archivedIds(branch: any): Set<string> {
  try {
    const registry = branch.get?.("workspaceRegistry") ?? branch.workspaceRegistry;
    return new Set<string>(registry?.archivedSessionIds ?? []);
  } catch {
    return new Set<string>();
  }
}

/**
 * Wrap the live controller's `list` and `search` so archived Sessions stay out of them.
 * @param ctx - host context carrying the controller and the workspace registry.
 */
export /**
 * Wrap a service method so its result passes through the row filter.
 * @param service - live service instance.
 * @param method - method name to wrap.
 * @param filter - installed in place of the original; restored on dispose.
 * @param restore - collector of undo callbacks.
 */
function wrapMethod(
  service: any,
  method: string,
  filter: (value: any) => any,
  restore: Array<() => void>,
): void {
  const original = service?.[method];
  if (typeof original !== "function") return;
  Object.defineProperty(service, method, {
    configurable: true,
    writable: true,
    value: async function wrapped(this: any, ...args: any[]): Promise<any> {
      return filter(await original.apply(this, args));
    },
  });
  restore.push(() => {
    Object.defineProperty(service, method, { configurable: true, writable: true, value: original });
  });
}

export function apply(ctx: any, config: any = {}): void {
  const options: Resolved = {
    hideArchived: config.hideArchived ?? true,
    includeSubagents: config.includeSubagents ?? true,
    fastList: config.fastList ?? false,
    warmSearch: config.warmSearch ?? false,
    warmList: config.warmList ?? false,
  };
  ctx.inject(["sessionController", "sessionQuery"], (branch: any) => {
    const controller: any = branch.sessionController;
    if (controller === undefined) return;

    const restore: Array<() => void> = [];
    for (const method of ["list", "search"] as const) {
      const original = controller[method];
      if (typeof original !== "function") continue;
      Object.defineProperty(controller, method, {
        configurable: true,
        writable: true,
        value: async function wrapped(this: any, ...args: any[]): Promise<any> {
          const value = await original.apply(this, args);
          return filterRows(value, archivedIds(branch), options);
        },
      });
      restore.push(() => {
        Object.defineProperty(controller, method, {
          configurable: true,
          writable: true,
          value: original,
        });
      });
    }
    // The stock list summarizes one object per record it receives, and each summary reads
    // the projection cache, so 9.7k records cost ~1.5 s before any row is dropped. When the
    // deployment asks for it, rebuild that pipeline over the kept records only, reusing the
    // controller's own summary helpers so the rows stay identical.
    const listState: any = (controller as any).listState;
    if (
      options.fastList &&
      typeof listState?.summaryFor === "function" &&
      typeof listState?.summarizeCold === "function"
    ) {
      Object.defineProperty(controller, "list", {
        configurable: true,
        writable: true,
        value: async function fastList(
          this: any,
          _request: any,
          signal: AbortSignal,
        ): Promise<any> {
          const inner: any = (this as any).ctx;
          const archived = archivedIds(branch);
          const records = filterRecords(
            await inner.sessionQuery.listSessions(signal),
            archived,
            options,
          );
          const items: any[] = [];
          for (const record of records) {
            signal?.throwIfAborted?.();
            const live = inner.sessions.get(record.header.id);
            // A running Session stays visible even when its class would be filtered out.
            if (live !== undefined) items.push(listState.summaryFor(live));
            else items.push(listState.summarizeCold(record));
          }
          items.sort((left: any, right: any) => right.updatedAt - left.updatedAt);
          return {
            items: items.filter((item: any) =>
              inner.remoteAccess.allows({ kind: "session", id: item.sessionId }),
            ),
          };
        },
      });
      if (restore.length === 0) return;
    }

    // The first list also pays the projection-cache cold read for every visible
    // Session. Warm it before the browser asks, through the live controller path.
    if (options.warmList) {
      const timer = setTimeout(() => {
        void Promise.resolve()
          .then(() => controller.list({}, new AbortController().signal))
          .then(() => console.error("[session-controller-archive] list warm"))
          .catch((error: unknown) =>
            console.error(
              "[session-controller-archive] list warm failed:",
              String(error instanceof Error ? error.message : error).slice(0, 200),
            ),
          );
      }, 15_000);
      timer.unref?.();
      branch.effect(() => () => clearTimeout(timer), "session-controller-archive: list warm timer");
    }

    // The first search builds the SQLite query index with one cold read per stored
    // Session log, which a corpus this size pays as a multi-minute request. Warming in
    // the background moves that cost off the request path; later boots only reconcile
    // the logs that changed.
    if (options.warmSearch) {
      const timer = setTimeout(() => {
        void Promise.resolve()
          .then(() => branch.sessionQuery?.searchSessions?.({ query: "warm", limit: 1 }))
          .then(() => console.error("[session-controller-archive] search index warm"))
          .catch((error: any) =>
            console.error(
              "[session-controller-archive] search warm failed:",
              String(error?.message ?? error).slice(0, 200),
            ),
          );
      }, 15_000);
      timer.unref?.();
      branch.effect(
        () => () => clearTimeout(timer),
        "session-controller-archive: search warm timer",
      );
    }

    branch.effect(
      () => () => {
        for (const undo of restore) undo();
      },
      "session-controller-archive: restore the wrapped methods",
    );
  });
}
