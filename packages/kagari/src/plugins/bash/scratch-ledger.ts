/**
 * Scratch ledger for local python/node scripts executed through `bash`.
 *
 * The ledger owns metadata only: a file's bytes, owner, language and last use.
 * Script text stays in the scratch file. A failed ledger must not hide a
 * finished execution, so callers treat it as best-effort observability; GC is
 * the one operation that also deletes files, and it only removes rows it owns.
 * @module plugins/bash/scratch-ledger
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export interface ScratchEntry {
  readonly executionId: string;
  readonly ownerSession: string;
  readonly language: string;
  readonly path: string;
  readonly bytes: number;
  readonly digest: string;
  readonly now: number;
}

export interface ScratchFingerprint {
  readonly bytes: number;
  readonly digest: string;
}

interface ScratchRow {
  readonly execution_id: string;
  readonly path: string;
  readonly bytes: number;
  readonly last_used_at: number;
}

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close?: () => void;
}

type SqliteDatabaseConstructor = new (path: string) => SqliteDatabaseLike;

const require = createRequire(import.meta.url);
let DatabaseSync: SqliteDatabaseConstructor | undefined;
try {
  const sqlite = require("node:sqlite") as { DatabaseSync?: SqliteDatabaseConstructor };
  DatabaseSync = sqlite.DatabaseSync;
} catch {
  // Older Node lines may not expose the built-in module; scratch still runs,
  // only its metadata ledger is unavailable.
  DatabaseSync = undefined;
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024 * 1024;

const databases = new Map<string, SqliteDatabaseLike>();

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    // EPERM means the process is alive under another user; ESRCH means dead.
    return code === "ESRCH";
  }
}

function reclaimStaleActiveRows(db: SqliteDatabaseLike): void {
  const activePids = db
    .prepare("SELECT DISTINCT owner_pid FROM scratch WHERE active = 1")
    .all() as Array<{ readonly owner_pid?: unknown }>;
  const deadPids: number[] = [];
  for (const row of activePids) {
    const pid = Number(row?.owner_pid ?? 0);
    if (pid === 0 || isPidDead(pid)) {
      deadPids.push(pid);
    }
  }
  if (deadPids.length === 0) return;
  const reset = db.prepare("UPDATE scratch SET active = 0 WHERE active = 1 AND owner_pid = ?");
  for (const pid of deadPids) {
    reset.run(pid);
  }
}

function open(root: string): SqliteDatabaseLike {
  const known = databases.get(root);
  if (known !== undefined) return known;
  if (DatabaseSync === undefined) throw new Error("scratch ledger requires node:sqlite");
  mkdirSync(root, { recursive: true });
  const database = new DatabaseSync(join(root, "ledger.sqlite"));
  try {
    try {
      database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    } catch {
      // Best-effort for in-memory or restricted filesystem environments.
    }
    database.exec(`
      CREATE TABLE IF NOT EXISTS scratch (
        execution_id TEXT PRIMARY KEY,
        owner_session TEXT NOT NULL,
        language TEXT NOT NULL,
        path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        owner_pid INTEGER NOT NULL DEFAULT 0
      )
    `);
    const columns = database.prepare("PRAGMA table_info(scratch)").all() as Array<{
      readonly name?: unknown;
    }>;
    if (!columns.some((column) => column?.name === "owner_pid")) {
      database.exec("ALTER TABLE scratch ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0");
    }
    reclaimStaleActiveRows(database);
  } catch (error) {
    try {
      database.close?.();
    } catch {
      // Ignore close error while surfacing initialization failure.
    }
    throw error;
  }
  databases.set(root, database);
  return database;
}

/** Close and evict all cached scratch ledger SQLite handles. */
export function closeScratchLedgers(): void {
  for (const [root, db] of [...databases.entries()]) {
    databases.delete(root);
    try {
      db.close?.();
    } catch {
      // Best-effort close on teardown.
    }
  }
}

function rows(db: SqliteDatabaseLike): ScratchRow[] {
  return db
    .prepare(
      "SELECT execution_id, path, bytes, last_used_at FROM scratch WHERE active = 0 ORDER BY last_used_at ASC",
    )
    .all() as ScratchRow[];
}

function remove(db: SqliteDatabaseLike, row: ScratchRow): void {
  try {
    if (existsSync(row.path)) unlinkSync(row.path);
  } catch {
    // The file is already gone; the row still has to disappear.
  }
  db.prepare("DELETE FROM scratch WHERE execution_id = ?").run(row.execution_id);
}

/**
 * Record one materialized script as active.
 * @param root - scratch root.
 * @param entry - execution metadata.
 */
export function recordScratch(root: string, entry: ScratchEntry): void {
  try {
    const db = open(root);
    db.prepare(`
      INSERT INTO scratch (execution_id, owner_session, language, path, bytes, digest, created_at, last_used_at, active, owner_pid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(execution_id) DO UPDATE SET
        owner_session = excluded.owner_session,
        language = excluded.language,
        path = excluded.path,
        bytes = excluded.bytes,
        digest = excluded.digest,
        last_used_at = excluded.last_used_at,
        active = 1,
        owner_pid = excluded.owner_pid
    `).run(
      entry.executionId,
      entry.ownerSession,
      entry.language,
      entry.path,
      entry.bytes,
      entry.digest,
      entry.now,
      entry.now,
      process.pid,
    );
  } catch {
    // The script already ran; ledger absence must not turn it into a failure.
  }
}

/**
 * Mark one script terminal and reclaim eligible rows.
 * @param root - scratch root.
 * @param executionId - call identity.
 */
export function settleScratch(root: string, executionId: string): void {
  try {
    const db = open(root);
    db.prepare("UPDATE scratch SET active = 0, last_used_at = ? WHERE execution_id = ?").run(
      Date.now(),
      executionId,
    );
    collect(db);
  } catch {
    // Best-effort observability; the execution result is already authoritative.
  }
}

/** Reclaim expired or over-budget inactive scripts. */
export function collectScratch(root: string): void {
  try {
    collect(open(root));
  } catch {
    // A missing or locked ledger has nothing to reclaim safely.
  }
}

function collect(db: SqliteDatabaseLike): void {
  const now = Date.now();
  const all = rows(db);
  let total = all.reduce((sum, row) => sum + Number(row.bytes), 0);
  for (const row of all) {
    const expired = now - Number(row.last_used_at) > RETENTION_MS;
    const over = total > MAX_BYTES;
    if (!expired && !over) continue;
    remove(db, row);
    total -= Number(row.bytes);
  }
}

/**
 * Digest and size one script for the ledger.
 * @param text - script source.
 * @returns byte count and sha256 digest.
 */
export function fingerprint(text: string): ScratchFingerprint {
  return {
    bytes: Buffer.byteLength(text),
    digest: createHash("sha256").update(text).digest("hex"),
  };
}
