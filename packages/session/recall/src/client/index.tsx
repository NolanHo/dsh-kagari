/**
 * dsh-session-recall browser half. It contributes the third `conversation.view`
 * tab — "Analysis" — and nothing else: no host service, no route, no storage.
 * All data comes from the Session binding the shell already maintains, all
 * collaboration goes through cordis services (`slots`, `sessions`, `locale`),
 * and the client bundle value-imports nothing outside the platform module
 * table.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {
  RecallBinding,
  RecallEventSource,
  RecallInjected,
  RecallTranslate,
  RecallWindow,
} from "./shell.ts";
import { en, NS, zh } from "./locales.ts";
import { RecallView } from "./RecallView.tsx";
import { ensureRecallStyles } from "./styles.ts";

/** Required client services: the view slot, Session windows, and dictionaries. */
export const inject = ["slots", "sessions", "locale"] as const;

/** Tab order: chat is 0 and trajectory is 10. */
const VIEW_ORDER = 20;

/** Stable empty window used while a Session binding is unavailable. */
const EMPTY_WINDOW: RecallWindow = { entries: [], hasMore: false, revision: 0 };

/** Static tab label used when the locale seat itself throws. */
const FALLBACK_LABEL = "Analysis";

/**
 * Build the window source for one view occurrence. A missing binding is a
 * normal state (the generation is not retained yet): the source answers with
 * an empty window instead of throwing, and re-resolves on every read so the
 * view recovers as soon as the binding exists.
 * @param ctx - client root context.
 * @param sessionId - Session identity from the slot's scope props.
 * @returns a stable observable source over the Session event window.
 */
function createEventSource(ctx: Context, sessionId: string): RecallEventSource {
  const resolve = (): RecallBinding | undefined => {
    try {
      return ctx.sessions.binding(sessionId);
    } catch (error) {
      console.warn("[dsh-session-recall] session binding lookup failed:", error);
      return undefined;
    }
  };
  return {
    getSnapshot: () => {
      try {
        return resolve()?.eventSource.getSnapshot() ?? EMPTY_WINDOW;
      } catch (error) {
        console.warn("[dsh-session-recall] event window read failed:", error);
        return EMPTY_WINDOW;
      }
    },
    subscribe: (listener) => {
      let current: { source: unknown; unsubscribe: () => void } | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const attach = (): boolean => {
        try {
          const binding = resolve();
          if (binding === undefined) return false;
          if (current?.source === binding.eventSource) return true;
          current?.unsubscribe();
          current = {
            source: binding.eventSource,
            unsubscribe: binding.eventSource.subscribe(listener),
          };
          return true;
        } catch (error) {
          console.warn("[dsh-session-recall] event window subscription failed:", error);
          return false;
        }
      };
      // Timers are absent in a bare harness; the view then keeps its empty
      // window instead of failing to subscribe at all.
      const canPoll = typeof setInterval === "function" && typeof clearInterval === "function";
      if (!attach() && canPoll) {
        // The binding can arrive after the view mounts; a no-op subscription
        // would then never deliver a single update.
        poll = setInterval(() => {
          if (!attach()) return;
          if (poll !== undefined) clearInterval(poll);
          poll = undefined;
          if (giveUp !== undefined) clearTimeout(giveUp);
          listener();
        }, 250);
        giveUp = setTimeout(() => {
          if (poll !== undefined) clearInterval(poll);
          poll = undefined;
        }, 120_000);
      }
      return () => {
        if (poll !== undefined) clearInterval(poll);
        if (giveUp !== undefined) clearTimeout(giveUp);
        current?.unsubscribe();
      };
    },
  };
}

/**
 * Page history backwards once, degrading quietly: the view keeps whatever
 * window it already shows when the host refuses or the transport fails.
 * @param ctx - client root context.
 * @param sessionId - Session identity from the slot's scope props.
 * @returns the button action.
 */
function loadOlder(ctx: Context, sessionId: string): () => Promise<void> {
  return async (): Promise<void> => {
    try {
      const binding = ctx.sessions.binding(sessionId);
      if (binding === undefined) return;
      await binding.session.loadOlder();
    } catch (error) {
      // History paging is optional; the view keeps its current window and the
      // action always resolves so callers cannot leak an unhandled rejection.
      console.warn("[dsh-session-recall] loading earlier history failed:", error);
    }
  };
}

/**
 * Jump loader: one call pages history back to `seq` and publishes every page
 * together, so a burst costs one call from the view instead of one per page.
 * @param ctx - client root context.
 * @param sessionId - Session identity from the slot's scope props.
 * @returns the jump action.
 */
function loadThrough(ctx: Context, sessionId: string): (seq: number) => Promise<void> {
  return async (seq: number): Promise<void> => {
    try {
      const binding = ctx.sessions.binding(sessionId);
      if (binding === undefined) return;
      await binding.session.loadThrough(seq);
    } catch (error) {
      console.warn("[dsh-session-recall] loading history through seq failed:", error);
    }
  };
}

/**
 * Bind this plugin's translate namespace, falling back to the raw key so a
 * broken locale service can never make apply throw.
 * @param ctx - client root context.
 * @returns the namespace-bound translate.
 */
function bindTranslate(ctx: Context): RecallTranslate {
  try {
    return ctx.locale.bind(NS);
  } catch (error) {
    console.error("[dsh-session-recall] locale binding failed:", error);
    return (key) => key;
  }
}

/**
 * Client plugin body: install styles, register the dictionaries, and add the
 * Analysis tab. Registration rides the slot service's effect wrapper, so
 * unloading the plugin removes the tab.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  if (typeof document !== "undefined") {
    try {
      ensureRecallStyles(document);
    } catch (error) {
      console.error("[dsh-session-recall] style injection failed:", error);
    }
  }
  try {
    ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-session-recall: dictionaries");
  } catch (error) {
    console.error("[dsh-session-recall] locale registration failed:", error);
  }
  const t = bindTranslate(ctx);
  try {
    ctx.slots.inject("conversation.view", () =>
      ctx.slots.register(
        {
          name: "conversation.view",
          id: "recall",
          order: VIEW_ORDER,
          locale: NS,
          // Registration-time text reads through the bound translate as a thunk, so
          // the tab follows the active locale without re-registration; a throwing
          // seat degrades to the static label instead of failing the slot roster.
          label: () => {
            try {
              return t("viewRecall");
            } catch (error) {
              console.warn("[dsh-session-recall] tab label translation failed:", error);
              return FALLBACK_LABEL;
            }
          },
          inject: (sessionId: string): RecallInjected => {
            const source = createEventSource(ctx, sessionId);
            return {
              hooks: { recall: source },
              readRecall: () => source.getSnapshot(),
              loadOlder: loadOlder(ctx, sessionId),
              loadThrough: loadThrough(ctx, sessionId),
            };
          },
        },
        RecallView,
      ),
    );
  } catch (error) {
    console.error("[dsh-session-recall] view registration failed:", error);
  }
}
