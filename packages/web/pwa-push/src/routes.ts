/**
 * The plugin's HTTP face: the VAPID public key the page subscribes with, the
 * subscription registry, and the service worker itself.
 *
 * Every route passes the connection service's own request fence first, because
 * a subscription is a device credential: an untrusted caller able to register an
 * endpoint would receive this deployment's turn notifications. Delegating to
 * `connection.requestRejection` keeps one fence in the deployment instead of a
 * second copy that could drift from it.
 * @module dsh-pwa-push/routes
 */

import { readFile } from "node:fs/promises";
import type { PwaPushSettings } from "./config.ts";
import type { ApiRequest, ApiResponse, ConnectionService, WebServerService } from "./shims.d.ts";
import type { StoredSubscription, SubscriptionStore } from "./store.ts";
import { readJsonBody, writeError, writeJson } from "./wire.ts";

/** What the routes need from the plugin. */
export interface PushRoutesDeps {
  settings: PwaPushSettings;
  store: SubscriptionStore;
  /** Answer the VAPID public key (generating the pair on first call). */
  publicKey: () => Promise<string>;
  /** The packaged service worker source, read once at startup. */
  workerSource: string;
  /** This package's name, reported by the version route. */
  pluginName: string;
  /** This package's version, reported by the version route. */
  pluginVersion: string;
}

/** The services the routes need to mount and to fence requests. */
export interface PushRouteContext {
  webServer?: WebServerService;
  connection?: ConnectionService;
}

/**
 * Parse a subscription body into a stored record.
 * @param body - the parsed JSON body.
 * @param userAgent - the requesting page's user agent, kept for bookkeeping.
 * @returns the record, or an error message when the body is not a subscription.
 */
export function parseSubscription(
  body: unknown,
  userAgent: string | undefined,
): StoredSubscription | string {
  if (typeof body !== "object" || body === null) return "body must be a subscription object";
  const endpoint = (body as { endpoint?: unknown }).endpoint;
  if (typeof endpoint !== "string" || endpoint === "") return "endpoint must be a non-empty string";
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "endpoint must be an absolute URL";
  }
  if (parsed.protocol !== "https:") return "endpoint must be an https URL";
  const keys = (body as { keys?: unknown }).keys;
  if (typeof keys !== "object" || keys === null) return "keys must be an object";
  const p256dh = (keys as { p256dh?: unknown }).p256dh;
  const auth = (keys as { auth?: unknown }).auth;
  if (typeof p256dh !== "string" || p256dh === "") return "keys.p256dh must be a non-empty string";
  if (typeof auth !== "string" || auth === "") return "keys.auth must be a non-empty string";
  return {
    endpoint,
    keys: { p256dh, auth },
    createdAt: Date.now(),
    ...(userAgent === undefined ? {} : { userAgent }),
  };
}

/**
 * Register every route this plugin owns.
 * @param ctx - the injected web context (webServer plus the connection fence).
 * @param deps - store, settings, and the packaged worker source.
 * @returns a disposer removing all registrations.
 */
export function registerPushRoutes(ctx: PushRouteContext, deps: PushRoutesDeps): () => void {
  const server = ctx.webServer;
  const connection = ctx.connection;
  if (server === undefined || connection === undefined) return () => {};
  const disposers: Array<() => void> = [];
  const fenced = (handle: (req: ApiRequest, res: ApiResponse) => Promise<void> | void) => {
    return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
      const rejection = connection.requestRejection(req);
      if (rejection !== undefined) {
        writeJson(res, rejection, {
          error: rejection === 403 ? "untrusted browser origin" : "not authenticated",
        });
        return;
      }
      await handle(req, res);
    };
  };
  const { apiPrefix } = deps.settings;

  disposers.push(
    server.register({
      kind: "exact",
      path: `${apiPrefix}/version`,
      handler: fenced((req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        writeJson(res, 200, { plugin: deps.pluginName, version: deps.pluginVersion });
      }),
    }),
  );

  disposers.push(
    server.register({
      kind: "exact",
      path: `${apiPrefix}/vapid`,
      handler: fenced(async (req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          writeJson(res, 200, { publicKey: await deps.publicKey() });
        } catch (error) {
          writeError(res, 500, error);
        }
      }),
    }),
  );

  disposers.push(
    server.register({
      kind: "exact",
      path: `${apiPrefix}/subscriptions`,
      handler: fenced(async (req, res) => {
        if (req.method === "GET") {
          try {
            const subscriptions = await deps.store.list();
            writeJson(res, 200, {
              count: subscriptions.length,
              endpoints: subscriptions.map((entry) => entry.endpoint),
            });
          } catch (error) {
            writeError(res, 500, error);
          }
          return;
        }
        if (req.method === "POST") {
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch (error) {
            writeError(res, 400, error);
            return;
          }
          const agent = req.headers["user-agent"];
          const record = parseSubscription(body, typeof agent === "string" ? agent : undefined);
          if (typeof record === "string") {
            writeJson(res, 400, { error: record });
            return;
          }
          try {
            const subscriptions = await deps.store.upsert(record, deps.settings.maxSubscriptions);
            writeJson(res, 200, { count: subscriptions.length });
          } catch (error) {
            writeError(res, 500, error);
          }
          return;
        }
        if (req.method === "DELETE") {
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch (error) {
            writeError(res, 400, error);
            return;
          }
          const endpoint =
            typeof body === "object" && body !== null
              ? (body as { endpoint?: unknown }).endpoint
              : undefined;
          if (typeof endpoint !== "string" || endpoint === "") {
            writeJson(res, 400, { error: "endpoint must be a non-empty string" });
            return;
          }
          try {
            const subscriptions = await deps.store.remove(endpoint);
            writeJson(res, 200, { count: subscriptions.length });
          } catch (error) {
            writeError(res, 500, error);
          }
          return;
        }
        writeJson(res, 405, { error: "method not allowed" });
      }),
    }),
  );

  disposers.push(
    server.register({
      kind: "exact",
      path: deps.settings.workerPath,
      handler: fenced((req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "service-worker-allowed": "/",
        });
        res.end(deps.workerSource);
      }),
    }),
  );

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}

/**
 * Read the packaged service worker source from beside the built module.
 * @param moduleUrl - `import.meta.url` of the built `lib/index.js`.
 * @returns the worker source text.
 */
export async function readWorkerSource(moduleUrl: string | URL): Promise<string> {
  return readFile(new URL("./sw.js", moduleUrl), "utf8");
}
