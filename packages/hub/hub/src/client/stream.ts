/**
 * Browser-side hub store: one durable snapshot mirrored from the host, kept
 * live by the SSE stream, with reconnect rebuilding from the host's snapshot
 * frame. The store is the only state the panel reads; React binds to it
 * through `useSyncExternalStore`.
 *
 * @module dsh-hub/client/store
 */

/** One inbox entry as the host serves it. */
export interface HubItem {
  id: string;
  seq: number;
  kind: string;
  source: string;
  externalId?: string;
  title: string;
  body?: string;
  payload?: unknown;
  severity: "info" | "warn" | "error";
  status: "unread" | "read" | "done" | "archived";
  link?: { sessionId?: string; url?: string };
  createdAt: number;
  updatedAt: number;
}

/** What the panel renders: the mirrored list plus connection facts. */
export interface HubSnapshot {
  readonly items: readonly HubItem[];
  readonly unread: number;
  readonly connected: boolean;
  readonly error: string | undefined;
}

/** Prefix of every hub route. */
export const API_PREFIX = "/plugins/dsh-hub/api";

const EMPTY: HubSnapshot = { items: [], unread: 0, connected: false, error: undefined };

/**
 * Mirror the host's inbox in the browser.
 */
export class HubClientStore {
  readonly #items = new Map<string, HubItem>();
  readonly #listeners = new Set<() => void>();
  #snapshot: HubSnapshot = EMPTY;
  #source: EventSource | undefined;
  #disposed = false;

  /** Stable snapshot for `useSyncExternalStore`. */
  getSnapshot = (): HubSnapshot => this.#snapshot;

  /** Subscribe to snapshot changes. @param listener - called after each change. @returns unsubscribe. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Start the stream (idempotent) and load the current durable state. */
  connect(): void {
    if (this.#disposed || this.#source !== undefined) return;
    void this.refresh();
    const source = new EventSource(`${API_PREFIX}/stream?since=0`);
    this.#source = source;
    source.addEventListener("open", () => {
      this.#publish(true);
    });
    source.addEventListener("snapshot", (event) => {
      const payload = parseEvent<{ items: HubItem[] }>(event);
      if (payload === undefined) return;
      this.#items.clear();
      for (const item of payload.items) this.#items.set(item.id, item);
      this.#publish(true);
    });
    source.addEventListener("item", (event) => {
      const item = parseEvent<HubItem>(event);
      if (item === undefined) return;
      this.#items.set(item.id, item);
      this.#publish(true);
    });
    source.addEventListener("update", (event) => {
      const item = parseEvent<HubItem>(event);
      if (item === undefined) return;
      this.#items.set(item.id, item);
      this.#publish(true);
    });
    source.addEventListener("removed", (event) => {
      const payload = parseEvent<{ id: string }>(event);
      if (payload === undefined) return;
      this.#items.delete(payload.id);
      this.#publish(true);
    });
    source.addEventListener("error", () => {
      // EventSource reconnects on its own; on failure the panel shows the
      // last durable state it had rather than emptying itself.
      this.#publish(false);
    });
  }

  /**
   * Reload the durable list over HTTP (the stream's snapshot is the live copy;
   * this covers a stream that never opened).
   * @returns the fetched list.
   */
  async refresh(): Promise<readonly HubItem[]> {
    try {
      const response = await fetch(`${API_PREFIX}/items?limit=500`, {
        headers: { accept: "application/json" },
      });
      const body: unknown = await response.json();
      const items = readItems(body);
      if (items === undefined) throw new Error("unexpected body");
      this.#items.clear();
      for (const item of items) this.#items.set(item.id, item);
      this.#publish(this.#source?.readyState === EventSource.OPEN);
      return items;
    } catch (error) {
      this.#error(error instanceof Error ? error.message : String(error));
      return [];
    }
  }

  /**
   * Move entries to a status.
   * @param ids - entry ids.
   * @param status - target status.
   */
  async mark(ids: readonly string[], status: HubItem["status"]): Promise<void> {
    try {
      const response = await fetch(`${API_PREFIX}/mark`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids, status }),
      });
      if (!response.ok) throw new Error(`mark refused (HTTP ${response.status})`);
      for (const id of ids) {
        const current = this.#items.get(id);
        if (current !== undefined)
          this.#items.set(id, { ...current, status, updatedAt: Date.now() });
      }
      this.#publish(this.#source?.readyState === EventSource.OPEN);
    } catch (error) {
      this.#error(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Mark every unread entry linked to one Session as read: the panel calls this
   * when the human opens the Session, so looking at it settles the inbox.
   * @param sessionId - the Session identity.
   */
  async ackSession(sessionId: string): Promise<void> {
    const ids = [...this.#items.values()]
      .filter((item) => item.status === "unread" && item.link?.sessionId === sessionId)
      .map((item) => item.id);
    if (ids.length > 0) await this.mark(ids, "read");
  }

  /** Close the stream and drop listeners. */
  dispose(): void {
    this.#disposed = true;
    this.#source?.close();
    this.#source = undefined;
    this.#listeners.clear();
  }

  #publish(connected: boolean): void {
    const items = [...this.#items.values()].sort((left, right) => right.seq - left.seq);
    this.#snapshot = {
      items,
      unread: items.filter((item) => item.status === "unread").length,
      connected,
      error: undefined,
    };
    for (const listener of this.#listeners) listener();
  }

  #error(message: string): void {
    this.#snapshot = { ...this.#snapshot, connected: false, error: message };
    for (const listener of this.#listeners) listener();
  }
}

function parseEvent<T>(event: Event): T | undefined {
  if (!(event instanceof MessageEvent)) return undefined;
  try {
    return JSON.parse(String(event.data)) as T;
  } catch {
    return undefined;
  }
}

function readItems(body: unknown): HubItem[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as { ok?: unknown; value?: unknown };
  if (record.ok !== true || typeof record.value !== "object" || record.value === null)
    return undefined;
  const items = (record.value as { items?: unknown }).items;
  return Array.isArray(items) ? (items as HubItem[]) : undefined;
}
