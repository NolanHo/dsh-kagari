import { mkdirSync } from "node:fs";
import { readFile, stat as fsStat } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createZstdFrameDecoder,
  scanZstdFrames,
} from "@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts";

const MAX_FEEDBACK_LRU = 512;
const MAX_MNEMON_READ_LRU = 512;
const MNEMON_READ_TTL_MS = 60_000;
const MAX_DIRECT_FEEDBACK_SCAN_BYTES = 256 * 1024 * 1024;
const YIELD_BUDGET_MS = 32;
const FEEDBACK_NEEDLE = Buffer.from("feedback/message-", "utf8");
const FEEDBACK_OVERLAP_BYTES = FEEDBACK_NEEDLE.length - 1;

const FEEDBACK_DDL = `CREATE TABLE IF NOT EXISTS feedback_cache (
  session_id TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime REAL NOT NULL,
  items_json TEXT NOT NULL
) STRICT`;

interface SharedFeedbackDb {
  db?: DatabaseSync;
  refs: number;
}

const SHARED_FEEDBACK_DBS = new Map<string, SharedFeedbackDb>();

interface FeedbackEntry {
  readonly size: number;
  readonly mtime: number;
  readonly items: readonly unknown[];
}

export interface InflightCall<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
}

export interface MnemonReadIdentity {
  readonly size: number;
  readonly mtime: number;
  readonly revision: string;
}

interface MnemonReadEntry {
  readonly sessionId: string;
  readonly size: number;
  readonly mtime: number;
  readonly revision: string;
  readonly cachedAt: number;
  readonly response: unknown;
}

