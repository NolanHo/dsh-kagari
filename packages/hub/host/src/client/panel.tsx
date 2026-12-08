/**
 * The hub panel: the Session attention the shell already computes, then the
 * durable entries adapters deliver, then the archived tail. Every action here
 * either navigates or flips a durable status — the panel never settles an
 * approval or a question.
 *
 * @module dsh-hub/client/panel
 */
import { useMemo, useState, useSyncExternalStore } from "react";
import {
  attentionLabel,
  deriveAttention,
  filterAttention,
  type SessionListLike,
  type SessionStatusLike,
} from "./attention.ts";
import { fallbackTranslate, type HubTranslate } from "./i18n.ts";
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
  /** Translator bound to the active shell locale; falls back to browser locale. */
  t?: HubTranslate;
}

const NO_STATUS: ReadonlyMap<string, SessionStatusLike> = new Map();
const NO_SESSIONS: SessionListLike = { ids: [], byId: {} };

/** Stub hook for a shell that does not provide the status share. */
function useNoStatus(): ReadonlyMap<string, SessionStatusLike> {
  return NO_STATUS;
}

/** Stub hook for a shell that does not provide the list share. */
function useNoSessions(): SessionListLike {
  return NO_SESSIONS;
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
  const t = props.t ?? fallbackTranslate;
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
  const statuses = statusHook((value) => value);
  const sessions = sessionsHook((value) => value);
  const attention = filterAttention(deriveAttention(statuses, sessions), snapshot.items);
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
        <h2 style={S.title}>{t("inbox")}</h2>
        <span style={S.meta}>
          {t("headerMeta", {
            total,
            unread: snapshot.unread,
            status: snapshot.connected ? t("statusLive") : t("statusOffline"),
          })}
        </span>
        {snapshot.error === undefined ? null : <span style={S.failure}>{snapshot.error}</span>}
      </header>

      <div style={S.list}>
        <div style={S.tabs}>
          {(
            [
              ["unread", t("tabUnread", { count: attention.length + unread.length })],
              ["read", t("tabRead", { count: read.length })],
              ["archived", t("tabArchived", { count: archived.length })],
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
          <div style={S.section}>{t("sectionSession", { count: attention.length })}</div>
        ) : null}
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
                    <span>{attentionLabel(row.kind, t)}</span>
                    <span>{t("sessionTag")}</span>
                  </span>
                  <div style={S.actions}>
                    <button
                      style={S.button}
                      onClick={() => {
                        openSession(row.sessionId);
                      }}
                    >
                      {t("openSession")}
                    </button>
                  </div>
                </div>
              </div>
            ))
          : null}

        {tab === "unread" && attention.length === 0 && shown.length === 0 ? (
          <div style={S.empty}>
            {snapshot.items.length === 0 ? t("emptyInitial") : t("emptyUnread")}
          </div>
        ) : null}
        {tab !== "unread" && shown.length === 0 ? (
          <div style={S.empty}>{tab === "read" ? t("emptyRead") : t("emptyArchived")}</div>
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
              <span>{relative(item.createdAt, t)}</span>
              {item.status === "unread" ? <span>{t("unreadTag")}</span> : null}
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
            <span>{relative(item.createdAt, t)}</span>
            {item.status === "unread" ? <span>{t("unreadTag")}</span> : null}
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
            {t("openSession")}
          </button>
        )}
        {item.link?.url === undefined ? null : (
          <a style={S.button} href={item.link.url} target="_blank" rel="noreferrer">
            {t("openLink")}
          </a>
        )}
        {item.status === "unread" ? (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "read");
            }}
          >
            {t("markRead")}
          </button>
        ) : null}
        {item.status === "archived" ? (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "read");
            }}
          >
            {t("unarchive")}
          </button>
        ) : (
          <button
            style={S.button}
            onClick={() => {
              void store.mark([item.id], "archived");
            }}
          >
            {t("archive")}
          </button>
        )}
      </div>
    );
  }
}

function relative(timestamp: number, t: HubTranslate): string {
  const delta = Date.now() - timestamp;
  if (delta < 60_000) return t("justNow");
  if (delta < 3_600_000) return t("minutesAgo", { count: Math.floor(delta / 60_000) });
  if (delta < 86_400_000) return t("hoursAgo", { count: Math.floor(delta / 3_600_000) });
  return t("daysAgo", { count: Math.floor(delta / 86_400_000) });
}
