/**
 * Managed read-only Session persistence handle helper, eliminating repeated
 * `open` / `try / finally { await handle.close() }` boilerplate across plugins.
 * @module plugins/lib/session-read
 */
import type {
  CancellationSignal,
  SessionEventLike,
  SessionPersistenceHandleLike,
  SessionPersistenceLike,
} from "../../types/dsh.ts";

export interface SessionReadContextLike {
  readonly sessionPersistence?: SessionPersistenceLike;
}

/**
 * Open a Session log for read, invoke `reader`, and guarantee `handle.close()`.
 * Returns `undefined` when `sessionPersistence` is absent or the read fails.
 */
export async function withSessionRead<T>(
  ctx: SessionReadContextLike | undefined,
  sessionId: string,
  signal: CancellationSignal | undefined,
  reader: (handle: SessionPersistenceHandleLike) => Promise<T>,
): Promise<T | undefined> {
  const persistence = ctx?.sessionPersistence;
  if (persistence === undefined) return undefined;
  try {
    const handle = await persistence.open(sessionId, "read", { signal });
    try {
      return await reader(handle);
    } finally {
      if (typeof handle.close === "function") await handle.close();
      else await (handle as { dispose?: () => Promise<void> | void }).dispose?.();
    }
  } catch {
    return undefined;
  }
}

/**
 * Read all events plus `inheritedEventCount` from one persisted Session log.
 */
export async function readSessionLog(
  ctx: SessionReadContextLike | undefined,
  sessionId: string,
  signal?: CancellationSignal,
): Promise<{ readonly events: readonly SessionEventLike[]; readonly inherited: number } | undefined> {
  return withSessionRead(ctx, sessionId, signal, async (handle) => {
    const { events } = await handle.read(0, undefined, { signal });
    const inherited =
      typeof handle.inheritedEventCount === "number"
        ? handle.inheritedEventCount
        : typeof handle.session?.inheritedEventCount === "number"
          ? handle.session.inheritedEventCount
          : 0;
    return { events, inherited };
  });
}
