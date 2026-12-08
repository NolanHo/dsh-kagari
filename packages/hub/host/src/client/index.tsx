/**
 * dsh-hub browser half: registers the inbox as a global main panel, adds its
 * sidebar row, and gives the delivery policy a surface. The panel mirrors the
 * host's durable list over SSE and merges the shell's own Session attention;
 * the row sits in `sidebar.panellist` next to the shipped panels, so the
 * shell's own `selectPanel` handles navigation.
 *
 * Two surfaces read `notify`, so a producer's push/badge/none choice is real:
 * the sidebar row carries the unread count, and `notify: "push"` entries also
 * appear as a transient notice in `shell.overlay` — the frame-wide seat that
 * exists whether or not the inbox panel is open.
 *
 * `ctx.hubKinds` is this half's extension point: another client plugin
 * registers a renderer for its kind instead of the panel collapsing every
 * source into one generic row.
 *
 * @module dsh-hub/client
 */
import { useEffect, useSyncExternalStore } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionListLike, SessionStatusLike } from "./attention.ts";
import {
  LOCALE_NS,
  en,
  fallbackTranslate,
  zh,
  type HubTranslate,
  type LocaleServiceLike,
} from "./i18n.ts";
import { HubKindRegistry } from "./kinds.ts";
import { HubPanel, type SessionSelectorHook } from "./panel.tsx";
import { HubClientStore, type HubNotice, type HubSnapshot } from "./stream.ts";
import { SessionAckWatcher, type RetainHook, type SessionsHook } from "./watcher.tsx";

/** Panel id; the sidebar row and the main seat share it. */
export const PANEL_ID = "hub";

/** Plugin identity for cordis rows. */
export const name = "dsh-hub-client";

/** Services the client shell must provide before this entry activates. */
export const inject = ["slots"];

/** Row order: after the plugin manager (0) and automation tasks (10). */
const ROW_ORDER = 20;

/** How long one push notice stays on screen, in milliseconds. */
const NOTICE_TTL_MS = 8_000;

/** The slots face this plugin consumes (structural subset of the client runtime). */
interface ClientSlots {
  inject(name: string, register: () => unknown): unknown;
  register(options: Record<string, unknown>, component: unknown): () => void;
}

/** Structural view of the client context this plugin uses. */
interface ClientContext {
  slots: ClientSlots;
  effect(scope: () => (() => void) | void, label?: string): void;
  provide(name: string, value: unknown): void;
  get(name: string): unknown;
}

/** Framework hook props every global seat hands its occupant (structural subset). */
interface SeatHooks {
  useSessionStatus?: SessionSelectorHook<ReadonlyMap<string, SessionStatusLike>>;
  useSessions?: SessionSelectorHook<SessionListLike>;
}

/** Main-seat props: navigation and the live attention shares. */
type MainSeatProps = SeatHooks;

/** Overlay-seat props: the shell hands the same global shares here. */
interface OverlaySeatProps extends SeatHooks {
  useSessionRetainInfo?: RetainHook;
}

