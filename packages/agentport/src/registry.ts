import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentPortChildRecord } from "./types.ts";

interface RegistryFile {
  readonly version: 1;
  readonly children: Record<string, AgentPortChildRecord>;
}

export interface RegistryLoggerLike {
  warn?(message: string): void;
}

/**
 * Durable childId -> product-session mapping. The child Session log is the
 * conversation's source of truth; this registry only remembers which product
 * session to reattach after the host restarts.
 */
export class AgentPortRegistry {
  readonly #path: string;
  readonly #logger?: RegistryLoggerLike;
  readonly #records = new Map<string, AgentPortChildRecord>();
  #writing: Promise<void> = Promise.resolve();

  constructor(path?: string, logger?: RegistryLoggerLike) {
    const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
    this.#path = path ?? join(home, "agentport", "sessions.json");
    this.#logger = logger;
  }

  get path(): string {
    return this.#path;
  }

  async load(): Promise<void> {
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
    for (const [childId, record] of Object.entries(parsed.children)) {
      if (!isChildRecord(record) || record.childId !== childId) {
        this.#records.clear();
        await this.#backupCorrupt(`invalid child record for "${childId}"`);
        return;
      }
      this.#records.set(childId, record);
    }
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
    return this.#records.get(childId);
  }

  list(): AgentPortChildRecord[] {
    return [...this.#records.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  set(record: AgentPortChildRecord): Promise<void> {
    this.#records.set(record.childId, record);
    return this.#flush();
  }

  delete(childId: string): Promise<void> {
    if (!this.#records.delete(childId)) return this.#writing;
    return this.#flush();
  }

  #flush(): Promise<void> {
    this.#writing = this.#writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
        const temp = `${this.#path}.${process.pid}.tmp`;
        const body: RegistryFile = {
          version: 1,
          children: Object.fromEntries(this.#records),
        };
        await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
        await chmod(temp, 0o600);
        await rename(temp, this.#path);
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
