/**
 * dsh-hub browser half: registers the inbox as a global main panel and adds
 * its sidebar row. The panel mirrors the host's durable list over SSE and
 * merges the shell's own Session attention; the row sits in
 * `sidebar.panellist` next to the shipped panels, so the shell's own
 * `selectPanel` handles navigation.
 *
 * `ctx.hubKinds` is this half's extension point: another client plugin
 * registers a renderer for its kind instead of the panel collapsing every
 * source into one generic row.
 *
 * @module dsh-hub/client
 */
import type { Context } from "cordis";
import type { SessionListLike, SessionStatusLike } from "./attention.ts";
import { HubKindRegistry } from "./kinds.ts";
import { HubPanel, type RetainInfoLike, type SessionSelectorHook } from "./panel.tsx";
import { SessionAckWatcher, type RetainHook, type SessionsHook } from "./watcher.tsx";
import { HubClientStore } from "./stream.ts";

/** Panel id; the sidebar row and the main seat share it. */
export const PANEL_ID = "hub";

/** Plugin identity for cordis rows. */
export const name = "dsh-hub-client";

/** Services the client shell must provide before this entry activates. */
export const inject = ["slots"];

/** Row order: after the plugin manager (0) and automation tasks (10). */
const ROW_ORDER = 20;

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

/** Framework props the main seat hands its occupant (structural subset). */
interface MainSeatProps {
  useSessionStatus?: SessionSelectorHook<ReadonlyMap<string, SessionStatusLike>>;
  useSessions?: SessionSelectorHook<SessionListLike>;
  useSessionRetainInfo?: (
    sessionId: string,
    selector: (info: RetainInfoLike | undefined) => boolean,
  ) => boolean;
}

/** Overlay seat props: the shell hands the same global shares here. */
type OverlaySeatProps = MainSeatProps;

/** Sidebar glyph: a tray. */
function HubIcon(): React.ReactElement {
  return (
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
  kinds.register("stock", { label: "股市", render: StockCard });
  store.connect();
  client.effect(
    () => () => {
      store.dispose();
    },
    "dsh-hub.client",
  );
  client.provide("hubKinds", kinds);

  client.slots.inject("main", () =>
    client.slots.register({ name: "main", key: PANEL_ID }, (props: MainSeatProps) => (
      <HubPanel
        store={store}
        kinds={kinds}
        openSession={(sessionId) => {
          openSession(client, sessionId);
        }}
        {...(props?.useSessionStatus === undefined
          ? {}
          : { useSessionStatus: props.useSessionStatus })}
        {...(props?.useSessions === undefined ? {} : { useSessions: props.useSessions })}
        {...(props?.useSessionRetainInfo === undefined
          ? {}
          : { useSessionRetainInfo: props.useSessionRetainInfo })}
      />
    )),
  );

  // Mount point that exists whether or not the inbox panel is open: a Session
  // the main view holds settles its entries without the human typing.
  client.slots.inject("shell.overlay", () =>
    client.slots.register(
      { name: "shell.overlay", id: "hub.session-ack" },
      (props: OverlaySeatProps) =>
        props?.useSessions === undefined || props?.useSessionRetainInfo === undefined ? null : (
          <SessionAckWatcher
            store={store}
            useSessions={props.useSessions as SessionsHook}
            useSessionRetainInfo={props.useSessionRetainInfo as RetainHook}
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
        label: () => "收件箱",
      },
      HubIcon,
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
function openSession(ctx: ClientContext, sessionId: string): void {
  if (sessionId === "") return;
  const workspace = ctx.get("uiWorkspace") as { openSession?: (id: string) => unknown } | undefined;
  workspace?.openSession?.(sessionId);
}
