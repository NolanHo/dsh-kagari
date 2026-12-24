/**
 * dsh-pwa-push host half: delivers a Web Push message to every registered
 * browser when an Agent turn ends, so the installed PWA can show a system
 * notification while the app is closed.
 *
 * Three parts, in the order they matter:
 *
 * 1. **Subscription registry** — routes under `apiPrefix` hand the page the
 *    VAPID public key, accept a `PushSubscription` JSON body, and delete one.
 *    State lives in the plugin's own directory (0600 files), and every route is
 *    fenced like the /api gateway.
 * 2. **Service worker** — served at the origin root (`/sw.js` by default) from
 *    the packaged source, so one worker's scope covers the shell; it renders the
 *    payload and focuses the app on a click.
 * 3. **Trigger** — `session/event` on the host's append feed: a `turn/end` whose
 *    reason is in `notifyOn` becomes one message per registered endpoint, built
 *    from the session's cwd and the reason. Endpoints answering 404/410 are
 *    removed as the push service reports them gone.
 *
 * The plugin never writes a session: it observes the append feed and its own
 * registry file.
 * @module dsh-pwa-push
 */

import type { Context } from "@deepseek-ai/cordis";
import type { PwaPushSettings } from "./config.ts";
import { PLUGIN_NAME, resolveSettings } from "./config.ts";
import { buildTurnEndMessage } from "./notify.ts";
import { generateVapidKeys, PushSender, type PushMessage, type PushOutcome } from "./push.ts";
import { readWorkerSource, registerPushRoutes } from "./routes.ts";
import type {
  LoggerLike,
  SessionEventLike,
  SessionLike,
  SessionTitleServiceLike,
} from "./shims.d.ts";
import { SubscriptionStore, VapidStore } from "./store.ts";

export { Config, PLUGIN_NAME, resolveSettings, type PwaPushSettings } from "./config.ts";
export { buildTurnEndMessage, readTurnEnd } from "./notify.ts";
export type { PushMessage, PushOutcome } from "./push.ts";

/** Cordis plugin name: the loader id, and every log line's prefix. */
export const name = PLUGIN_NAME;

/** This package's version, reported by the plugin's own version route. */
export const PLUGIN_VERSION = "0.3.0";

/**
 * Host-half entry point.
 * @param ctx - cordis host context.
 * @param config - the `pwa-push` profile row, if the deployment wrote one.
 */
