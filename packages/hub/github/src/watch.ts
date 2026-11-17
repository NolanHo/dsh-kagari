/**
 * The watch registry: which threads the poller follows, and how far it has
 * read each one. One small JSON file, written atomically, so a crash never
 * leaves a half-written registry and a watch is never lost silently.
 *
 * @module dsh-hub-github/watch
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** One watched thread. */
export interface Watch {
  /** `owner/name`. */
  readonly repo: string;
  /** Issue or pull request number. */
  readonly number: number;
  /** Why the agent asked for this watch; shown to the human nowhere, kept for audits. */
  readonly note?: string;
  /** Epoch ms the watch was created. */
  readonly addedAt: number;
  /** ISO timestamp of the last comment already delivered. */
  lastSeenAt: string;
  /** Last observed thread state. */
  lastState?: string;
  /** Last observed merge fact. */
  lastMerged?: boolean;
}

/** The persisted registry document. */
interface RegistryFile {
  readonly version: 1;
  readonly watches: Watch[];
}

/** Read/write one registry file. */
export class WatchRegistry {
  readonly #path: string;

  /**
   * @param directory - the plugin's state directory.
   */
  constructor(directory: string) {
    this.#path = join(directory, "watches.json");
  }

  /** Path of the backing file, for diagnostics. */
  get path(): string {
    return this.#path;
  }

  /**
   * Load the registry; a missing or unreadable file is an empty registry.
   * @returns the watches currently persisted.
   */
  async load(): Promise<Watch[]> {
    try {
      const text = await readFile(this.#path, "utf8");
      const parsed = JSON.parse(text) as RegistryFile;
      return Array.isArray(parsed.watches) ? parsed.watches : [];
    } catch {
      return [];
    }
  }

  /**
   * Persist the registry atomically.
   * @param watches - the full set.
   */
  async save(watches: readonly Watch[]): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    const body: RegistryFile = { version: 1, watches: [...watches] };
    const temporary = `${this.#path}.${String(process.pid)}.tmp`;
    await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.#path);
  }
}
