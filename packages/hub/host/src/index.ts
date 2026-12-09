/**
 * dsh-hub host half: one durable, host-authoritative inbox for the things the
 * human must notice — session attention (read by the client from the native
 * projections), entries an adapter delivers (stock alerts, IM messages), and
 * anything a future source pushes through the same ingest contract.
 *
 * Wiring:
 * - `ctx.storageDomain` holds the entries, the idempotency receipts, and the
 *   sequence counter, so an entry survives a restart and every browser sees
 *   the same unread state.
 * - `ctx.webServer` mounts `/plugins/dsh-hub/api` (see routes.ts).
 * - `ctx.provide('hub')` lets an in-process producer deliver without HTTP.
 *
 * The plugin never writes to a session and never settles an approval or
 * question: the client half only navigates.
 *
 * @module dsh-hub
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { hubDomainSpec, type HubDomainHandle, type HubStorageDomain } from "./domain.ts";
import { API_PREFIX, createHubHandler } from "./routes.ts";
import { HUB_DEFAULT_RETENTION, HubStore, type HubRetention } from "./store.ts";
import type {
  HubChange,
  HubIngest,
  HubIngestResult,
  HubItem,
  HubQuery,
  HubStatus,
} from "./shared.ts";

/** Plugin identity for cordis rows. */
export const name = "dsh-hub";

/**
 * Interval of the retention sweep, in milliseconds. The startup sweep alone is
 * not enough: a host that stays up for weeks would never age an entry out.
 */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Deployment settings; every value has a documented default. */
export interface Config {
  /** Bearer token adapters present on `POST /ingest`. Falls back to `DSH_HUB_TOKEN`. */
  token?: string;
  /** Retention applied on write and at startup. */
  retention?: {
    /** Entries kept per `kind`; 0 disables the cap. */
    maxPerKind?: number;
    /** Days after which a non-unread entry is swept; 0 disables the sweep. */
    maxAgeDays?: number;
  };
}

/** Schemastery schema of {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  token: Schema.string()
    .role("secret")
    .description("Bearer token adapters present on POST /ingest; falls back to DSH_HUB_TOKEN."),
  retention: Schema.object({
    maxPerKind: Schema.natural()
      .default(HUB_DEFAULT_RETENTION.maxPerKind)
      .description("Entries kept per kind; 0 disables the cap."),
    maxAgeDays: Schema.natural()
      .default(HUB_DEFAULT_RETENTION.maxAgeDays)
      .description("Days after which a non-unread entry is swept; 0 disables the sweep."),
  }).default({
    maxPerKind: HUB_DEFAULT_RETENTION.maxPerKind,
    maxAgeDays: HUB_DEFAULT_RETENTION.maxAgeDays,
  }),
});

/** The service face this plugin provides as `ctx.hub`. */
export interface HubService {
  /** Store one entry; duplicates of `(source, externalId)` return the existing one. */
  push(input: HubIngest): Promise<HubIngestResult>;
  /** List entries, newest first. */
  list(query?: HubQuery): Promise<HubItem[]>;
  /** Read entries by identity (a delivery layer re-checks state before acting). */
  get(ids: readonly string[]): Promise<HubItem[]>;
  /** Move entries to a status. */
  mark(ids: readonly string[], status: HubStatus): Promise<number>;
  /** Observe durable changes; a delivery consumer uses this instead of watching Sessions. */
  subscribe(listener: (change: HubChange) => void): Promise<() => void>;
}

/** Structural view of the host webserver row this plugin registers into. */
interface HubWebServer {
  register(route: {
    kind: "prefix";
    path: string;
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  }): () => void;
}

/** Structural view of the host connection service fence. */
interface HubConnectionService {
  requestRejection(request: IncomingMessage): number | undefined;
}

/** Structural view of the host services this plugin injects. */
interface HubHostServices {
  storageDomain: HubStorageDomain;
  webServer: HubWebServer;
  connection: HubConnectionService;
  on(
    name: "session/event",
    listener: (session: HubSessionLike, event: HubSessionEventLike) => void,
  ): unknown;
}

/** The Session face the append feed exposes (structural subset). */
interface HubSessionLike {
  readonly id: string;
  readonly header?: { readonly origin?: "subagent" };
}

/** One appended Session event (structural subset). */
interface HubSessionEventLike {
  readonly type: string;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Provided by the web bundle; absent in headless profiles (loopback-only then). */
    readonly webStartup?: { readonly trustedHosts?: readonly string[] };
    /** The hub service this plugin provides. */
    readonly hub?: HubService;
  }
}