export function apply(ctx: Context, config?: Partial<PwaPushSettings>): void {
  const settings = resolveSettings(config);
  const logger: LoggerLike = ctx.logger("pwa-push");
  const store = new SubscriptionStore(settings.stateDir);
  const vapid = new VapidStore(settings.stateDir);
  let sender: PushSender | undefined;
  let senderPromise: Promise<PushSender> | undefined;

  /**
   * Resolve the sender, minting the VAPID pair on first use.
   * Concurrent callers share one in-flight initialization.
   * @returns the sender for this deployment's identity.
   */
  const senderFor = async (): Promise<PushSender> => {
    if (sender !== undefined) return sender;
    if (senderPromise !== undefined) return senderPromise;
    const pending = (async (): Promise<PushSender> => {
      const keys = await vapid.ensure(generateVapidKeys);
      sender = new PushSender(keys, {
        subject: settings.subject,
        ttlSeconds: settings.ttlSeconds,
        urgency: settings.urgency,
        timeoutMs: settings.timeoutMs,
      });
      return sender;
    })();
    senderPromise = pending;
    try {
      return await pending;
    } finally {
      if (senderPromise === pending) senderPromise = undefined;
    }
  };

  /**
   * Deliver one message to every registered endpoint.
   * @param message - the notification to send.
   */
  const broadcast = async (message: PushMessage): Promise<void> => {
    const subscriptions = await store.list();
    if (subscriptions.length === 0) return;
    const active = await senderFor();
    const outcomes = await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          const outcome = await active.send(subscription, message);
          if (outcome === "sent") await store.markSent(subscription.endpoint);
          if (outcome === "gone") await store.remove(subscription.endpoint);
          return outcome;
        } catch (error) {
          logger.warn(
            "delivery failed for %s: %s",
            subscription.endpoint,
            error instanceof Error ? error.message : String(error),
          );
          return "failed" satisfies PushOutcome;
        }
      }),
    );
    logger.info(
      '"%s" → %d endpoint(s), %d delivered',
      message.title,
      subscriptions.length,
      outcomes.filter((outcome) => outcome === "sent").length,
    );
  };

  /**
   * The Session's own title, when the profile mounts the title service. Read
   * lazily: the service may compose after this plugin, and the fold is only
   * worth paying for a turn end that will actually notify.
   * @param session - the session whose title the headline carries.
   * @returns the title, or undefined when the deployment has none.
   */
  const titleOf = (session: SessionLike): string | undefined => {
    try {
      const titles = ctx.get("sessionTitle") as SessionTitleServiceLike | undefined;
      return titles?.get(session)?.title;
    } catch (error) {
      logger.warn(
        "title lookup failed: %s",
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  };

  // Delivery source: when the hub is composed, entries are the single truth —
  // the consumer pushes what the hub stored and skips anything already read
  // elsewhere. Without it, the Session feed stays the source (unchanged).
  let hubDelivery = false;
  interface HubItemLike {
    readonly id: string;
    readonly kind?: string;
    readonly title: string;
    readonly body?: string;
    readonly notify?: "push" | "badge" | "none";
    readonly status?: string;
    readonly updatedAt?: number;
    readonly link?: { readonly sessionId?: string; readonly url?: string };
  }
  interface HubChangeLike {
    readonly type: string;
    readonly item?: HubItemLike;
  }
  interface HubServiceLike {
    subscribe(listener: (change: HubChangeLike) => void): Promise<() => void>;
    /** Optional: a hub built before the re-check existed answers without it. */
    get?(ids: readonly string[]): Promise<readonly HubItemLike[]>;
  }
  const badgePath = `${settings.apiPrefix}/badge.png`;
  const hubItemToMessage = (item: HubItemLike): PushMessage => {
    const sessionId = item.link?.sessionId;
    const url =
      sessionId !== undefined && sessionId !== ""
        ? `/?dsh_session=${encodeURIComponent(sessionId)}`
        : (item.link?.url ?? "/");
    return {
      title: item.title,
      body: item.body ?? "",
      url,
      ...(sessionId === undefined || sessionId === "" ? {} : { sessionId }),
      tag: sessionId !== undefined && sessionId !== "" ? `dsh-${sessionId}` : item.id,
      badge: badgePath,
      timestamp: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
      ...(item.kind === undefined ? {} : { kind: item.kind }),
      renotify: true,
    };
  };
  ctx.inject(["hub"], (injected) => {
    const hub = injected.get("hub") as HubServiceLike | undefined;
    if (hub === undefined) return;
    injected.effect(() => {
      hubDelivery = true;
      let off: (() => void) | undefined;
      let disposed = false;
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      void hub
        .subscribe((change) => {
          if (disposed) return;
          // `update` matters too: a Session that finishes again refreshes its
          // entry (back to unread), and that refresh is what deserves a ring.
          if (change.type !== "item" && change.type !== "update") return;
          const item = change.item;
          if (item === undefined) return;
          if (item.notify !== "push") return;
          if (item.status !== undefined && item.status !== "unread") return;
          // Hold the entry long enough for the reader to acknowledge it. An
          // entry already read by then (the panel settles the Session the main
          // view holds) must not ring — one touch, one success.
          // A hub without `get` predates the re-check: push as before rather
          // than throwing on every entry.
          if (hub.get === undefined) {
            void broadcast(hubItemToMessage(item)).catch((error: unknown) => {
              logger.warn(
                "broadcast failed: %s",
                error instanceof Error ? error.message : String(error),
              );
            });
            return;
          }
          const prior = timers.get(item.id);
          if (prior !== undefined) clearTimeout(prior);
          const timer = setTimeout(() => {
            if (timers.get(item.id) === timer) timers.delete(item.id);
            if (disposed) return;
            void hub
              .get?.([item.id])
              .then(async (items) => {
                if (disposed) return;
                const fresh = items[0];
                if (fresh === undefined || fresh.notify !== "push") return;
                if (fresh.status !== undefined && fresh.status !== "unread") return;
                await broadcast(hubItemToMessage(fresh));
              })
              .catch((error: unknown) => {
                if (disposed) return;
                logger.warn(
                  "broadcast failed: %s",
                  error instanceof Error ? error.message : String(error),
                );
              });
          }, settings.delaySeconds * 1000);
          timer.unref?.();
          timers.set(item.id, timer);
        })
        .then((dispose) => {
          if (disposed) dispose();
          else off = dispose;
        })
        .catch((error: unknown) => {
          if (disposed) return;
          logger.warn(
            "hub subscription failed: %s",
            error instanceof Error ? error.message : String(error),
          );
        });
      return () => {
        disposed = true;
        hubDelivery = false;
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
        off?.();
      };
    }, "pwa-push.hub");
  });

  ctx.on("session/event", (session: SessionLike, event: SessionEventLike) => {
    if (hubDelivery) return;
    let message: PushMessage | undefined;
    try {
      message = buildTurnEndMessage(session, event, settings, titleOf);
    } catch (error) {
      logger.warn(
        "turn-end inspection failed: %s",
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if (message === undefined) return;
    // Fire-and-forget: the append feed is a post-commit observer, and a slow
    // push service must never hold a committed turn open.
    void broadcast(message).catch((error: unknown) => {
      logger.warn("broadcast failed: %s", error instanceof Error ? error.message : String(error));
    });
  });

  ctx.inject(["webServer"], (injected) => {
    let disposed = false;
    let disposeRoutes: (() => void) | undefined;
    injected.effect(
      () => () => {
        disposed = true;
        const unmount = disposeRoutes;
        disposeRoutes = undefined;
        unmount?.();
      },
      "pwa-push routes",
    );
    void readWorkerSource(import.meta.url)
      .then((source) => {
        if (disposed) return;
        const unmount = registerPushRoutes(injected, {
          settings,
          store,
          publicKey: async () => (await vapid.ensure(generateVapidKeys)).publicKey,
          workerSource: source,
          pluginName: PLUGIN_NAME,
          pluginVersion: PLUGIN_VERSION,
        });
        if (disposed) {
          unmount();
          return;
        }
        disposeRoutes = unmount;
        logger.info("serving %s and %s/subscriptions", settings.workerPath, settings.apiPrefix);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        logger.error(
          "cannot read the packaged service worker: %s",
          error instanceof Error ? error.message : String(error),
        );
      });
  });
}
