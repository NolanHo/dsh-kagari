/**
 * Session acknowledgement: the shell retains the Session the main view shows,
 * so a retained Session is one the human is looking at. Watching that retain
 * count — from a mount point that exists whether or not the inbox panel is
 * open — is what makes "I already opened it" settle the inbox.
 *
 * @module dsh-hub/client/watcher
 */
import { useEffect, useSyncExternalStore } from "react";
import { pendingSessions } from "./attention.ts";
import type { HubClientStore } from "./stream.ts";

/** Retain facts the shell publishes per Session (structural subset). */
export interface RetainInfoLike {
  readonly retainedBy?: { readonly mainView?: number };
}

/** Selector hook over the retain information of one Session. */
export type RetainHook = (
  sessionId: string,
  selector: (info: RetainInfoLike | undefined) => boolean,
) => boolean;

/** Selector hook over the Session list. */
export type SessionsHook = (
  selector: (state: { ids?: readonly string[] }) => { ids?: readonly string[] },
) => { ids?: readonly string[] };

/** Props of the watcher. */
export interface SessionAckWatcherProps {
  store: HubClientStore;
  useSessions: SessionsHook;
  useSessionRetainInfo: RetainHook;
}

/**
 * Watch every listed Session and settle its entries while the main view holds
 * it.
 *
 * "While", not "when": a Session that stays on screen keeps receiving entries —
 * a turn ends, the producer upserts, the window is still open — and each of
 * those would otherwise raise a reminder for content the human is looking at.
 * The pending set comes from the store, so a new entry re-runs the effect for a
 * Session that never stopped being visible.
 * @param props - the store and the two shell hooks.
 * @returns one null-rendering watcher per Session.
 */
export function SessionAckWatcher(props: SessionAckWatcherProps): React.ReactElement {
  const state = props.useSessions((value) => value);
  const ids = state?.ids ?? [];
  const snapshot = useSyncExternalStore(
    props.store.subscribe,
    props.store.getSnapshot,
    props.store.getSnapshot,
  );
  const pending = pendingSessions(snapshot.items);
  return (
    <>
      {/* Only Sessions with something to settle get a watcher. A listed but
          settled Session would otherwise re-run the seat's retain hook on every
          unrelated store change, and a busy inbox would make that hundreds of
          times over. */}
      {ids
        .filter((id) => pending.has(id))
        .map((id) => (
          <SessionWatch
            key={id}
            sessionId={id}
            store={props.store}
            useSessionRetainInfo={props.useSessionRetainInfo}
            token={pending.get(id) ?? 0}
          />
        ))}
    </>
  );
}

/** One Session's watcher: settles its entries while the main view holds it. */
function SessionWatch(props: {
  sessionId: string;
  store: HubClientStore;
  useSessionRetainInfo: RetainHook;
  /** Change stamp of the newest unread entry: a new one must re-run the ack. */
  token: number;
}): null {
  const visible = props.useSessionRetainInfo(
    props.sessionId,
    (info) => (info?.retainedBy?.mainView ?? 0) > 0,
  );
  useEffect(() => {
    if (visible && props.token > 0) void props.store.ackSession(props.sessionId);
  }, [visible, props.token, props.sessionId, props.store]);
  return null;
}
