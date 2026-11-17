/**
 * The hub panel: the Session attention the shell already computes, then the
 * durable entries adapters deliver, then the archived tail. Every action here
 * either navigates or flips a durable status — the panel never settles an
 * approval or a question.
 *
 * @module dsh-hub/client/panel
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  attentionLabel,
  deriveAttention,
  type SessionListLike,
  type SessionStatusLike,
} from "./attention.ts";
import type { HubKindRegistry } from "./kinds.ts";
import type { HubClientStore, HubItem } from "./stream.ts";

/** One framework selector hook (structural subset of the shell's share). */
export type SessionSelectorHook<T> = (selector: (snapshot: T) => T) => T;

/** Props the panel receives from its host seat. */
export interface HubPanelProps {
  /** The mirrored store. */
  store: HubClientStore;
  /** Kind renderers contributed by other client plugins. */
  kinds: HubKindRegistry;
  /** Open the Session an entry points at. */
  openSession: (sessionId: string) => void;
  /** The shell's Session status hook; absent outside the web shell. */
  useSessionStatus?: SessionSelectorHook<ReadonlyMap<string, SessionStatusLike>>;
  /** The shell's Session list hook; absent outside the web shell. */
  useSessions?: SessionSelectorHook<SessionListLike>;
  /** The shell's retain-info hook: tells us which Session the main view holds. */
  useSessionRetainInfo?: (
    sessionId: string,
    selector: (info: RetainInfoLike | undefined) => boolean,
  ) => boolean;
}

/** The retain facts the shell publishes per Session (structural subset). */
export interface RetainInfoLike {
  readonly retainedBy?: { readonly mainView?: number };
}

const NO_STATUS: ReadonlyMap<string, SessionStatusLike> = new Map();
const NO_SESSIONS: SessionListLike = { ids: [], byId: {} };

/** Stub hook for a shell that does not provide the status share. */
function useNoStatus<ReadonlyMap>(): never {
  return NO_STATUS as never;
}

/** Stub hook for a shell that does not provide the list share. */
function useNoSessions<SessionListLike>(): never {
  return NO_SESSIONS as never;
}

/** Stub retain hook: a shell without the share never reports a visible Session. */
function useNoRetain(): boolean {
  return false;
}

const S = {
  page: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    padding: "16px 20px",
    gap: 12,
    overflow: "hidden",
  } as const,
  header: { display: "flex", alignItems: "baseline", gap: 10 } as const,
  title: { fontSize: 16, fontWeight: 600, margin: 0 } as const,
  meta: { fontSize: 12, opacity: 0.6 } as const,
  list: {
    flex: 1,
    minHeight: 0,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 8,
  } as const,
  section: { fontSize: 12, fontWeight: 600, opacity: 0.55, margin: "8px 0 2px" } as const,
  row: {
    display: "flex",
    alignItems: "flex-start",
    gap: 10,
    padding: "10px 12px",
    borderRadius: 10,
    border: "1px solid color-mix(in srgb, currentColor 12%, transparent)",
  } as const,
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 6, flex: "0 0 auto" } as const,
  body: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 } as const,
  rowTitle: {
    fontSize: 13,
    fontWeight: 500,
    lineHeight: 1.35,
    background: "transparent",
    border: "none",
    color: "inherit",
    textAlign: "left",
    padding: 0,
    cursor: "pointer",
  } as const,
  rowMeta: { fontSize: 11, opacity: 0.55, display: "flex", gap: 8 } as const,
  text: { fontSize: 12, whiteSpace: "pre-wrap", opacity: 0.8, margin: 0 } as const,
  actions: { display: "flex", gap: 6, flexWrap: "wrap" } as const,
  button: {
    fontSize: 11,
    padding: "3px 8px",
    borderRadius: 6,
    border: "1px solid color-mix(in srgb, currentColor 20%, transparent)",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
  } as const,
  tabs: {
    display: "flex",
    gap: 4,
    borderBottom: "1px solid color-mix(in srgb, currentColor 12%, transparent)",
    paddingBottom: 6,
  } as const,
  tab: {
    fontSize: 12,
    padding: "4px 10px",
    borderRadius: 6,
    border: "none",
    background: "transparent",
    color: "inherit",
    opacity: 0.55,
    cursor: "pointer",
  } as const,
  tabActive: {
    background: "color-mix(in srgb, currentColor 10%, transparent)",
    opacity: 1,
    fontWeight: 600,
  } as const,
  empty: { margin: "auto", textAlign: "center", opacity: 0.55, fontSize: 13 } as const,
  failure: { fontSize: 12, color: "var(--dsh-danger, #c2564b)" } as const,
} as const;

