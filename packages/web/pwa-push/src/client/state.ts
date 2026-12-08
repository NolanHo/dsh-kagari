/**
 * The browser half's push state: whether this browser can subscribe, whether it
 * already has, and the two gestures that change that.
 *
 * Routes are document-relative literals (the shell's route-resolution rule
 * treats `plugins` as a mount-relative prefix), so a deployment that serves the
 * app under a path keeps working. A VAPID subscription is bound to the key that
 * created it, so `enable` always unsubscribes a stale endpoint before
 * subscribing against the host's current key.
 * @module dsh-pwa-push/client/state
 */

import type { SnapshotSourceLike } from "./services.ts";

/** The plugin's JSON routes, relative to the served document. */
const API = "plugins/dsh-pwa-push/api";

/** Where the host serves the service worker (origin-root path). */
const WORKER = "sw.js";

/** One observable slice the row renders. */
export interface PushState {
  /** What the row may offer right now. */
  readonly status:
    | "checking"
    | "unsupported"
    | "blocked"
    | "idle"
    | "working"
    | "subscribed"
    | "error";
  /** The active subscription endpoint, when one exists. */
  readonly endpoint?: string;
  /** The last failure's message, for the row's inline notice. */
  readonly error?: string;
  /** Which action produced `error`, so the row selects the matching copy. */
  readonly errorOp?: "enable" | "disable" | "refresh";
}

/** The push state source plus the actions the row's controls call. */
export interface PushStore extends SnapshotSourceLike<PushState> {
  /** Re-read the browser's registration and permission state. */
  refresh(): Promise<void>;
  /** Ask for permission and register this browser with the host (user gesture). */
  enable(): Promise<void>;
  /** Forget this browser on the host and in the push service. */
  disable(): Promise<void>;
}

/**
 * @returns whether this browser exposes the pieces Web Push needs.
 */
function supported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

/**
 * Decode a base64url VAPID key into the bytes `pushManager.subscribe` expects.
 * @param value - the host's base64url public key.
 * @returns the raw key bytes.
 */
function decodeKey(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  // Allocate over an explicit ArrayBuffer so the result is a `BufferSource`
  // that `applicationServerKey` accepts: TypeScript 5.9's DOM types reject a
  // `Uint8Array<ArrayBufferLike>` because it may be backed by a SharedArrayBuffer.
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

/**
 * Post one JSON body to a host route.
 * @param path - the route relative to the served document.
 * @param method - the HTTP method.
 * @param body - the JSON-serializable body, if any.
 * @returns the parsed response body.
 */
async function callHost<T>(
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: unknown,
): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${API}/${path}`, init);
  if (!response.ok) throw new Error(`host answered ${response.status}`);
  return (await response.json()) as T;
}

/**
 * Create the store the settings row reads.
 * @returns the state source and its actions.
 */
export function createPushStore(): PushStore {
  let state: PushState = { status: "checking" };
  const listeners = new Set<() => void>();

  const publish = (next: PushState): void => {
    state = next;
    for (const listener of listeners) listener();
  };

  /**
   * @returns the active registration, registering the worker if this browser has none.
   */
  const registration = async (): Promise<ServiceWorkerRegistration> => {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing !== undefined) {
      await navigator.serviceWorker.ready;
      return existing;
    }
    const created = await navigator.serviceWorker.register(WORKER, { scope: "./" });
    await navigator.serviceWorker.ready;
    return created;
  };

  const refresh = async (): Promise<void> => {
    if (!supported()) {
      publish({ status: "unsupported" });
      return;
    }
    try {
      const active = await registration();
      const subscription = await active.pushManager.getSubscription();
      if (subscription !== null) {
        publish({ status: "subscribed", endpoint: subscription.endpoint });
        return;
      }
      publish({ status: Notification.permission === "denied" ? "blocked" : "idle" });
    } catch (error) {
      publish({
        status: "error",
        errorOp: "refresh",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const enable = async (): Promise<void> => {
    if (!supported()) {
      publish({ status: "unsupported" });
      return;
    }
    publish({ status: "working" });
    try {
      // The permission prompt must ride the click that called this, so it is the
      // first thing after the state publish.
      const permission =
        Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      if (permission !== "granted") {
        publish({ status: "blocked" });
        return;
      }
      const active = await registration();
      const { publicKey } = await callHost<{ publicKey: string }>("vapid", "GET");
      // An endpoint is bound to the key that created it; a host that re-minted
      // its pair can only reach a subscription made against the current one.
      await (await active.pushManager.getSubscription())?.unsubscribe();
      const subscription = await active.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeKey(publicKey),
      });
      await callHost("subscriptions", "POST", subscription.toJSON());
      publish({ status: "subscribed", endpoint: subscription.endpoint });
    } catch (error) {
      publish({
        status: "error",
        errorOp: "enable",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const disable = async (): Promise<void> => {
    if (!supported()) {
      publish({ status: "unsupported" });
      return;
    }
    publish({ status: "working" });
    try {
      const active = await registration();
      const subscription = await active.pushManager.getSubscription();
      if (subscription !== null) {
        await callHost("subscriptions", "DELETE", { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
      publish({ status: "idle" });
    } catch (error) {
      publish({
        status: "error",
        errorOp: "disable",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    enable,
    disable,
  };
}
