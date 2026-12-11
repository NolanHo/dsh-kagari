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
import { isIPv4, isIPv6 } from "node:net";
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

/** Maximum accepted length for a push subscription endpoint URL. */
const MAX_ENDPOINT_LENGTH = 2048;

/** Maximum accepted length for a recorded user-agent header. */
const MAX_USER_AGENT_LENGTH = 512;

/** Uncompressed P-256 public key byte length (0x04 || X(32) || Y(32)). */
const P256DH_BYTE_LENGTH = 65;

/** Web Push authentication secret length in bytes (RFC 8291). */
const AUTH_BYTE_LENGTH = 16;

function isBlockedIpv4Octets(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared/CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  if (!isIPv4(address)) return undefined;
  const [a, b, c, d] = address.split(".").map((n) => Number.parseInt(n, 10));
  if (a === undefined || b === undefined || c === undefined || d === undefined) return undefined;
  return [a, b, c, d];
}

function parseIpv6Groups(
  address: string,
): [number, number, number, number, number, number, number, number] | undefined {
  if (address.includes("%")) return undefined;
  const lower = address.toLowerCase();
  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (const [i, token] of tokens.entries()) {
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return undefined;
        const octets = parseIpv4Octets(token);
        if (octets === undefined) return undefined;
        const [o0, o1, o2, o3] = octets;
        groups.push((o0 << 8) | o1, (o2 << 8) | o3);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  let raw: number[] | undefined;
  const [leftRaw = "", rightRaw] = doubleColonParts;
  if (rightRaw === undefined) {
    raw = parseSide(leftRaw);
  } else {
    const left = parseSide(leftRaw);
    const right = parseSide(rightRaw);
    if (left === undefined || right === undefined) return undefined;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;
    raw = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  }
  if (raw === undefined || raw.length !== 8) return undefined;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = raw;
  if (
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g4 === undefined ||
    g5 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return undefined;
  }
  return [g0, g1, g2, g3, g4, g5, g6, g7];
}

function isBlockedIpv6(address: string): boolean {
  const groups = parseIpv6Groups(address);
  if (groups === undefined) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const allZeroPrefix5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix6 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // ::ffff:0:0/96 IPv4-mapped
  if (allZeroPrefix5 && g5 === 0xffff) {
    return isBlockedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return true;
  }
  // ::/96 deprecated IPv4-compatible
  if (allZeroPrefix6) {
    return isBlockedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  // 100::/64 discard-only prefix (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2002::/16 6to4 (RFC 3056)
  if (g0 === 0x2002) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Test whether a literal IPv4 or IPv6 address belongs to a non-public range
 * (loopback, private, link-local/metadata, CGNAT, multicast, or reserved).
 * @param address - literal IPv4 or IPv6 address (brackets allowed).
 * @returns true when the address is non-public or unparseable.
 */
export function isBlockedIpAddress(address: string): boolean {
  const unbracketed =
    address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const trimmed = unbracketed.trim();
  if (trimmed === "") return true;
  const ipv4Octets = parseIpv4Octets(trimmed);
  if (ipv4Octets !== undefined) {
    const [a, b, c, d] = ipv4Octets;
    return isBlockedIpv4Octets(a, b, c, d);
  }
  if (isIPv6(trimmed)) {
    return isBlockedIpv6(trimmed);
  }
  return true;
}

export function isDisallowedEndpointHost(rawHostname: string): boolean {
  const unbracketed =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
  const host = unbracketed.toLowerCase().replace(/\.+$/, "");
  if (host === "") return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "instance-data"
  ) {
    return true;
  }
  const ipv4Octets = parseIpv4Octets(host);
  if (ipv4Octets !== undefined) {
    const [a, b, c, d] = ipv4Octets;
    return isBlockedIpv4Octets(a, b, c, d);
  }
  if (isIPv6(host)) {
    return isBlockedIpv6(host);
  }
  return false;
}

function decodeBase64Strict(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  const hasUrlChars = value.includes("-") || value.includes("_");
  const hasStdChars = value.includes("+") || value.includes("/");
  if (hasUrlChars && hasStdChars) return undefined;
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length === 0 || unpadded.length % 4 === 1) return undefined;
  if (value.includes("=") && value.length % 4 !== 0) return undefined;
  const normalized = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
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
  if (userAgent !== undefined && userAgent.length > MAX_USER_AGENT_LENGTH) {
    return `userAgent exceeds ${MAX_USER_AGENT_LENGTH} characters`;
  }
  const endpoint = (body as { endpoint?: unknown }).endpoint;
  if (typeof endpoint !== "string" || endpoint === "") return "endpoint must be a non-empty string";
  if (endpoint.length > MAX_ENDPOINT_LENGTH) {
    return `endpoint exceeds ${MAX_ENDPOINT_LENGTH} characters`;
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "endpoint must be an absolute URL";
  }
  if (parsed.protocol !== "https:") return "endpoint must be an https URL";
  if (parsed.username !== "" || parsed.password !== "") {
    return "endpoint must not contain credentials";
  }
  if (isDisallowedEndpointHost(parsed.hostname)) {
    return "endpoint host is not allowed";
  }
  const keys = (body as { keys?: unknown }).keys;
  if (typeof keys !== "object" || keys === null) return "keys must be an object";
  const p256dh = (keys as { p256dh?: unknown }).p256dh;
  const auth = (keys as { auth?: unknown }).auth;
  if (typeof p256dh !== "string" || p256dh === "") return "keys.p256dh must be a non-empty string";
  if (typeof auth !== "string" || auth === "") return "keys.auth must be a non-empty string";
  const p256dhBytes = decodeBase64Strict(p256dh);
  if (
    p256dhBytes === undefined ||
    p256dhBytes.byteLength !== P256DH_BYTE_LENGTH ||
    p256dhBytes[0] !== 0x04
  ) {
    return "keys.p256dh must decode to a 65-byte uncompressed P-256 public key";
  }
  const authBytes = decodeBase64Strict(auth);
  if (authBytes === undefined || authBytes.byteLength !== AUTH_BYTE_LENGTH) {
    return "keys.auth must decode to a 16-byte authentication secret";
  }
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
