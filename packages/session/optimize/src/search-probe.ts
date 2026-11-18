// Search-path diagnosis: where does `sessionQuery.searchSessions()` stop?
//
// The list path is fast, but a search request never answers and the process stays
// idle, so the wait is inside the SQLite query provider's own gates rather than in
// scanning work. This probe times each gate on its own and records the outcome, so
// the answer comes from the running process instead of from reading the provider.
import { mkdirSync, writeFileSync } from "node:fs";

export const name = "session-optimize-search-probe";

const OUT = "/var/tmp/fork-removal/probe/search-probe.json";

/** Run one step under a deadline so a hung gate cannot hide the ones before it. */
async function timed(
  state: any,
  label: string,
  limitMs: number,
  fn: () => Promise<any>,
): Promise<any> {
  const t0 = performance.now();
  const flush = (): void => {
    mkdirSync("/var/tmp/fork-removal/probe", { recursive: true });
    writeFileSync(OUT, JSON.stringify(state, null, 2));
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), limitMs);
  });
  try {
    const value = await Promise.race([fn(), deadline]);
    const elapsed = Math.round(performance.now() - t0);
    (state.results as any)[label] = (value as any)?.timedOut
      ? { ms: elapsed, timedOut: true }
      : { ms: elapsed, ok: true, rows: Array.isArray(value) ? value.length : undefined };
    return value;
  } catch (error: any) {
    (state.results as any)[label] = {
      ms: Math.round(performance.now() - t0),
      error: String(error?.message ?? error).slice(0, 240),
    };
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    flush();
  }
}

export function apply(ctx: any) {
  const state: Record<string, unknown> = { at: new Date().toISOString(), results: {}, done: false };
  ctx.inject(["sessionQuery", "sessionPersistence"], () => {
    const query: any = ctx.get("sessionQuery");
    const persistence: any = ctx.get("sessionPersistence");
    (state as any).engines = {
      query: query?.constructor?.name,
      queryProto: Object.getOwnPropertyNames(Object.getPrototypeOf(query ?? {}))
        .filter((key) => key.startsWith("_"))
        .slice(0, 24),
      persistence: persistence?.constructor?.name,
      openAt: query?.config?.openAt,
      hasReady: Boolean(query?._ready),
    };
    const run = async (): Promise<void> => {
      await timed(state, "query._ensureReady", 120_000, () => query._ensureReady(undefined));
      // The first search builds the index: one cold read per Session log. Report the
      // index growth while it runs so the cost is a number, not a guess.
      const progress = setInterval(() => {
        try {
          const db = query._requireDb();
          const rows = db.prepare("SELECT count(*) AS n FROM persisted_sessions").get();
          (state as any).progress = {
            ...(state as any).progress,
            rows: rows.n,
            at: new Date().toISOString(),
          };
          mkdirSync("/var/tmp/fork-removal/probe", { recursive: true });
          writeFileSync(OUT, JSON.stringify(state, null, 2));
        } catch {
          /* index not open yet */
        }
      }, 20_000);
      await timed(state, "query.searchSessions(cold)", 3_600_000, () =>
        query.searchSessions({ query: "deploy", limit: 5 }),
      );
      clearInterval(progress);
      await timed(state, "query.searchSessions(warm)", 120_000, () =>
        query.searchSessions({ query: "deploy", limit: 5 }),
      );
      (state as any).done = true;
      mkdirSync("/var/tmp/fork-removal/probe", { recursive: true });
      writeFileSync(OUT, JSON.stringify(state, null, 2));
    };
    const ready = ctx.get("appReady");
    if (ready?.onReady)
      ready.onReady(() => {
        void run();
      });
    else void run();
  });
}
