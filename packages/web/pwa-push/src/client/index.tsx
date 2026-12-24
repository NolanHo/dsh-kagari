/**
 * Browser half of dsh-pwa-push.
 *
 * Two contributions, both from one activation:
 *
 * 1. the service worker registration (and its first refresh), so a browser that
 *    enabled notifications in an earlier visit keeps receiving pushes;
 * 2. one row in Settings → General offering the two gestures that change the
 *    state — enabling asks for the notification permission, subscribes with the
 *    host's VAPID key, and posts the subscription back; disabling reverses it.
 *
 * The row is registered once; what it renders is decided per render from the
 * store, so a permission that changed elsewhere shows on the next render.
 * @module dsh-pwa-push/client
 */
import { LOCALE_NS, en, zh } from "./i18n.ts";
import { PushNotificationRow } from "./Row.tsx";
import type { PushRowFace } from "./Row.tsx";
import { createPushStore } from "./state.ts";
import type { PushClientContext } from "./services.ts";

/** The Settings seat a row contributes to. */
const SETTINGS_ROW_SLOT = "settings.general.item";

/** Cordis client services awaited before `apply` runs. */
export const inject = ["slots", "locale"] as const;

/**
 * Install the locale dictionaries, the worker registration, and the Settings row.
 * @param ctx - the client context carrying the injected services.
 */
export function apply(ctx: PushClientContext): void {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), "dsh-pwa-push: dictionaries");

  const store = createPushStore();

  const openSession = (sessionId: string): boolean => {
    if (sessionId === "") return false;
    const workspace = ctx.get?.("uiWorkspace") as
      | { openSession?: (id: string) => unknown }
      | undefined;
    if (workspace?.openSession === undefined) return false;
    workspace.openSession(sessionId);
    return true;
  };

  ctx.effect(() => {
    if (!("serviceWorker" in navigator)) {
      void store.refresh();
      return;
    }
    const onWorkerMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; sessionId?: unknown } | null;
      if (data?.type === "dsh-pwa-push/open-session" && typeof data.sessionId === "string") {
        openSession(data.sessionId);
      }
    };
    navigator.serviceWorker.addEventListener("message", onWorkerMessage);
    // Registering is not a permission prompt: doing it at activation keeps the
    // worker alive for a browser that enabled notifications in an earlier visit.
    void navigator.serviceWorker
      .register("sw.js", { scope: "./" })
      .then(() => store.refresh())
      .catch(() => {
        /* the row reports the failure when the user asks */
      });
    return () => {
      navigator.serviceWorker.removeEventListener("message", onWorkerMessage);
    };
  }, "dsh-pwa-push: service worker");

  ctx.effect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const targetSession = params.get("dsh_session");
    if (targetSession === null || targetSession === "") return;
    params.delete("dsh_session");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch === "" ? "" : `?${nextSearch}`}${window.location.hash}`;
    window.history.replaceState(null, "", nextUrl);
    if (openSession(targetSession)) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (openSession(targetSession) || attempts >= 25) {
        window.clearInterval(timer);
      }
    }, 200);
    return () => {
      window.clearInterval(timer);
    };
  }, "dsh-pwa-push: deep-link session");

  ctx.effect(
    () =>
      ctx.slots.inject(SETTINGS_ROW_SLOT, function* () {
        const face: PushRowFace & { hooks: { push: typeof store } } = {
          hooks: { push: store },
          enable: () => {
            void store.enable();
          },
          disable: () => {
            void store.disable();
          },
        };
        yield ctx.slots.register(
          {
            name: SETTINGS_ROW_SLOT,
            id: "dsh-pwa-push",
            order: 900,
            locale: LOCALE_NS,
            inject: () => ({ ...face }),
          },
          PushNotificationRow,
        );
      }),
    "dsh-pwa-push: settings row",
  );
}
