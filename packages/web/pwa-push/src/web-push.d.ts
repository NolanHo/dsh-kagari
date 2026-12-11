/**
 * The slice of `web-push` this plugin calls. The package ships ESM without
 * declarations, so the surface is declared here rather than pulling a CJS-shaped
 * `@types` package that would describe a default export the runtime does not
 * have.
 */
declare module "web-push" {
  import type { Agent as HttpsAgent } from "node:https";

  /** A VAPID key pair as base64url strings. */
  export interface VapidKeys {
    publicKey: string;
    privateKey: string;
  }

  /** One browser subscription's addressing and key material. */
  export interface PushSubscriptionLike {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }

  /** Per-message delivery options. */
  export interface RequestOptions {
    vapidDetails?: { subject: string; publicKey: string; privateKey: string };
    TTL?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    contentEncoding?: "aes128gcm" | "aesgcm";
    timeout?: number;
    agent?: HttpsAgent;
  }

  /** The push service's answer. */
  export interface SendResult {
    statusCode: number;
    body: string;
    headers: Record<string, string>;
  }

  /** Mint a new VAPID key pair. */
  export function generateVAPIDKeys(): VapidKeys;

  /** Encrypt and deliver one message; rejects with a `WebPushError` on a non-2xx answer. */
  export function sendNotification(
    subscription: PushSubscriptionLike,
    payload?: string | Buffer | null,
    options?: RequestOptions,
  ): Promise<SendResult>;

  /** The rejection `sendNotification` produces, carrying the push service's status. */
  export class WebPushError extends Error {
    statusCode: number;
    body: string;
    endpoint: string;
    headers: Record<string, string>;
  }
}
