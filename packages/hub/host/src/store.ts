/**
 * The hub store: dedupe, sequencing, retention and change fan-out over the
 * storage domain's tables. Every mutation serializes on one chain so `seq`
 * stays gap-free per host, and every durable write lands before listeners see
 * the change.
 *
 * @module dsh-hub/store
 */
import { randomUUID } from "node:crypto";
import {
  HUB_BODY_MAX,
  HUB_PAYLOAD_MAX,
  HUB_TITLE_MAX,
  hubIngestSchema,
  hubQuerySchema,
  type HubChange,
  type HubIngest,
  type HubIngestResult,
  type HubItem,
  type HubQuery,
  type HubStatus,
} from "./shared.ts";
import type {
  HubDomainHandle,
  HubEntryRecord,
  HubMetaRecord,
  HubReceiptRecord,
  HubTable,
} from "./domain.ts";

/** Retention policy; a value of 0 disables that clause. */
export interface HubRetention {
  /** Keep at most this many entries per `kind` (0 = unlimited). */
  readonly maxPerKind: number;
  /** Drop entries older than this many days (0 = unlimited). */
  readonly maxAgeDays: number;
}

/** Construction options. */
export interface HubStoreOptions {
  /** Clock injection for tests; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Retention policy applied on write and on startup sweep. */
  readonly retention?: HubRetention;
}

/** Default retention: 500 entries per kind, 30 days. */
export const HUB_DEFAULT_RETENTION: HubRetention = { maxPerKind: 500, maxAgeDays: 30 };

const META_KEY = "state";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Thrown when an ingest request fails validation; carries the field reason. */
export class HubValidationError extends Error {
  /**
   * @param message - which field failed and why.
   */
  constructor(message: string) {
    super(message);
    this.name = "HubValidationError";
  }
}

/** Serialized mutations + durable reads over one open domain. */
export class HubStore {
  readonly #entries: HubTable<HubEntryRecord>;
  readonly #receipts: HubTable<HubReceiptRecord>;
  readonly #meta: HubTable<HubMetaRecord>;
  readonly #now: () => number;
  readonly #retention: HubRetention;
  readonly #listeners = new Set<(change: HubChange) => void>();
  #chain: Promise<unknown> = Promise.resolve();
  #newestSeq = 0;

  private constructor(
    readonly domain: HubDomainHandle,
    options: HubStoreOptions,
    newestSeq: number,
  ) {
    this.#entries = domain.table<HubEntryRecord>("entries");
    this.#receipts = domain.table<HubReceiptRecord>("receipts");
    this.#meta = domain.table<HubMetaRecord>("meta");
    this.#now = options.now ?? Date.now;
    this.#retention = options.retention ?? HUB_DEFAULT_RETENTION;
    this.#newestSeq = newestSeq;
  }

  /**
   * Open the hub's tables and read the persisted sequence counter.
   * @param domain - an open hub domain handle.
   * @param options - clock and retention overrides.
   * @returns the store.
   */
  static async open(domain: HubDomainHandle, options: HubStoreOptions = {}): Promise<HubStore> {
    const meta = domain.table<HubMetaRecord>("meta");
    const stored = meta.get(META_KEY);
    return new HubStore(domain, options, stored?.newestSeq ?? 0);
  }

