/**
 * dsh-pwa-push service worker: renders the host's Web Push payload as a system
 * notification and routes a click back into the installed app.
 *
 * Served by the host plugin at the origin-root path it is configured with, so
 * its default scope is "/" and one worker covers the whole shell. It
 * deliberately holds no state of its own: the payload carries everything it
 * renders, and a later message with the same tag replaces the earlier one.
 */

/** Fallback icon the shell ships at the origin root. */
const ICON = "/icon-192.png";
/** Dedicated monochrome transparent badge so Android does not render a solid white square. */
const DEFAULT_BADGE = "/plugins/dsh-pwa-push/api/badge.png";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data === null ? {} : event.data.json();
  } catch {
    payload = {};
  }
  const title =
    typeof payload.title === "string" && payload.title !== "" ? payload.title : "DeepSeek Harness";
  const kind = typeof payload.kind === "string" ? payload.kind : "";
  const sessionId =
    typeof payload.sessionId === "string" && payload.sessionId !== ""
      ? payload.sessionId
      : undefined;
  const tag = typeof payload.tag === "string" ? payload.tag : undefined;
  const options = {
    body: typeof payload.body === "string" ? payload.body : "",
    icon: ICON,
    badge:
      typeof payload.badge === "string" && payload.badge !== "" ? payload.badge : DEFAULT_BADGE,
    tag,
    renotify: typeof payload.renotify === "boolean" ? payload.renotify : tag !== undefined,
    timestamp: typeof payload.timestamp === "number" ? payload.timestamp : Date.now(),
    requireInteraction: kind === "session.approval" || kind === "session.error",
    data: {
      url: typeof payload.url === "string" ? payload.url : "/",
      ...(sessionId === undefined ? {} : { sessionId }),
    },
  };
  event.waitUntil(
    (async () => {
      // A focused, visible window already shows the turn's result; the OS banner
      // would only duplicate it.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const focused = windows.some(
        (client) => client.focused === true && client.visibilityState === "visible",
      );
      if (focused) return;
      await self.registration.showNotification(title, options);
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data =
    event.notification.data && typeof event.notification.data === "object"
      ? event.notification.data
      : {};
  const target = typeof data.url === "string" && data.url !== "" ? data.url : "/";
  const sessionId =
    typeof data.sessionId === "string" && data.sessionId !== "" ? data.sessionId : undefined;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin)) {
          await client.focus();
          if (sessionId !== undefined && typeof client.postMessage === "function") {
            client.postMessage({ type: "dsh-pwa-push/open-session", sessionId });
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
