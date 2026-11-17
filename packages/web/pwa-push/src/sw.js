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
  const title = typeof payload.title === "string" ? payload.title : "DeepSeek Harness";
  const options = {
    body: typeof payload.body === "string" ? payload.body : "",
    icon: ICON,
    badge: ICON,
    tag: typeof payload.tag === "string" ? payload.tag : undefined,
    renotify: false,
    data: { url: typeof payload.url === "string" ? payload.url : "/" },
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
  const target =
    event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin)) {
          await client.focus();
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
