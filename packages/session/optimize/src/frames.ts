// Derived Zstandard frame spans for one session log.
//
// Cold Sessions are not written while they are cold, so the span table is
// built once (in the background after the first whole-log read) and reused
// until the artifact identity changes. It stores offsets and seq ranges only:
// event bodies stay in the log.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionId } from "@deepseek-ai/dsh-session";
import {
  decompressZstdFrame,
  scanZstdFrames,
} from "@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts";

/** One addressable event frame. */
export interface FrameRow {
  readonly start: number;
  readonly end: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS frames (
     session_id TEXT NOT NULL,
     generation INTEGER NOT NULL,
     start INTEGER NOT NULL,
     end INTEGER NOT NULL,
     first_seq INTEGER NOT NULL,
     last_seq INTEGER NOT NULL,
     PRIMARY KEY (session_id, generation, start)
   ) STRICT`,
  `CREATE TABLE IF NOT EXISTS frame_meta (
     session_id TEXT PRIMARY KEY,
     generation INTEGER NOT NULL,
     size INTEGER NOT NULL,
     mtime REAL NOT NULL,
     first_seq INTEGER NOT NULL,
     last_seq INTEGER NOT NULL
   ) STRICT`,
];

const STATES = new Map<string, { db?: DatabaseSync; inflight: Set<string> }>();

interface State {
  db?: DatabaseSync;
  inflight: Set<string>;
}

function stateFor(indexPath: string): State {
  let state = STATES.get(indexPath);
  if (state === undefined) {
    state = { inflight: new Set() };
    STATES.set(indexPath, state);
  }
  return state;
}

function openDatabase(indexPath: string, state: State): DatabaseSync {
  if (state.db !== undefined) return state.db;
  mkdirSync(dirname(indexPath), { recursive: true });
  const db = new DatabaseSync(indexPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 2000");
  for (const statement of DDL) db.exec(statement);
  state.db = db;
  return db;
}

/** Reads and builds persisted frame spans for cold Session logs. */
export class FrameIndex {
  private readonly state: State;

  /** @param indexPath - the derived index database, shared with the listing index. */
  constructor(private readonly indexPath: string) {
    this.state = stateFor(indexPath);
  }

  /**
   * Read the stored spans for one artifact identity.
   * @param sessionId - stored Session identity.
   * @param generation - selected log generation.
   * @param size - artifact byte size.
   * @param mtime - artifact modification time in milliseconds.
   * @returns ordered spans, or undefined when the index is absent or stale.
   */
  lookup(
    sessionId: SessionId,
    generation: number,
    size: number,
    mtime: number,
  ): readonly FrameRow[] | undefined {
    try {
      const db = openDatabase(this.indexPath, this.state);
      const meta = db
        .prepare(
          "SELECT generation, size, mtime, first_seq, last_seq FROM frame_meta WHERE session_id = ?",
        )
        .get(sessionId) as
        | { generation: number; size: number; mtime: number; first_seq: number; last_seq: number }
        | undefined;
      if (
        meta === undefined ||
        meta.generation !== generation ||
        meta.size !== size ||
        meta.mtime !== mtime
      )
        return undefined;
      const rows = db
        .prepare(
          "SELECT start, end, first_seq, last_seq FROM frames WHERE session_id = ? AND generation = ? ORDER BY start",
        )
        .all(sessionId, generation) as Array<{
        start: number;
        end: number;
        first_seq: number;
        last_seq: number;
      }>;
      if (rows.length === 0) return undefined;
      return rows.map((row) => ({
        start: row.start,
        end: row.end,
        firstSeq: row.first_seq,
        lastSeq: row.last_seq,
      }));
    } catch {
      return undefined;
    }
  }

  /**
   * Build and persist spans from one already-read artifact. Callers schedule
   * this after serving the page; duplicate builds for one Session are dropped.
   * @param sessionId - stored Session identity.
   * @param generation - selected log generation.
   * @param bytes - complete artifact bytes.
   * @param size - artifact byte size.
   * @param mtime - artifact modification time in milliseconds.
   * @returns resolution after the rows are committed, or immediately when a build is already running.
   */
  async build(
    sessionId: SessionId,
    generation: number,
    bytes: Buffer,
    size: number,
    mtime: number,
  ): Promise<void> {
    const key = `${sessionId}\0${generation}`;
    if (this.state.inflight.has(key)) return;
    this.state.inflight.add(key);
    try {
      const scan = scanZstdFrames(bytes);
      if (scan.tornStart !== undefined || scan.frames.length <= 1) return;
      const rows: FrameRow[] = [];
      let expected: number | undefined;
      for (let index = 1; index < scan.frames.length; index += 1) {
        const frame = scan.frames[index];
        if (frame === undefined) return;
        const plain = await decompressZstdFrame(bytes.subarray(frame.start, frame.end));
        const lines = plain
          .toString("utf8")
          .split("\n")
          .filter((line) => line.length > 0);
        const first = lines[0] === undefined ? undefined : parseSeq(lines[0]);
        const lastLine = lines.at(-1);
        const last = lastLine === undefined ? undefined : parseSeq(lastLine);
        if (first === undefined || last === undefined) return;
        if (expected !== undefined && first !== expected) return;
        expected = last + 1;
        rows.push({ start: frame.start, end: frame.end, firstSeq: first, lastSeq: last });
      }
      const first = rows[0];
      const last = rows.at(-1);
      if (first === undefined || last === undefined) return;
      const db = openDatabase(this.indexPath, this.state);
      db.exec("BEGIN");
      db.prepare("DELETE FROM frames WHERE session_id = ? AND generation = ?").run(
        sessionId,
        generation,
      );
      db.prepare("DELETE FROM frame_meta WHERE session_id = ?").run(sessionId);
      const insert = db.prepare(
        "INSERT INTO frames (session_id, generation, start, end, first_seq, last_seq) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(sessionId, generation, row.start, row.end, row.firstSeq, row.lastSeq);
      }
      db.prepare(
        "INSERT INTO frame_meta (session_id, generation, size, mtime, first_seq, last_seq) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(sessionId, generation, size, mtime, first.firstSeq, last.lastSeq);
      db.exec("COMMIT");
    } catch {
      try {
        this.state.db?.exec("ROLLBACK");
      } catch {
        // The previous committed rows stay valid.
      }
    } finally {
      this.state.inflight.delete(key);
    }
  }
}

function parseSeq(line: string): number | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return undefined;
    if (!("seq" in value) || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq))
      return undefined;
    return value.seq;
  } catch {
    return undefined;
  }
}
