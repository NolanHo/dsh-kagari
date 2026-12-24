/**
 * Web Push delivery: one encrypted, VAPID-signed message per registered
 * endpoint, with the push service's own "this endpoint is gone" answer mapped
 * to a registry removal instead of a retry loop.
 * @module dsh-pwa-push/push
 */

import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent as HttpsAgent } from "node:https";
import { isIPv4, isIPv6, type LookupFunction } from "node:net";
import { generateVAPIDKeys as mintVapidKeys, sendNotification } from "web-push";
import type { PushUrgency } from "./config.ts";
import { isBlockedIpAddress, isDisallowedEndpointHost } from "./routes.ts";
import type { StoredSubscription, VapidKeyPair } from "./store.ts";

/** What the service worker renders into a system notification. */
export interface PushMessage {
  /** Notification title (the OS shows this first). */
  title: string;
  /** Notification body: what happened, and where. */
  body: string;
  /** Path the click opens, relative to the origin. */
  url?: string;
  /** Target session id for direct navigation inside an open PWA window. */
  sessionId?: string;
  /** Collapse key: a later message with the same tag replaces the earlier one. */
  tag?: string;
  /** Monochrome transparent badge path (avoids white-square status bar blobs on Android). */
  badge?: string;
  /** Event timestamp in Unix milliseconds. */
  timestamp?: number;
  /** Hub entry kind (e.g. `session.completed`, `session.error`, `session.approval`). */
  kind?: string;
  /** Whether replacing an existing tag should alert the user again. */
  renotify?: boolean;
}

/** The delivery outcome the sender distinguishes. */
export type PushOutcome =
  /** The push service accepted the message for delivery. */
  | "sent"
  /** The endpoint no longer exists (404/410): the subscription must be dropped. */
  | "gone"
  /** A transient or configuration failure; the subscription stays. */
  | "failed";

/** Default outbound HTTP timeout for Web Push delivery (ms). */
export const DEFAULT_PUSH_TIMEOUT_MS = 10_000;

/** DNS lookup implementation returning every address record for a hostname. */
export type EndpointLookup = (
  hostname: string,
  options: { readonly all: true },
) => Promise<readonly LookupAddress[]>;

/** Validated push endpoint hostname and pinned public IP addresses. */
export interface ValidatedEndpoint {
  readonly hostname: string;
  readonly addresses: readonly LookupAddress[];
}

/** Delivery parameters that do not vary per message. */
export interface PushDeliveryOptions {
  /** VAPID `sub` claim. */
  subject: string;
  /** Keep an undelivered message this long, in seconds. */
  ttlSeconds: number;
  /** Delivery urgency. */
  urgency: PushUrgency;
  /** Outbound HTTP timeout in milliseconds; defaults to {@link DEFAULT_PUSH_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Optional DNS resolver override (defaults to `node:dns/promises` `lookup`). */
  lookup?: EndpointLookup;
}

/**
 * Resolve and validate a push endpoint before opening an outbound connection,
 * rejecting non-HTTPS URLs, blocked hostnames, and DNS answers pointing to
 * private, loopback, link-local, metadata, or reserved CIDR ranges.
 * @param endpoint - stored push subscription URL.
 * @param lookup - DNS resolver returning all A/AAAA records.
 * @returns the normalized hostname and validated public IP addresses to pin.
 */
export async function assertPublicEndpoint(
  endpoint: string,
  lookup: EndpointLookup = dnsLookup,
): Promise<ValidatedEndpoint> {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("push endpoint must be an absolute URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("push endpoint must be an https URL");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("push endpoint must not contain credentials");
  }
  if (isDisallowedEndpointHost(parsed.hostname)) {
    throw new Error(`push endpoint host is not allowed: ${parsed.hostname}`);
  }
  const rawHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  const host = rawHost.toLowerCase().replace(/\.+$/, "");
  if (isIPv4(host) || isIPv6(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error(`push endpoint resolved to disallowed address: ${host}`);
    }
    return {
      hostname: host,
      addresses: [{ address: host, family: isIPv6(host) ? 6 : 4 }],
    };
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0) {
    throw new Error(`push endpoint DNS lookup returned no addresses for ${host}`);
  }
  const addresses: LookupAddress[] = [];
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error(`push endpoint ${host} resolved to disallowed address: ${record.address}`);
    }
    addresses.push({ address: record.address, family: record.family });
  }
  return { hostname: host, addresses };
}

