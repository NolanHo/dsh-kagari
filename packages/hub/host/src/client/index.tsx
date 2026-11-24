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
import type { Context } from "cordis";
import type { SessionListLike, SessionStatusLike } from "./attention.ts";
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
function HubIcon(props: { alerting?: number }): React.ReactElement {
  const alerting = props.alerting ?? 0;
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
          aria-label={`${alerting} 条待处理`}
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
  onOpen: (notice: HubNotice) => void;
  onDismiss: (id: string) => void;
}): React.ReactElement {
  const { notice, onOpen, onDismiss } = props;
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
        aria-label="关闭"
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
 * Whether a notice should be withheld because the human is already reading
 * that Session.
 *
 * The shell retains the Session the main view shows, so that retain count is
 * the only signal for "it is on screen right now". A notice with no Session (a
 * GitHub thread, an adapter entry) is never withheld.
 *
 * The seat hook is a stateful hook: it must be called the same number of times
 * on every render, so this asks the shell even for a notice that names no
 * Session and falls back to the empty identity (which is never retained). Call
 * this unconditionally from a component's top level, never behind a branch.
 * @param notice - the notice about to be shown.
 * @param retain - the shell's retain hook, or the no-retain fallback.
 * @returns true when the entry is settled instead of shown.
 */
export function noticeSuppressed(notice: HubNotice, retain: RetainHook): boolean {
  const sessionId = notice.sessionId ?? "";
  return retain(sessionId, (info) => sessionId !== "" && (info?.retainedBy?.mainView ?? 0) > 0);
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
  onOpen: (notice: HubNotice) => void;
  onDismiss: (id: string) => void;
}): React.ReactElement | null {
  const sessionId = props.notice.sessionId ?? "";
  const reading = noticeSuppressed(props.notice, props.retain);
  useEffect(() => {
    if (reading && sessionId !== "") void props.store.ackSession(sessionId);
  }, [reading, sessionId, props.store]);
  if (reading) return null;
  return <NoticeCard notice={props.notice} onOpen={props.onOpen} onDismiss={props.onDismiss} />;
}

/**
 * Mount the inbox into the client shell.
 * @param ctx - the client cordis context.
 */
export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContext;
  const store = new HubClientStore();
  const kinds = new HubKindRegistry();
  kinds.register("stock", { label: "股市", render: StockCard });
  store.connect();
  client.effect(
    () => () => {
      store.dispose();
    },
    "dsh-hub.client",
  );
  client.provide("hubKinds", kinds);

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
    return <HubIcon alerting={snapshot.alerting} />;
  }

  /** Push notices: the reach half of the notify policy. */
  function NoticeLayer(props: { retain?: RetainHook }): React.ReactElement | null {
    const snapshot = useSnapshot();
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
            onOpen={openNotice}
            onDismiss={dismissNotice}
          />
        ))}
      </div>
    );
  }

  client.slots.inject("main", () =>
    client.slots.register({ name: "main", key: PANEL_ID }, (props: MainSeatProps) => (
      <HubPanel
        store={store}
        kinds={kinds}
        openSession={openSession}
        {...(props?.useSessionStatus === undefined
          ? {}
          : { useSessionStatus: props.useSessionStatus })}
        {...(props?.useSessions === undefined ? {} : { useSessions: props.useSessions })}
      />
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
        label: () => "收件箱",
      },
      BadgedIcon,
    ),
  );
}

/** A stock entry's card: the payload is the adapter's own shape. */
function StockCard(props: {
  item: { title: string; payload?: unknown; body?: string };
  expanded: boolean;
  toggle: () => void;
}): React.ReactElement {
  const payload = props.item.payload;
  const price = isRecord(payload) && typeof payload.price === "number" ? payload.price : undefined;
  const change =
    isRecord(payload) && typeof payload.change === "number" ? payload.change : undefined;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <button
        style={{
          fontSize: 13,
          fontWeight: 500,
          background: "transparent",
          border: "none",
          color: "inherit",
          textAlign: "left",
          padding: 0,
          cursor: "pointer",
        }}
        onClick={props.toggle}
      >
        {props.item.title}
        {price === undefined ? null : (
          <span style={{ marginLeft: 8, fontVariantNumeric: "tabular-nums" }}>{price}</span>
        )}
        {change === undefined ? null : (
          <span
            style={{
              marginLeft: 6,
              fontSize: 12,
              color: change < 0 ? "var(--dsh-danger, #c2564b)" : "var(--dsh-success, #2f8f5b)",
            }}
          >
            {change > 0 ? "+" : ""}
            {change}%
          </span>
        )}
      </button>
      {props.expanded && props.item.body !== undefined ? (
        <p style={{ fontSize: 12, opacity: 0.8, margin: 0 }}>{props.item.body}</p>
      ) : null}
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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