/** Sidebar glyph: a tray, with the unread count when there is one. */
function HubIcon(props: { alerting?: number; t?: HubTranslate }): React.ReactElement {
  const alerting = props.alerting ?? 0;
  const t = props.t ?? fallbackTranslate;
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 13h4l2 3h6l2-3h4" />
        <path d="M4 5h16l1 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5z" />
      </svg>
      {alerting === 0 ? null : (
        <span
          aria-label={t("pendingBadge", { count: alerting })}
          style={{
            position: "absolute",
            top: -4,
            right: -6,
            minWidth: 15,
            height: 15,
            padding: "0 3px",
            borderRadius: 8,
            background: "var(--dsh-danger, #c2564b)",
            color: "#fff",
            fontSize: 10,
            lineHeight: "15px",
            fontWeight: 600,
            textAlign: "center",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {alerting > 99 ? "99+" : alerting}
        </span>
      )}
    </span>
  );
}

/**
 * One transient notice for a `notify: "push"` entry. The overlay layer is
 * click-through, so the card opts back into pointer events.
 */
function NoticeCard(props: {
  notice: HubNotice;
  t: HubTranslate;
  onOpen: (notice: HubNotice) => void;
  onDismiss: (id: string) => void;
}): React.ReactElement {
  const { notice, t, onOpen, onDismiss } = props;
  useEffect(() => {
    const timer = setTimeout(() => {
      onDismiss(notice.id);
    }, NOTICE_TTL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [notice.id, onDismiss]);
  return (
    <div
      style={{
        pointerEvents: "auto",
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxWidth: 320,
        padding: "10px 12px",
        borderRadius: 10,
        // Same idiom as the panel: a translucent wash of the inherited text
        // colour, so the card follows the light and the dark theme.
        background: "color-mix(in srgb, currentColor 8%, transparent)",
        border: `1px solid ${
          notice.severity === "error"
            ? "var(--dsh-danger, #c2564b)"
            : "color-mix(in srgb, currentColor 18%, transparent)"
        }`,
        boxShadow: "0 8px 24px rgb(0 0 0 / 14%)",
        backdropFilter: "blur(8px)",
        fontSize: 12,
      }}
    >
      <button
        style={{
          flex: 1,
          minWidth: 0,
          textAlign: "left",
          background: "transparent",
          border: "none",
          color: "inherit",
          padding: 0,
          cursor: "pointer",
          fontSize: 12,
        }}
        onClick={() => {
          onOpen(notice);
        }}
      >
        {notice.title}
      </button>
      <button
        aria-label={t("close")}
        style={{
          background: "transparent",
          border: "none",
          color: "inherit",
          opacity: 0.6,
          cursor: "pointer",
          fontSize: 12,
          padding: 0,
        }}
        onClick={() => {
          onDismiss(notice.id);
        }}
      >
        ✕
      </button>
    </div>
  );
}

/** Fallback used when the seat does not publish retain information. */
const noRetain: RetainHook = () => false;

/**
 * Whether a notice should be withheld, given what the shell says about its
 * Session.
 *
 * Pure on purpose: the seat's retain hook is stateful and is called by the
 * component on a straight line, so hook order never depends on what a notice
 * happens to name. A notice with no Session (a GitHub thread, an adapter entry)
 * is never withheld.
 * @param notice - the notice about to be shown.
 * @param retained - whether the main view currently holds that Session.
 * @returns true when the entry is settled instead of shown.
 */
export function noticeWithheld(notice: HubNotice, retained: boolean): boolean {
  const sessionId = notice.sessionId ?? "";
  return sessionId !== "" && retained;
}

/**
 * One notice, unless the human is already reading that Session.
 *
 * A Session held by the main view is being read, so its entry is settled on
 * arrival instead of raising a card for content that is already on screen.
 */
function NoticeGate(props: {
  notice: HubNotice;
  store: HubClientStore;
  retain: RetainHook;
  t: HubTranslate;
  onOpen: (notice: HubNotice) => void;
  onDismiss: (id: string) => void;
}): React.ReactElement | null {
  const sessionId = props.notice.sessionId ?? "";
  // The seat hook is stateful: it is called on every render, on a straight
  // line, and its selector answers for the empty identity too.
  const retained = props.retain(sessionId, (info) => (info?.retainedBy?.mainView ?? 0) > 0);
  const reading = noticeWithheld(props.notice, retained);
  useEffect(() => {
    if (reading && sessionId !== "") void props.store.ackSession(sessionId);
  }, [reading, sessionId, props.store]);
  if (reading) return null;
  return (
    <NoticeCard
      notice={props.notice}
      t={props.t}
      onOpen={props.onOpen}
      onDismiss={props.onDismiss}
    />
  );
}

/**
 * Mount the inbox into the client shell.
 * @param ctx - the client cordis context.
 */
export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContext;
  const store = new HubClientStore();
  const kinds = new HubKindRegistry();
  store.connect();
  client.effect(
    () => () => {
      store.dispose();
    },
    "dsh-hub.client",
  );
  client.provide("hubKinds", kinds);

  // Register bilingual dictionaries when the shell's locale service is present;
  // fall back cleanly to document/browser locale otherwise.
  let boundTranslate: HubTranslate | undefined;
  let localeRevision = 0;
  const localeListeners = new Set<() => void>();
  const notifyLocale = (): void => {
    localeRevision += 1;
    for (const listener of localeListeners) listener();
  };
  const subscribeLocale = (listener: () => void): (() => void) => {
    localeListeners.add(listener);
    return () => {
      localeListeners.delete(listener);
    };
  };
  const getLocaleRevision = (): number => localeRevision;
  const translate: HubTranslate = (key, params) => {
    if (boundTranslate !== undefined) {
      const value = boundTranslate(key, params);
      if (value !== "" && value !== key) return value;
    }
    return fallbackTranslate(key, params);
  };
  const useLocaleRevision = (): number =>
    useSyncExternalStore(subscribeLocale, getLocaleRevision, getLocaleRevision);

  ctx.inject(["locale" as never], (lctx: Context) => {
    const locale = (lctx as unknown as ClientContext).get("locale") as
      | LocaleServiceLike
      | undefined;
    if (locale === undefined) return;
    lctx.effect(() => {
      const unregister = locale.register(LOCALE_NS, { zh, en });
      const unsubscribe = locale.subscribe?.(notifyLocale);
      const bound = locale.bind(LOCALE_NS) as HubTranslate;
      boundTranslate = bound;
      notifyLocale();
      return () => {
        unsubscribe?.();
        unregister();
        if (boundTranslate === bound) {
          boundTranslate = undefined;
          notifyLocale();
        }
      };
    }, "dsh-hub.locale");
  });

  /** Read the live snapshot from any surface that has the store in scope. */
  const useSnapshot = (): HubSnapshot =>
    useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const openSession = (sessionId: string): void => {
    openSessionThrough(client, sessionId);
  };

  // Stable identities: NoticeCard schedules its dismissal from these, and a
  // fresh closure per render would reset that timer on every store change.
  const dismissNotice = (id: string): void => {
    store.dismiss(id);
  };
  const openNotice = (notice: HubNotice): void => {
    if (notice.sessionId !== undefined) openSessionThrough(client, notice.sessionId);
    else if (notice.url !== undefined) window.open(notice.url, "_blank", "noreferrer");
    store.dismiss(notice.id);
  };

  /** Sidebar glyph with the unread count: the badge half of the notify policy. */
  function BadgedIcon(): React.ReactElement {
    const snapshot = useSnapshot();
    useLocaleRevision();
    return <HubIcon alerting={snapshot.alerting} t={translate} />;
  }

  /** Main panel subscribed to locale changes. */
  function LocalizedHubPanel(props: MainSeatProps): React.ReactElement {
    useLocaleRevision();
    return (
      <HubPanel
        store={store}
        kinds={kinds}
        openSession={openSession}
        t={translate}
        {...(props?.useSessionStatus === undefined
          ? {}
          : { useSessionStatus: props.useSessionStatus })}
        {...(props?.useSessions === undefined ? {} : { useSessions: props.useSessions })}
      />
    );
  }

  /** Push notices: the reach half of the notify policy. */
  function NoticeLayer(props: { retain?: RetainHook }): React.ReactElement | null {
    const snapshot = useSnapshot();
    useLocaleRevision();
    const retain = props?.retain ?? noRetain;
    if (snapshot.notices.length === 0) return null;
    return (
      <div
        style={{
          position: "fixed",
          right: 16,
          bottom: 16,
          display: "flex",
          flexDirection: "column",
          gap: 8,
          zIndex: 40,
          pointerEvents: "none",
        }}
      >
        {snapshot.notices.map((notice) => (
          <NoticeGate
            key={notice.id}
            notice={notice}
            store={store}
            retain={retain}
            t={translate}
            onOpen={openNotice}
            onDismiss={dismissNotice}
          />
        ))}
      </div>
    );
  }

  client.slots.inject("main", () =>
    client.slots.register({ name: "main", key: PANEL_ID }, (props: MainSeatProps) => (
      <LocalizedHubPanel {...props} />
    )),
  );

  // Mount points that exist whether or not the inbox panel is open: a Session
  // the main view holds settles its entries without the human typing, and a
  // pushed entry reaches the human wherever they are.
  client.slots.inject("shell.overlay", () =>
    client.slots.register(
      { name: "shell.overlay", id: "hub.session-ack" },
      (props: OverlaySeatProps) =>
        props?.useSessions === undefined || props?.useSessionRetainInfo === undefined ? null : (
          <SessionAckWatcher
            store={store}
            useSessions={props.useSessions as SessionsHook}
            useSessionRetainInfo={props.useSessionRetainInfo}
          />
        ),
    ),
  );

  client.slots.inject("shell.overlay", () =>
    client.slots.register(
      { name: "shell.overlay", id: "hub.notices" },
      (props: OverlaySeatProps) => (
        <NoticeLayer
          {...(props?.useSessionRetainInfo === undefined
            ? {}
            : { retain: props.useSessionRetainInfo })}
        />
      ),
    ),
  );

  client.slots.inject("sidebar.panellist", () =>
    client.slots.register(
      {
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: ROW_ORDER,
        // The label is projected once by the sidebar, so a count here would go
        // stale; the badge in the icon is the one live number.
        label: () => translate("inbox"),
      },
      BadgedIcon,
    ),
  );
}

/**
 * Navigate to a Session through the workspace service when the shell exposes
 * it; the hub only ever navigates, never settles anything.
 * @param ctx - the client context.
 * @param sessionId - the Session to open.
 */
function openSessionThrough(ctx: ClientContext, sessionId: string): void {
  if (sessionId === "") return;
  const workspace = ctx.get("uiWorkspace") as { openSession?: (id: string) => unknown } | undefined;
  workspace?.openSession?.(sessionId);
}