/**
 * Build a single-use `https.Agent` whose `lookup` returns only the already-validated
 * IP addresses for `expectedHost`, preventing DNS-rebinding TOCTOU between validation
 * and socket connection while preserving TLS SNI and the HTTP `Host` header.
 */
function createPinnedAgent(expectedHost: string, addresses: readonly LookupAddress[]): HttpsAgent {
  const pinnedLookup: LookupFunction = (hostname, options, callback) => {
    const unbracketed =
      hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    const normalized = unbracketed.toLowerCase().replace(/\.+$/, "");
    if (normalized !== expectedHost) {
      const error: NodeJS.ErrnoException = new Error(
        `push agent refused lookup for unexpected host: ${hostname}`,
      );
      error.code = "ENOTFOUND";
      callback(error, options.all === true ? [] : "", 4);
      return;
    }
    const matched =
      options.family === 4 || options.family === 6
        ? addresses.filter((entry) => entry.family === options.family)
        : addresses;
    const first = matched[0];
    if (first === undefined) {
      const error: NodeJS.ErrnoException = new Error(
        `no pinned address for ${hostname} (family ${String(options.family)})`,
      );
      error.code = "ENOTFOUND";
      callback(error, options.all === true ? [] : "", 4);
      return;
    }
    if (options.all === true) {
      callback(
        null,
        matched.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    callback(null, first.address, first.family);
  };

  return new HttpsAgent({
    keepAlive: false,
    lookup: pinnedLookup,
  });
}

/**
 * Generate a VAPID key pair (base64url, P-256).
 * @returns the pair to persist.
 */
export function generateVapidKeys(): VapidKeyPair {
  const { publicKey, privateKey } = mintVapidKeys();
  return { publicKey, privateKey };
}

/** Sends Web Push messages with one fixed VAPID identity. */
export class PushSender {
  /**
   * @param keys - the deployment's VAPID pair.
   * @param options - delivery parameters shared by every message.
   */
  constructor(
    private readonly keys: VapidKeyPair,
    private readonly options: PushDeliveryOptions,
  ) {}

  /**
   * Deliver one message to one endpoint.
   * @param subscription - the stored endpoint.
   * @param message - the notification the service worker renders.
   * @returns the delivery outcome.
   */
  async send(subscription: StoredSubscription, message: PushMessage): Promise<PushOutcome> {
    const validated = await assertPublicEndpoint(subscription.endpoint, this.options.lookup);
    const agent = createPinnedAgent(validated.hostname, validated.addresses);
    try {
      await sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        JSON.stringify(message),
        {
          vapidDetails: {
            subject: this.options.subject,
            publicKey: this.keys.publicKey,
            privateKey: this.keys.privateKey,
          },
          TTL: this.options.ttlSeconds,
          urgency: this.options.urgency,
          timeout: this.options.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS,
          agent,
        },
      );
      return "sent";
    } catch (error) {
      const status = statusOf(error);
      if (status === 404 || status === 410) return "gone";
      const body =
        typeof error === "object" && error !== null && "body" in error
          ? String((error as { body?: unknown }).body)
          : "";
      throw new Error(
        `push service answered ${status ?? "no status"}${body === "" ? "" : `: ${body.slice(0, 200)}`}`,
        { cause: error },
      );
    } finally {
      agent.destroy();
    }
  }
}

/**
 * Read the push service's HTTP status out of a web-push rejection.
 * @param error - the caught value.
 * @returns the status code, or undefined when the failure was not an HTTP answer.
 */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { statusCode?: unknown }).statusCode;
  return typeof status === "number" ? status : undefined;
}