/** Deterministic JSON serialization for RPC coalescing and cache keys. */
export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entryVal = (value as Record<string, unknown>)[key];
    if (entryVal === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableSerialize(entryVal)}`);
  }
  return `{${entries.join(",")}}`;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Coalesce simultaneous in-flight async calls sharing `key`, decoupling the
 * underlying work from individual callers' `AbortSignal`s and aborting the
 * shared request only once every active waiter cancels.
 */
export async function coalesceInflight<T>(
  map: Map<string, InflightCall<T>>,
  key: string,
  signal: AbortSignal,
  run: (sharedSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let entry = map.get(key);
  if (entry === undefined) {
    const controller = new AbortController();
    const entryRef: { current?: InflightCall<T> } = {};
    const promise = run(controller.signal).finally(() => {
      if (entryRef.current !== undefined && map.get(key) === entryRef.current) {
        map.delete(key);
      }
    });
    // Prevent unhandled rejections if every waiter aborts before `run` settles.
    void promise.catch(() => {});
    const created: InflightCall<T> = {
      promise,
      controller,
      waiters: 0,
    };
    entryRef.current = created;
    entry = created;
    map.set(key, entry);
  }
  entry.waiters += 1;
  let released = false;
  const release = (aborted: boolean): void => {
    if (released) return;
    released = true;
    entry.waiters -= 1;
    if (aborted && entry.waiters === 0) {
      if (map.get(key) === entry) map.delete(key);
      entry.controller.abort(signal.reason);
    }
  };
  try {
    return await raceAbort(entry.promise, signal);
  } finally {
    release(signal.aborted);
  }
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Prove via a zero-`JSON.parse` byte/frame scan that a session log contains no
 * `feedback/message-put` or `feedback/message-delete` events at `(size, mtime)`.
 * Returns `false` whenever any uncertainty, torn frame, or match is observed so
 * the caller falls back to the authoritative `MessageFeedbackService`.
 */
export async function hasNoFeedbackEventsInLog(
  path: string,
  size: number,
  mtime: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (size <= 0 || size > MAX_DIRECT_FEEDBACK_SCAN_BYTES) return false;
  signal.throwIfAborted();
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
    signal.throwIfAborted();
    const after = await fsStat(path);
    if (after.size !== size || after.mtimeMs !== mtime) return false;
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    return false;
  }
  if (bytes.length !== size) return false;

  if (path.endsWith(".jsonl")) {
    return !bytes.includes(FEEDBACK_NEEDLE);
  }
  if (!path.endsWith(".jsonl.zstd")) return false;

  let scan;
  try {
    scan = scanZstdFrames(bytes);
  } catch {
    return false;
  }
  if (scan.tornStart !== undefined) return false;
  if (scan.frames.length === 0) return false;
  if (scan.frames.length === 1) return true;

  const eventFrames = scan.frames.slice(1);
  const decoder = createZstdFrameDecoder();
  let tailOverlap: Buffer = Buffer.alloc(0);
  try {
    let sliceStart = performance.now();
    for (const plain of decoder.decode(bytes, eventFrames)) {
      if (plain.includes(FEEDBACK_NEEDLE)) return false;
      if (tailOverlap.length > 0 && plain.length > 0) {
        const boundary = Buffer.concat([tailOverlap, plain.subarray(0, FEEDBACK_OVERLAP_BYTES)]);
        if (boundary.includes(FEEDBACK_NEEDLE)) return false;
      }
      if (plain.length >= FEEDBACK_OVERLAP_BYTES) {
        tailOverlap = Buffer.from(plain.subarray(plain.length - FEEDBACK_OVERLAP_BYTES));
      } else if (plain.length > 0) {
        const combined = Buffer.concat([tailOverlap, plain]);
        tailOverlap =
          combined.length > FEEDBACK_OVERLAP_BYTES
            ? Buffer.from(combined.subarray(combined.length - FEEDBACK_OVERLAP_BYTES))
            : combined;
      }
      if (performance.now() - sliceStart >= YIELD_BUDGET_MS) {
        await yieldMacrotask();
        signal.throwIfAborted();
        sliceStart = performance.now();
      }
    }
    return true;
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    return false;
  } finally {
    decoder.close();
  }
}

/**
 * SQLite-backed (with bounded in-memory LRU read-through / fallback) cache for
 * cold `messageFeedback/list` results keyed by `(sessionId, size, mtime)`.
 */
export class FeedbackCache {
  private readonly lru = new Map<string, FeedbackEntry>();
  private readonly generations = new Map<string, number>();
  readonly inflight = new Map<string, InflightCall<unknown>>();
  private readonly shared: SharedFeedbackDb | undefined;
  private disposed = false;

  constructor(private readonly indexPath?: string) {
    if (indexPath !== undefined) {
      let bucket = SHARED_FEEDBACK_DBS.get(indexPath);
      if (bucket === undefined) {
        bucket = { refs: 0 };
        SHARED_FEEDBACK_DBS.set(indexPath, bucket);
      }
      bucket.refs += 1;
      this.shared = bucket;
    }
  }

  private openDb(): DatabaseSync | undefined {
    if (this.disposed || this.indexPath === undefined || this.shared === undefined) {
      return undefined;
    }
    if (this.shared.db !== undefined) return this.shared.db;
    try {
      mkdirSync(dirname(this.indexPath), { recursive: true });
      const db = new DatabaseSync(this.indexPath);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec(FEEDBACK_DDL);
      this.shared.db = db;
      return db;
    } catch {
      return undefined;
    }
  }

  generationOf(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  get(sessionId: string, size: number, mtime: number): readonly unknown[] | undefined {
    if (this.disposed) return undefined;
    const mem = this.lru.get(sessionId);
    if (mem !== undefined && mem.size === size && mem.mtime === mtime) {
      setBoundedLru(this.lru, sessionId, mem, MAX_FEEDBACK_LRU);
      return mem.items;
    }
    const db = this.openDb();
    if (db === undefined) return undefined;
    try {
      const row = db
        .prepare("SELECT size, mtime, items_json FROM feedback_cache WHERE session_id = ?")
        .get(sessionId) as { size: number; mtime: number; items_json: string } | undefined;
      if (row === undefined || row.size !== size || row.mtime !== mtime) return undefined;
      const parsed: unknown = JSON.parse(row.items_json);
      if (!Array.isArray(parsed)) return undefined;
      const items = parsed as readonly unknown[];
      setBoundedLru(this.lru, sessionId, { size, mtime, items }, MAX_FEEDBACK_LRU);
      return items;
    } catch {
      return undefined;
    }
  }

  set(sessionId: string, size: number, mtime: number, items: readonly unknown[]): void {
    if (this.disposed) return;
    setBoundedLru(this.lru, sessionId, { size, mtime, items }, MAX_FEEDBACK_LRU);
    const db = this.openDb();
    if (db === undefined) return;
    try {
      db.prepare(
        "INSERT OR REPLACE INTO feedback_cache (session_id, size, mtime, items_json) VALUES (?, ?, ?, ?)",
      ).run(sessionId, size, mtime, JSON.stringify(items));
    } catch {
      // Non-fatal: in-memory LRU still holds the entry.
    }
  }

  invalidate(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    this.lru.delete(sessionId);
    const db = this.openDb();
    if (db === undefined) return;
    try {
      db.prepare("DELETE FROM feedback_cache WHERE session_id = ?").run(sessionId);
    } catch {
      // Non-fatal: file size/mtime also changes on durable mutation.
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.inflight.values()) entry.controller.abort();
    this.inflight.clear();
    this.lru.clear();
    this.generations.clear();
    if (this.indexPath !== undefined && this.shared !== undefined) {
      this.shared.refs -= 1;
      if (this.shared.refs <= 0) {
        try {
          this.shared.db?.close();
        } catch {
          // Closing an already-closed handle is harmless.
        }
        this.shared.db = undefined;
        if (SHARED_FEEDBACK_DBS.get(this.indexPath) === this.shared) {
          SHARED_FEEDBACK_DBS.delete(this.indexPath);
        }
      }
    }
  }
}

/**
 * In-flight coalescer for `dshMnemon/settings` and bounded in-memory LRU cache
 * for cold `dshMnemon/read` calls keyed by `(principal, sessionId, payload)` and
 * validated against `(size, mtime, revision)`.
 */
export class MnemonColdCache {
  readonly inflightSettings = new Map<string, InflightCall<unknown>>();
  readonly inflightReads = new Map<string, InflightCall<unknown>>();
  private readonly readLru = new Map<string, MnemonReadEntry>();
  private globalGen = 0;
  private readonly sessionGens = new Map<string, number>();
  private disposed = false;

  snapshotGenerations(sessionId: string): { readonly global: number; readonly session: number } {
    return {
      global: this.globalGen,
      session: this.sessionGens.get(sessionId) ?? 0,
    };
  }

  isCurrent(
    sessionId: string,
    snapshot: { readonly global: number; readonly session: number },
  ): boolean {
    return (
      !this.disposed &&
      this.globalGen === snapshot.global &&
      (this.sessionGens.get(sessionId) ?? 0) === snapshot.session
    );
  }

  getRead(key: string, identity: MnemonReadIdentity, now = Date.now()): unknown {
    if (this.disposed) return undefined;
    const entry = this.readLru.get(key);
    if (entry === undefined) return undefined;
    if (
      now - entry.cachedAt >= MNEMON_READ_TTL_MS ||
      entry.size !== identity.size ||
      entry.mtime !== identity.mtime ||
      entry.revision !== identity.revision
    ) {
      this.readLru.delete(key);
      return undefined;
    }
    setBoundedLru(this.readLru, key, entry, MAX_MNEMON_READ_LRU);
    return entry.response;
  }

  setRead(
    key: string,
    sessionId: string,
    identity: MnemonReadIdentity,
    response: unknown,
    now = Date.now(),
  ): void {
    if (this.disposed) return;
    setBoundedLru(
      this.readLru,
      key,
      {
        sessionId,
        size: identity.size,
        mtime: identity.mtime,
        revision: identity.revision,
        cachedAt: now,
        response,
      },
      MAX_MNEMON_READ_LRU,
    );
  }

  invalidateSession(sessionId: string): void {
    this.sessionGens.set(sessionId, (this.sessionGens.get(sessionId) ?? 0) + 1);
    for (const [key, entry] of this.readLru) {
      if (entry.sessionId === sessionId) this.readLru.delete(key);
    }
  }

  invalidateAll(): void {
    this.globalGen += 1;
    this.readLru.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.inflightSettings.values()) entry.controller.abort();
    for (const entry of this.inflightReads.values()) entry.controller.abort();
    this.inflightSettings.clear();
    this.inflightReads.clear();
    this.readLru.clear();
    this.sessionGens.clear();
  }
}
