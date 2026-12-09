/**
 * Web Push delivery: one encrypted, VAPID-signed message per registered
 * endpoint, with the push service's own "this endpoint is gone" answer mapped
 * to a registry removal instead of a retry loop.
 * @module dsh-pwa-push/push
 */

import { generateVAPIDKeys as mintVapidKeys, sendNotification } from "web-push";
import type { PushUrgency } from "./config.ts";
import type { StoredSubscription, VapidKeyPair } from "./store.ts";

/** What the service worker renders into a system notification. */
export interface PushMessage {
  /** Notification title (the OS shows this first). */
  title: string;
  /** Notification body: what happened, and where. */
  body: string;
  /** Path the click opens, relative to the origin. */
  url?: string;
  /** Collapse key: a later message with the same tag replaces the earlier one. */
  tag?: string;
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
