import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentPortChildRecord } from "./types.ts";

interface RegistryFile {
  readonly version: 1;
  readonly children: Record<string, AgentPortChildRecord>;
}

export interface RegistryLoggerLike {
  warn?(message: string): void;
}

const HOT_LRU_CAPACITY = 64;

/**
 * Durable childId -> product-session mapping backed by a lightweight SQLite
 * table (`<path>.sqlite`) with a 64-entry hot LRU so thousands of historical
 * child records do not sit permanently in V8 heap. Preserves the atomic
 * `sessions.json` mirror and corrupt-file backup contract.
 */
export class AgentPortRegistry {
  readonly #path: string;
  readonly #dbPath: string;
  readonly #logger?: RegistryLoggerLike;
  readonly #hot = new Map<string, AgentPortChildRecord>();
  #db: DatabaseSync | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(path?: string, logger?: RegistryLoggerLike) {
    const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
    this.#path = path ?? join(home, "agentport", "sessions.json");
    this.#dbPath = this.#path.endsWith(".json")
      ? `${this.#path.slice(0, -5)}.sqlite`
      : `${this.#path}.sqlite`;
    this.#logger = logger;
  }

  get path(): string {
    return this.#path;
  }

  #ensureDb(): DatabaseSync {
    if (this.#db !== undefined) return this.#db;
    const dir = dirname(this.#dbPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const isNew = !existsSync(this.#dbPath);
    const db = new DatabaseSync(this.#dbPath);
    if (isNew) {
      try {
        chmodSync(this.#dbPath, 0o600);
      } catch {
        // Best-effort permission hardening.
      }
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS children (
        child_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_children_created_at ON children(created_at);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.#db = db;
    return db;
  }

  #touchHot(record: AgentPortChildRecord): void {
    this.#hot.delete(record.childId);
    this.#hot.set(record.childId, record);
    if (this.#hot.size > HOT_LRU_CAPACITY) {
      const oldest = this.#hot.keys().next().value;
      if (oldest !== undefined) this.#hot.delete(oldest);
    }
  }

  async load(): Promise<void> {
    const db = this.#ensureDb();
    let jsonStat: { mtimeMs: number; size: number } | undefined;
    try {
      const s = statSync(this.#path);
      jsonStat = { mtimeMs: s.mtimeMs, size: s.size };
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }

    const stamp = `${jsonStat.size}:${Math.trunc(jsonStat.mtimeMs)}`;
    const prevStampRow = db.prepare("SELECT value FROM meta WHERE key = 'json_stamp'").get() as
      | { value?: string }
      | undefined;
    if (prevStampRow?.value === stamp) {
      // SQLite store is already synchronized with sessions.json; skip V8 JSON parse.
      return;
    }

    let raw: string;
    try {
      raw = await readFile(this.#path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.#backupCorrupt(`invalid JSON: ${detail}`);
      return;
    }
    if (!isRegistryFile(parsed)) {
      await this.#backupCorrupt("invalid registry schema");
      return;
    }
    const entries = Object.entries(parsed.children);
    for (const [childId, record] of entries) {
      if (!isChildRecord(record) || record.childId !== childId) {
        this.#hot.clear();
        await this.#backupCorrupt(`invalid child record for "${childId}"`);
        return;
      }
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM children");
      const insert = db.prepare(
        "INSERT INTO children (child_id, created_at, record_json) VALUES (?, ?, ?)",
      );
      for (const [childId, record] of entries) {
        insert.run(childId, record.createdAt, JSON.stringify(record));
      }
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('json_stamp', ?)").run(stamp);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    this.#hot.clear();
  }

  async #backupCorrupt(reason: string): Promise<void> {
    const backupPath = `${this.#path}.corrupt-${Date.now()}`;
    try {
      await rename(this.#path, backupPath);
      this.#warn(
        `agentport: registry "${this.#path}" is corrupt (${reason}); backed up to "${backupPath}"`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#warn(
        `agentport: registry "${this.#path}" is corrupt (${reason}); failed to back up to "${backupPath}": ${detail}`,
      );
    }
  }

  #warn(message: string): void {
    if (typeof this.#logger?.warn === "function") {
      this.#logger.warn(message);
    } else {
      console.warn(message);
    }
  }

  get(childId: string): AgentPortChildRecord | undefined {
    const cached = this.#hot.get(childId);
    if (cached !== undefined) {
      this.#touchHot(cached);
      return cached;
    }
    if (this.#db === undefined && !existsSync(this.#dbPath)) return undefined;
    const row = this.#ensureDb()
      .prepare("SELECT record_json FROM children WHERE child_id = ?")
      .get(childId) as { record_json?: string } | undefined;
    if (row?.record_json === undefined) return undefined;
    try {
      const record = JSON.parse(row.record_json) as AgentPortChildRecord;
      this.#touchHot(record);
      return record;
    } catch {
      return undefined;
    }
  }

  list(): AgentPortChildRecord[] {
    if (this.#db === undefined && !existsSync(this.#dbPath)) return [];
    const rows = this.#ensureDb()
      .prepare("SELECT record_json FROM children ORDER BY created_at ASC")
      .all() as Array<{ record_json: string }>;
    const out: AgentPortChildRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as AgentPortChildRecord);
      } catch {
        // Ignore malformed row.
      }
    }
    return out;
  }

  set(record: AgentPortChildRecord): Promise<void> {
    const db = this.#ensureDb();
    db.prepare(
      "INSERT OR REPLACE INTO children (child_id, created_at, record_json) VALUES (?, ?, ?)",
    ).run(record.childId, record.createdAt, JSON.stringify(record));
    this.#touchHot(record);
    return this.#flush();
  }

  delete(childId: string): Promise<void> {
    this.#hot.delete(childId);
    if (this.#db === undefined && !existsSync(this.#dbPath)) return this.#writing;
    const res = this.#ensureDb().prepare("DELETE FROM children WHERE child_id = ?").run(childId);
    if (res.changes === 0) return this.#writing;
    return this.#flush();
  }

  close(): void {
    this.#hot.clear();
    if (this.#db !== undefined) {
      try {
        this.#db.close();
      } catch {
        // Best-effort close.
      }
      this.#db = undefined;
    }
  }

  #flush(): Promise<void> {
    this.#writing = this.#writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
        const temp = `${this.#path}.${process.pid}.tmp`;
        const rows = this.#ensureDb()
          .prepare("SELECT child_id, record_json FROM children ORDER BY created_at ASC")
          .all() as Array<{ child_id: string; record_json: string }>;
        const children: Record<string, AgentPortChildRecord> = {};
        for (const row of rows) {
          children[row.child_id] = JSON.parse(row.record_json) as AgentPortChildRecord;
        }
        const body: RegistryFile = {
          version: 1,
          children,
        };
        await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
        await chmod(temp, 0o600);
        await rename(temp, this.#path);
        try {
          const s = statSync(this.#path);
          const stamp = `${s.size}:${Math.trunc(s.mtimeMs)}`;
          this.#ensureDb()
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('json_stamp', ?)")
            .run(stamp);
        } catch {
          // Best-effort stamp update.
        }
      });
    return this.#writing;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isChildRecord(value: unknown): value is AgentPortChildRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Partial<Record<keyof AgentPortChildRecord, unknown>>;
  return (
    typeof r.childId === "string" &&
    r.childId !== "" &&
    typeof r.parentId === "string" &&
    typeof r.adapter === "string" &&
    r.adapter !== "" &&
    typeof r.remoteId === "string" &&
    typeof r.cwd === "string" &&
    typeof r.label === "string" &&
    typeof r.createdAt === "number" &&
    Number.isFinite(r.createdAt)
  );
}

function isRegistryFile(value: unknown): value is RegistryFile {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { version?: unknown; children?: unknown };
  return (
    candidate.version === 1 &&
    typeof candidate.children === "object" &&
    candidate.children !== null &&
    !Array.isArray(candidate.children)
  );
}
