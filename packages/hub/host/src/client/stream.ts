/**
 * Browser-side hub store: one durable snapshot mirrored from the host, kept
 * live by the SSE stream, with reconnect rebuilding from the host's snapshot
 * frame. The store is the only state the panel reads; React binds to it
 * through `useSyncExternalStore`.
 *
 * Two derived facts ride along with the mirror, because the sidebar and the
 * overlay need them without walking the list themselves: the badge count
 * (`alerting`, unread entries whose producer asked to reach the human) and the
 * transient notice queue an entry with `notify: "push"` produces.
 *
 * @module dsh-hub/client/store
 */

/** One inbox entry as the host serves it. */
export interface HubItem {
  id: string;
  seq: number;
  updatedSeq?: number;
  kind: string;
  source: string;
  externalId?: string;
  title: string;
  body?: string;
  payload?: unknown;
  severity: "info" | "warn" | "error";
  notify: "push" | "badge" | "none";
  status: "unread" | "read" | "done" | "archived";
  link?: { sessionId?: string; url?: string };
  createdAt: number;
  updatedAt: number;
}

/** One transient notice an entry with `notify: "push"` produced. */
export interface HubNotice {
  /** The entry it announces; also the dismiss key. */
  readonly id: string;
  readonly title: string;
  readonly severity: HubItem["severity"];
  readonly sessionId?: string;
  readonly url?: string;
  readonly at: number;
}

/** What the panel renders: the mirrored list plus connection facts. */
export interface HubSnapshot {
  readonly items: readonly HubItem[];
  /** Every unread entry. */
  readonly unread: number;
  /** Unread entries whose producer asked to be noticed (`notify` !== `none`). */
  readonly alerting: number;
  readonly connected: boolean;
  readonly error: string | undefined;
  /** Newest first; the overlay renders and dismisses these. */
  readonly notices: readonly HubNotice[];
}

/** Document-relative prefix of every hub route so subpath proxies resolve cleanly. */
export const API_PREFIX = "plugins/dsh-hub/api";

/** Most notices the overlay may hold at once. */
const NOTICES_MAX = 4;

const EMPTY: HubSnapshot = {
  items: [],
  unread: 0,
  alerting: 0,
  connected: false,
  error: undefined,
  notices: [],
};

/** Count the two unread facts the badge and the panel need. */
export function countUnread(items: Iterable<HubItem>): { unread: number; alerting: number } {
  let unread = 0;
  let alerting = 0;
  for (const item of items) {
    if (item.status !== "unread") continue;
    unread += 1;
    if (item.notify !== "none") alerting += 1;
  }
  return { unread, alerting };
}

/**
 * Fold one fetched list into the live mirror without dropping what arrived
 * while the fetch was in flight.
 *
 * The mirror is kept per id: a fetched row only replaces a live one that is not
 * newer, and a live row the host no longer lists is dropped only when it was
 * already old when the request started — otherwise it is a change the stream
 * delivered during the round trip.
 * @param live - the current mirror.
 * @param fetched - the rows the host listed.
 * @param requestedAt - epoch ms the request was issued.
 * @returns the merged mirror.
 */
export function mergeSnapshot(
  live: ReadonlyMap<string, HubItem>,
  fetched: readonly HubItem[],
  requestedAt: number,
): Map<string, HubItem> {
  const merged = new Map<string, HubItem>();
  const listed = new Set<string>();
  for (const item of fetched) {
    listed.add(item.id);
    const current = live.get(item.id);
    merged.set(
      item.id,
      current !== undefined && current.updatedAt > item.updatedAt ? current : item,
    );
  }
  for (const [id, item] of live) {
    if (listed.has(id)) continue;
    // `>=`, not `>`: a change stamped in the same millisecond the request went
    // out may or may not be in the answer, and keeping a row one cycle too long
    // is recoverable where dropping one is not.
    if (item.updatedAt >= requestedAt) merged.set(id, item);
  }
  return merged;
}

/**
 * The notice one entry earns, when its producer asked for a push.
 * @param item - the entry as it arrived.
 * @param at - epoch ms of arrival.
 * @returns the notice, or undefined when the entry stays badge-only.
 */