  /** Subscribe to durable changes. @param listener - receives each change in write order. @returns unsubscribe. */
  subscribe(listener: (change: HubChange) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Highest sequence issued so far. */
  get newestSeq(): number {
    return this.#newestSeq;
  }

  /** Total stored entries, archived included. */
  size(): number {
    let count = 0;
    for (const _ of this.#entries.keys()) count += 1;
    return count;
  }

  /**
   * Store one entry, absorbing duplicates of `(source, externalId)`.
   * @param input - the adapter's request.
   * @returns the stored entry and whether deduplication absorbed the call.
   * @throws HubValidationError when a field violates the item contract.
   */
  ingest(input: HubIngest): Promise<HubIngestResult> {
    return this.#serialize(async () => {
      const parsed = hubIngestSchema.safeParse(input);
      if (!parsed.success) {
        throw new HubValidationError(
          parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        );
      }
      const request = parsed.data;
      if (request.payload !== undefined) {
        const size = Buffer.byteLength(JSON.stringify(request.payload), "utf8");
        if (size > HUB_PAYLOAD_MAX)
          throw new HubValidationError(`payload: ${size} bytes exceeds ${HUB_PAYLOAD_MAX}`);
      }
      const receiptKey =
        request.externalId === undefined
          ? undefined
          : `${request.source}\u0000${request.externalId}`;
      if (receiptKey !== undefined) {
        const receipt = this.#receipts.get(receiptKey);
        if (receipt !== undefined) {
          const existing = this.#entries.get(receipt.id);
          if (existing !== undefined) {
            if (request.upsert !== true) return { item: existing, deduped: true };
            // Upsert: one row per identity that keeps moving to the top, so a
            // Session that finishes again refreshes its entry instead of
            // stacking another one.
            const refreshedSeq = this.#newestSeq + 1;
            const now = this.#now();
            const refreshed: HubEntryRecord = {
              ...existing,
              seq: refreshedSeq,
              kind: request.kind,
              title: request.title.slice(0, HUB_TITLE_MAX),
              body: request.body?.slice(0, HUB_BODY_MAX),
              payload: request.payload,
              severity: request.severity ?? "info",
              notify: request.notify ?? existing.notify,
              link: request.link ?? existing.link,
              status: "unread",
              updatedAt: now,
            };
            await this.#entries.put(refreshed.id, refreshed);
            await this.#meta.put(META_KEY, { newestSeq: refreshedSeq });
            this.#newestSeq = refreshedSeq;
            this.#emit({ type: "update", item: refreshed });
            // An upsert can move an entry to another kind, so the per-kind cap
            // has to be re-checked here too.
            await this.#pruneKind(refreshed.kind);
            return { item: refreshed, deduped: true };
          }
        }
      }
      const now = this.#now();
      const seq = this.#newestSeq + 1;
      const item: HubEntryRecord = {
        id: randomUUID(),
        seq,
        kind: request.kind,
        source: request.source,
        ...(request.externalId === undefined ? {} : { externalId: request.externalId }),
        title: request.title.slice(0, HUB_TITLE_MAX),
        ...(request.body === undefined ? {} : { body: request.body.slice(0, HUB_BODY_MAX) }),
        ...(request.payload === undefined ? {} : { payload: request.payload }),
        severity: request.severity ?? "info",
        notify: request.notify ?? "badge",
        status: "unread",
        ...(request.link === undefined ? {} : { link: request.link }),
        createdAt: now,
        updatedAt: now,
      };
      await this.#entries.put(item.id, item);
      if (receiptKey !== undefined)
        await this.#receipts.put(receiptKey, { id: item.id, firstSeenAt: now });
      await this.#meta.put(META_KEY, { newestSeq: seq });
      this.#newestSeq = seq;
      this.#emit({ type: "item", item });
      await this.#pruneKind(item.kind);
      return { item, deduped: false };
    });
  }