/**
 * Mount the hub.
 * @param ctx - the host cordis context.
 * @param config - deployment settings, validated and defaulted by the schema.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const retention: HubRetention = {
    maxPerKind: config.retention?.maxPerKind ?? HUB_DEFAULT_RETENTION.maxPerKind,
    maxAgeDays: config.retention?.maxAgeDays ?? HUB_DEFAULT_RETENTION.maxAgeDays,
  };
  const tokenOf = (): string | undefined => {
    const configured = config.token ?? process.env.DSH_HUB_TOKEN;
    const trimmed = configured?.trim();
    return trimmed === undefined || trimmed === "" ? undefined : trimmed;
  };

  // The store is the product; the HTTP surface is optional (a headless profile
  // has no webserver, and an in-process producer still deserves a hub).
  ctx.inject(["storageDomain"], (sctx: Context) => {
    const services = sctx as unknown as HubHostServices;
    let disposed = false;
    let openedDomain: HubDomainHandle | undefined;
    let openedStore: HubStore | undefined;
    sctx.effect(
      () => () => {
        disposed = true;
        if (openedStore !== undefined) {
          const toClose = openedStore;
          openedStore = undefined;
          openedDomain = undefined;
          void toClose.close().catch(() => {
            // Expected during plugin teardown if the store is already closing.
          });
        } else if (openedDomain !== undefined) {
          const toClose = openedDomain;
          openedDomain = undefined;
          void toClose.close().catch(() => {
            // Expected during plugin teardown if the domain is already closing.
          });
        }
      },
      "dsh-hub.domain",
    );
    const ready: Promise<HubStore> = (async () => {
      const domain = await services.storageDomain.open(hubDomainSpec);
      if (disposed) {
        await domain.close();
        throw new Error("dsh-hub disposed while opening storage domain");
      }
      openedDomain = domain;
      const store = await HubStore.open(domain, { retention });
      if (disposed) {
        openedDomain = undefined;
        await store.close();
        throw new Error("dsh-hub disposed while opening store");
      }
      openedStore = store;
      console.info("dsh-hub: domain open", { entries: store.size(), newestSeq: store.newestSeq });
      const swept = await store.sweep();
      if (!disposed && swept > 0) console.info(`dsh-hub: swept ${swept} expired entries`);
      return store;
    })();
    // A failed open must not take the host down; every route reports
    // `unavailable` instead until the domain is there.
    ready.catch((error) => {
      if (!disposed) console.warn("dsh-hub: store unavailable", error);
    });

    // Age entries out while the host runs, not only when it restarts.
    sctx.effect(() => {
      const timer = setInterval(() => {
        void ready
          .then(async (store) => {
            const removed = await store.sweep();
            if (removed > 0) console.info("dsh-hub: swept entries", { removed });
          })
          .catch(() => undefined);
      }, SWEEP_INTERVAL_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    }, "dsh-hub.retention");

    sctx.inject(["webServer", "connection"], (wctx: Context) => {
      const webServices = wctx as unknown as HubHostServices;
      const handler = createHubHandler({
        store: () => ready,
        token: tokenOf,
        requestRejection: (request) => webServices.connection.requestRejection(request),
      });
      wctx.effect(() => {
        const unregister = webServices.webServer.register({
          kind: "prefix",
          path: API_PREFIX,
          handler,
        });
        return () => {
          unregister();
          handler.closeStreams();
        };
      }, "dsh-hub.routes");
    });
    // Consumption path: a human message in the Session behind an entry means
    // the human is there, so the linked entries settle themselves. Subagent
    // children never drive this — the human only ever sees top-level Sessions.
    sctx.effect(() => {
      const listener = (session: HubSessionLike, event: HubSessionEventLike): void => {
        if (event.type !== "user/message") return;
        if (session.header?.origin === "subagent") return;
        void ready.then(async (store) => store.markBySession(session.id)).catch(() => undefined);
      };
      return services.on("session/event", listener) as () => void;
    }, "dsh-hub.consumption");
    sctx.provide("hub", {
      push: async (input: HubIngest) => (await ready).ingest(input),
      list: async (query: HubQuery = {}) => (await ready).list(query),
      get: async (ids: readonly string[]) => (await ready).getMany(ids),
      mark: async (ids: readonly string[], status: HubStatus) => (await ready).mark(ids, status),
      subscribe: async (listener: (change: HubChange) => void) => (await ready).subscribe(listener),
    } satisfies HubService);
  });
}
