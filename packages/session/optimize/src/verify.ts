// D8/D10 verification: do the index-backed providers return exactly what the
// upstream engine returns, and how fast is the warm path?
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

export const name = "session-optimize-verify";

const OUT = "/var/tmp/fork-removal/probe";
const sha = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

export function apply(ctx: any) {
  const state: Record<string, unknown> = { at: new Date().toISOString(), results: {}, done: false };
  const flush = (): void => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/d8-verify.json`, JSON.stringify(state, null, 2));
  };
  const timed = async (label: string, fn: () => Promise<any>): Promise<any> => {
    const t0 = performance.now();
    try {
      const value = await fn();
      (state.results as any)[label] = {
        ms: Math.round(performance.now() - t0),
        rows: Array.isArray(value) ? value.length : undefined,
        sha: Array.isArray(value) ? sha(value) : undefined,
      };
      flush();
      return value;
    } catch (error: any) {
      (state.results as any)[label] = { error: String(error?.message ?? error).slice(0, 240) };
      flush();
      return undefined;
    }
  };

  ctx.inject(["sessionQuery", "sessionPersistence"], () => {
    const query: any = ctx.get("sessionQuery");
    const persistence: any = ctx.get("sessionPersistence");
    (state as any).engines = {
      query: query?.constructor?.name,
      persistence: persistence?.constructor?.name,
    };
    const run = async (): Promise<void> => {
      (state as any).uptimeMs = Math.round(process.uptime() * 1000);
      await timed("persistence.list-1", () => persistence.list());
      await timed("persistence.list-2", () => persistence.list());
      await timed("query.list-1", () => query.listSessions());
      await timed("query.list-2", () => query.listSessions());
      await timed("projections.sweep", async () => {
        const cache: any = ctx.get("sessionProjectionCache");
        const snapshots: any[] = await persistence.list();
        if (cache?.cachedSnapshot === undefined) return snapshots;
        let hits = 0;
        for (const snapshot of snapshots)
          if (cache.cachedSnapshot(snapshot.header) !== undefined) hits += 1;
        (state as any).projectionHits = hits;
        return snapshots;
      });
      await timed("controller.list", async () => {
        const controller: any = ctx.get("sessionController");
        return controller === undefined ? [] : controller.list();
      });
      await timed("query.search-cold", () => query.searchSessions({ query: "test", limit: 10 }));
      await timed("query.search-warm", () => query.searchSessions({ query: "test", limit: 10 }));
      await new Promise((resolve) => setTimeout(resolve, 1700));
      await timed("query.list-after-ttl", () => query.listSessions());
      await timed("persistence.list-after-ttl", () => persistence.list());
      (state as any).persistenceStats = persistence?.indexStats;
      (state as any).done = true;
      flush();
    };
    const ready = ctx.get("appReady");
    if (ready === undefined)
      setTimeout(() => {
        void run();
      }, 1500);
    else
      ready.onReady(() => {
        void run();
      });
  });
}