  /**
   * List entries matching a query, newest first.
   * @param query - status/kind/source filters, a sequence floor, and a page size.
   * @returns the matching entries.
   */
  list(query: HubQuery = {}): HubItem[] {
    const parsed = hubQuerySchema.safeParse(query);
    if (!parsed.success)
      throw new HubValidationError(parsed.error.issues.map((issue) => issue.message).join("; "));
    const { status, kind, source, since, limit, includeArchived } = parsed.data;
    const rows: HubItem[] = [];
    for (const [, entry] of this.#entries.entries()) {
      if (status === undefined) {
        // The default list is the live inbox: archived entries are opt-in.
        if (entry.status === "archived" && includeArchived !== true) continue;
      } else if (entry.status !== status) continue;
      if (kind !== undefined && entry.kind !== kind) continue;
      if (source !== undefined && entry.source !== source) continue;
      if (since !== undefined && entry.seq <= since) continue;
      rows.push(entry);
    }
    rows.sort((left, right) => right.seq - left.seq);
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  /**
   * Move entries to a status. Unknown ids are ignored.
   * @param ids - entry ids.
   * @param status - target status.
   * @returns how many entries actually changed.
   */
  mark(ids: readonly string[], status: HubStatus): Promise<number> {
    return this.#serialize(async () => {
      const now = this.#now();
      let updated = 0;
      for (const id of ids) {
        const current = this.#entries.get(id);
        if (current === undefined || current.status === status) continue;
        const next: HubEntryRecord = { ...current, status, updatedAt: now };
        await this.#entries.put(id, next);
        updated += 1;
        this.#emit({ type: "update", item: next });
      }
      return updated;
    });
  }

  /**
   * Read entries by identity.
   * @param ids - entry ids.
   * @returns the entries that still exist, in the order given.
   */
  getMany(ids: readonly string[]): HubItem[] {
    const found: HubItem[] = [];
    for (const id of ids) {
      const entry = this.#entries.get(id);
      if (entry !== undefined) found.push(entry);
    }
    return found;
  }

  /**
   * Mark every unread entry linked to one Session as read — the "I already
   * looked at it" consumption path, so the inbox clears itself when the human
   * engages with the Session behind an entry.
   * @param sessionId - the Session identity.
   * @returns how many entries changed.
   */
  markBySession(sessionId: string): Promise<number> {
    return this.#serialize(async () => {
      const now = this.#now();
      let updated = 0;
      for (const [id, entry] of this.#entries.entries()) {
        if (entry.status !== "unread" || entry.link?.sessionId !== sessionId) continue;
        const next: HubEntryRecord = { ...entry, status: "read", updatedAt: now };
        await this.#entries.put(id, next);
        updated += 1;
        this.#emit({ type: "update", item: next });
      }
      return updated;
    });
  }

  /**
   * Drop entries older than the retention window.
   * @returns how many entries were removed.
   */
  sweep(): Promise<number> {
    return this.#serialize(async () => {
      // Idempotency receipts outlive their entry only by accident: an orphan
      // can never absorb a delivery again, and left alone it grows forever.
      await this.#sweepOrphanReceipts();
      if (this.#retention.maxAgeDays <= 0) return 0;
      const cutoff = this.#now() - this.#retention.maxAgeDays * DAY_MS;
      const doomed: string[] = [];
      for (const [id, entry] of this.#entries.entries()) {
        if (entry.createdAt < cutoff && entry.status !== "unread") doomed.push(id);
      }
      for (const id of doomed) {
        const entry = this.#entries.get(id);
        // The entry goes first, the receipt second: if the process dies between
        // the two writes, a restart finds a receipt whose entry is gone (the
        // ingest path already treats that as "create") and the next sweep
        // collects it. The other order would leave a live entry that can never
        // be deduplicated again.
        await this.#entries.delete(id);
        // Announce the removal before touching the receipt: the client mirrors
        // entries, and a failed receipt write must not hide a deletion that has
        // already happened.
        this.#emit({ type: "removed", id });
        if (entry !== undefined) await this.#forgetReceiptQuietly(entry);
      }
      return doomed.length;
    });
  }

  /**
   * Release the domain handle. Pending writes drain first: a producer may
   * deliver during teardown, and its durable write must not land on a closed
   * domain.
   */
  async close(): Promise<void> {
    this.#listeners.clear();
    await this.#chain.catch(() => undefined);
    await this.domain.close();
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(work, work);
    this.#chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #pruneKind(kind: string): Promise<void> {
    const max = this.#retention.maxPerKind;
    if (max <= 0) return;
    const rows: HubEntryRecord[] = [];
    for (const [, entry] of this.#entries.entries()) {
      if (entry.kind === kind) rows.push(entry);
    }
    if (rows.length <= max) return;
    rows.sort((left, right) => left.seq - right.seq);
    for (const entry of rows.slice(0, rows.length - max)) {
      await this.#entries.delete(entry.id);
      this.#emit({ type: "removed", id: entry.id });
      await this.#forgetReceiptQuietly(entry);
    }
  }

  /** Drop the receipt one entry produced, when it still points at that entry. */
  async #forgetReceipt(entry: HubEntryRecord): Promise<void> {
    if (entry.externalId === undefined) return;
    const key = `${entry.source}\u0000${entry.externalId}`;
    const receipt = this.#receipts.get(key);
    if (receipt?.id !== entry.id) return;
    await this.#receipts.delete(key);
  }

  /**
   * Forget one receipt, tolerating a storage failure. The entry is already
   * gone, so a leftover receipt can never absorb a delivery again and the next
   * sweep collects it — that is no reason to abort the deletion that produced
   * it, or to skip the change a client still has to mirror.
   */
  async #forgetReceiptQuietly(entry: HubEntryRecord): Promise<void> {
    try {
      await this.#forgetReceipt(entry);
    } catch (error) {
      console.warn("dsh-hub: receipt cleanup failed", error);
    }
  }

  /** Drop receipts whose entry no longer exists. */
  async #sweepOrphanReceipts(): Promise<number> {
    const doomed: string[] = [];
    for (const [key, receipt] of this.#receipts.entries()) {
      if (this.#entries.get(receipt.id) === undefined) doomed.push(key);
    }
    for (const key of doomed) await this.#receipts.delete(key);
    return doomed.length;
  }

  #emit(change: HubChange): void {
    for (const listener of this.#listeners) {
      try {
        listener(change);
      } catch (error) {
        // A subscriber that throws must not undo a durable write.
        console.warn("dsh-hub: subscriber failed", error);
      }
    }
  }
}