export function noticeOf(item: HubItem, at: number): HubNotice | undefined {
  if (item.notify !== "push" || item.status !== "unread") return undefined;
  return {
    id: item.id,
    title: item.title,
    severity: item.severity,
    ...(item.link?.sessionId === undefined ? {} : { sessionId: item.link.sessionId }),
    ...(item.link?.url === undefined ? {} : { url: item.link.url }),
    at,
  };
}

/**
 * Mirror the host's inbox in the browser.
 */
export class HubClientStore {
  readonly #items = new Map<string, HubItem>();
  readonly #notices = new Map<string, HubNotice>();
  /**
   * The sequence number of the last authoritative change this browser saw for
   * one entry — a frame, a snapshot, or a fetched list. Local observation is
   * the only ordering a browser can trust; the counter never resets, so a
   * reconnect cannot make a stale request look current.
   */
  readonly #observed = new Map<string, number>();
  /** Monotonic source of {@link #observed}. */
  #observedSeq = 0;
  /** In-flight settlement per Session, so two surfaces cannot post it twice. */
  readonly #acks = new Map<string, Promise<void>>();
  readonly #listeners = new Set<() => void>();
  #snapshot: HubSnapshot = EMPTY;
  #source: EventSource | undefined;
  #connected = false;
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
    const source = new EventSource(`${API_PREFIX}/stream?since=0&includeArchived=1`);
    this.#source = source;
    source.addEventListener("open", () => {
      this.#connected = true;
      this.#publish();
    });
    source.addEventListener("snapshot", (event) => {
      const payload = parseEvent<{ items: HubItem[] }>(event);
      if (payload === undefined) return;
      this.#items.clear();
      // A snapshot is the host's whole authoritative list, so every entry in
      // it counts as a change observed now.
      for (const item of payload.items) {
        this.#items.set(item.id, item);
        this.#touch(item.id);
      }
      this.#connected = true;
      this.#publish();
    });
    source.addEventListener("item", (event) => {
      const item = parseEvent<HubItem>(event);
      if (item === undefined) return;
      this.#items.set(item.id, item);
      this.#touch(item.id);
      this.#remember(item);
      this.#publish();
    });
    source.addEventListener("update", (event) => {
      const item = parseEvent<HubItem>(event);
      if (item === undefined) return;
      this.#items.set(item.id, item);
      this.#touch(item.id);
      // A producer that upserts (one entry per Session, refreshed when the
      // Session finishes again) delivers a change, not a new entry: the human
      // is waiting for that second completion too, so it reaches them the same
      // way. A status flip to read/archived earns no notice.
      this.#remember(item);
      this.#publish();
    });
    source.addEventListener("removed", (event) => {
      const payload = parseEvent<{ id: string }>(event);
      if (payload === undefined) return;
      this.#items.delete(payload.id);
      this.#touch(payload.id);
      this.#notices.delete(payload.id);
      this.#publish();
    });
    source.addEventListener("error", () => {
      // EventSource reconnects on its own; on failure the panel shows the
      // last durable state it had rather than emptying itself.
      this.#connected = false;
      this.#publish();
    });
  }

  /**
   * Reload the durable list over HTTP (the stream's snapshot is the live copy;
   * this covers a stream that never opened). Archived entries come along so the
   * archived tab survives a reload instead of emptying itself.
   * @returns the fetched list.
   */
  async refresh(): Promise<readonly HubItem[]> {
    const requestedAt = Date.now();
    try {
      const response = await fetch(`${API_PREFIX}/items?limit=500&includeArchived=1`, {
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`items refused (HTTP ${response.status})`);
      const body: unknown = await response.json();
      const items = readItems(body);
      if (items === undefined) throw new Error("unexpected body");
      const merged = mergeSnapshot(this.#items, items, requestedAt);
      for (const [id, item] of merged) {
        const previous = this.#items.get(id);
        // A fetched list is authoritative too: a mark still in flight must not
        // roll back what the reload just read.
        if (
          previous === undefined ||
          previous.status !== item.status ||
          previous.updatedAt !== item.updatedAt
        )
          this.#touch(id);
      }
      this.#items.clear();
      for (const [id, item] of merged) this.#items.set(id, item);
      this.#publish();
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
    // What the browser has *observed* for these entries when the request
    // leaves. A frame that arrives before the answer means the host has said
    // something newer than this response; a clock comparison cannot tell that,
    // because the answer's `updatedAt` is stamped on the host.
    const observed = new Map(ids.map((id) => [id, this.#observedOf(id)]));
    try {
      const response = await fetch(`${API_PREFIX}/mark`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids, status }),
      });
      if (!response.ok) throw new Error(`mark refused (HTTP ${response.status})`);
      for (const id of ids) {
        const current = this.#items.get(id);
        const changed = this.#observedOf(id) !== observed.get(id);
        if (current !== undefined && !changed)
          this.#items.set(id, { ...current, status, updatedAt: Date.now() });
        if (status !== "unread") this.#notices.delete(id);
      }
      this.#publish();
    } catch (error) {
      this.#requestError(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Mark every unread entry linked to one Session as read: the panel calls this
   * when the human opens the Session, so looking at it settles the inbox.
   *
   * Two surfaces settle the same Session (the visibility watcher and the notice
   * gate), and both may run in the same tick; a Session in view may also gain
   * another entry while the first request is out. Acks for one Session are
   * therefore queued rather than merged: each turn re-reads the mirror, so a
   * shared in-flight request cannot swallow an entry that arrived after the ids
   * were collected.
   * @param sessionId - the Session identity.
   */
  ackSession(sessionId: string): Promise<void> {
    const previous = this.#acks.get(sessionId) ?? Promise.resolve();
    const ack = previous
      .then(async () => {
        const ids = [...this.#items.values()]
          .filter((item) => item.status === "unread" && item.link?.sessionId === sessionId)
          .map((item) => item.id);
        if (ids.length > 0) await this.mark(ids, "read");
      })
      .finally(() => {
        if (this.#acks.get(sessionId) === ack) this.#acks.delete(sessionId);
      });
    this.#acks.set(sessionId, ack);
    return ack;
  }

  /**
   * Drop one notice the overlay is showing.
   * @param id - the entry id the notice announces.
   */
  dismiss(id: string): void {
    if (!this.#notices.delete(id)) return;
    this.#publish();
  }

  /** Close the stream and drop listeners. */
  dispose(): void {
    this.#disposed = true;
    this.#source?.close();
    this.#source = undefined;
    this.#connected = false;
    this.#listeners.clear();
  }

  /** Sequence of the last change observed for one entry. */
  #observedOf(id: string): number {
    return this.#observed.get(id) ?? 0;
  }

  /** Record that one entry changed under this browser. */
  #touch(id: string): void {
    this.#observedSeq += 1;
    this.#observed.set(id, this.#observedSeq);
  }

  /** Queue the notice a freshly arrived entry earns. */
  #remember(item: HubItem): void {
    const notice = noticeOf(item, Date.now());
    if (notice === undefined) return;
    this.#notices.set(notice.id, notice);
    while (this.#notices.size > NOTICES_MAX) {
      const oldest = this.#notices.keys().next();
      if (oldest.done === true) break;
      this.#notices.delete(oldest.value);
    }
  }

  #publish(): void {
    const items = [...this.#items.values()].sort((left, right) => right.seq - left.seq);
    const { unread, alerting } = countUnread(items);
    this.#snapshot = {
      items,
      unread,
      alerting,
      connected: this.#connected,
      error: undefined,
      // Insertion order is arrival order, and the clock can tie: reversing the
      // map is the only ordering that stays newest-first within one millisecond.
      notices: [...this.#notices.values()].reverse(),
    };
    for (const listener of this.#listeners) listener();
  }

  #error(message: string): void {
    this.#connected = false;
    this.#snapshot = { ...this.#snapshot, connected: false, error: message };
    for (const listener of this.#listeners) listener();
  }

  #requestError(message: string): void {
    this.#snapshot = { ...this.#snapshot, error: message };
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
