/**
 * Session acknowledgement: the shell retains the Session the main view shows,
 * so a retained Session is one the human is looking at. Watching that retain
 * count — from a mount point that exists whether or not the inbox panel is
 * open — is what makes "I already opened it" settle the inbox.
 *
 * @module dsh-hub/client/watcher
 */
import { useEffect } from "react";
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
 * Watch every listed Session and settle its entries once the main view holds it.
 * @param props - the store and the two shell hooks.
 * @returns one null-rendering watcher per Session.
 */
export function SessionAckWatcher(props: SessionAckWatcherProps): React.ReactElement {
  const state = props.useSessions((value) => value);
  const ids = state?.ids ?? [];
  return (
    <>
      {ids.map((id) => (
        <SessionWatch
          key={id}
          sessionId={id}
          store={props.store}
          useSessionRetainInfo={props.useSessionRetainInfo}
        />
      ))}
    </>
  );
}

/** One Session's watcher: settles its entries when the main view holds it. */
function SessionWatch(props: {
  sessionId: string;
  store: HubClientStore;
  useSessionRetainInfo: RetainHook;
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