const SEVERITY_COLOR: Record<HubItem["severity"], string> = {
  info: "var(--dsh-accent, #5b8def)",
  warn: "var(--dsh-warning, #d6a03c)",
  error: "var(--dsh-danger, #c2564b)",
};

/**
 * Render the inbox.
 * @param props - the mirrored store, kind registry and shell hooks.
 * @returns the panel element.
 */
export function HubPanel(props: HubPanelProps): React.ReactElement {
  const { store, kinds } = props;
  const openSession = (sessionId: string): void => {
    // Settle first: navigation may throw for a Session the shell no longer
    // knows, and the acknowledgement must not depend on it succeeding.
    void store.ackSession(sessionId);
    try {
      props.openSession(sessionId);
    } catch {
      // A dead link leaves the acknowledgement in place; nothing else to do.
    }
  };
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const statusHook = props.useSessionStatus ?? useNoStatus;
  const sessionsHook = props.useSessions ?? useNoSessions;
  const retireHook = props.useSessionRetainInfo ?? useNoRetain;
  const statuses = statusHook((value) => value);
  const sessions = sessionsHook((value) => value);
  const attention = deriveAttention(statuses, sessions);
  const [tab, setTab] = useState<"unread" | "read" | "archived">("unread");
  const [expanded, setExpanded] = useState<string | undefined>(undefined);

  const { unread, read, archived } = useMemo(() => {
    const unreadItems: HubItem[] = [];
    const readItems: HubItem[] = [];
    const archivedItems: HubItem[] = [];
    for (const item of snapshot.items) {
      if (item.status === "archived") archivedItems.push(item);
      else if (item.status === "unread") unreadItems.push(item);
      else readItems.push(item);
    }
    return { unread: unreadItems, read: readItems, archived: archivedItems };
  }, [snapshot.items]);

  const total = attention.length + unread.length;
  const shown = tab === "unread" ? unread : tab === "read" ? read : archived;

  return (
    <div style={S.page}>
      <header style={S.header}>
        <h2 style={S.title}>收件箱</h2>
        <span style={S.meta}>
          {total} 条待处理 · {snapshot.unread} 条未读 · {snapshot.connected ? "实时" : "离线"}
        </span>
        {snapshot.error === undefined ? null : <span style={S.failure}>{snapshot.error}</span>}
      </header>

      <div style={S.list}>
        {total === 0 && snapshot.items.length === 0 ? (
          <div style={S.empty}>还没有条目。适配器投递后，这里会出现第一封。</div>
        ) : null}

        <div style={S.tabs}>
          {(
            [
              ["unread", `未读 ${String(attention.length + unread.length)}`],
              ["read", `已读 ${String(read.length)}`],
              ["archived", `归档 ${String(archived.length)}`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              style={tab === id ? { ...S.tab, ...S.tabActive } : S.tab}
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "unread" && attention.length > 0 ? (
          <div style={S.section}>会话 · {attention.length}</div>
        ) : null}
        {tab === "unread"
          ? attention.map((row) => (
              <SessionWatch
                key={`watch:${row.sessionId}`}
                sessionId={row.sessionId}
                store={store}
                useSessionRetainInfo={retireHook}
              />
            ))
          : null}
        {tab === "unread"
          ? attention.map((row) => (
              <div key={`attention:${row.sessionId}:${row.kind}`} style={S.row}>
                <span
                  style={{
                    ...S.dot,
                    background: row.completion
                      ? "var(--dsh-accent, #5b8def)"
                      : "var(--dsh-warning, #d6a03c)",
                  }}
                />
                <div style={S.body}>
                  <span style={S.rowTitle as object}>{row.title}</span>
                  <span style={S.rowMeta}>
                    <span>{attentionLabel(row.kind)}</span>
                    <span>会话</span>
                  </span>
                  <div style={S.actions}>
                    <button
                      style={S.button}
                      onClick={() => {
                        openSession(row.sessionId);
                      }}
                    >
                      打开会话
                    </button>
                  </div>
                </div>
              </div>
            ))
          : null}

        {tab !== "unread" && shown.length === 0 ? (
          <div style={S.empty}>{tab === "read" ? "还没有已读条目。" : "归档是空的。"}</div>
        ) : null}
        {shown.map((item) => renderRow(item))}
      </div>
    </div>
  );

  function renderRow(item: HubItem): React.ReactElement {
    const open = expanded === item.id;
    const Custom = kinds.renderer(item.kind);
    if (Custom !== undefined) {
      return (
        <div key={item.id} style={S.row}>
          <span style={{ ...S.dot, background: SEVERITY_COLOR[item.severity] }} />
          <div style={S.body}>
            <Custom
              item={item}
              expanded={open}
              toggle={() => setExpanded(open ? undefined : item.id)}
            />
            <span style={S.rowMeta}>
              <span>{item.source}</span>
              <span>{kinds.label(item.kind) ?? item.kind}</span>
              <span>{relative(item.createdAt)}</span>
              {item.status === "unread" ? <span>未读</span> : null}
            </span>
            {renderActions(item)}
          </div>
        </div>
      );
    }
    return (
      <div key={item.id} style={S.row}>
        <span style={{ ...S.dot, background: SEVERITY_COLOR[item.severity] }} />
        <div style={S.body}>
          <button style={S.rowTitle} onClick={() => setExpanded(open ? undefined : item.id)}>
            {item.title}
          </button>
          <span style={S.rowMeta}>
            <span>{item.source}</span>
            <span>{kinds.label(item.kind) ?? item.kind}</span>
            <span>{relative(item.createdAt)}</span>
            {item.status === "unread" ? <span>未读</span> : null}
          </span>
          {open && item.body !== undefined ? <p style={S.text}>{item.body}</p> : null}
          {open && item.payload !== undefined ? (
            <pre style={{ ...S.text, fontSize: 11 }}>{JSON.stringify(item.payload, null, 2)}</pre>
          ) : null}
          {renderActions(item)}
        </div>
      </div>
    );
  }

  function renderActions(item: HubItem): React.ReactElement {
    return (
      <div style={S.actions}>
        {item.link?.sessionId === undefined ? null : (
          <button
            style={S.button}
            onClick={() => {
              openSession(item.link?.sessionId ?? "");
            }}
          >
            打开会话
          </button>
        )}
        {item.link?.url === undefined ? null : (
          <a style={S.button} href={item.link.url} target="_blank" rel="noreferrer">
            打开链接
          </a>
        )}
        {item.status === "unread" ? (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "read");
            }}
          >
            标为已读
          </button>
        ) : null}
        {item.status === "archived" ? (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "read");
            }}
          >
            移出归档
          </button>
        ) : (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "archived");
            }}
          >
            归档
          </button>
        )}
      </div>
    );
  }
}

/**
 * The "opened but not typed" path: the shell retains the Session the main view
 * shows, so seeing it retained is the human acknowledging it — even when they
 * never send a message. Renders nothing.
 */
function SessionWatch(props: {
  sessionId: string;
  store: HubClientStore;
  useSessionRetainInfo: (
    sessionId: string,
    selector: (info: RetainInfoLike | undefined) => boolean,
  ) => boolean;
}): null {
  const visible = props.useSessionRetainInfo(
    props.sessionId,
    (info) => (info?.retainedBy?.mainView ?? 0) > 0,
  );
  useEffect(() => {
    if (visible) void props.store.ackSession(props.sessionId);
  }, [visible, props.sessionId, props.store]);
  return null;
}

function relative(timestamp: number): string {
  const delta = Date.now() - timestamp;
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;
  return `${Math.floor(delta / 86_400_000)} 天前`;
}
