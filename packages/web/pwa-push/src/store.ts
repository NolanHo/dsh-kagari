/**
 * The plugin's own durable state: the VAPID key pair it signs pushes with and
 * the registry of browser endpoints it delivers to.
 *
 * Both live as 0600 JSON files under the configured state directory (0700) and
 * are written atomically (temp file + rename), so a crash leaves the previous
 * complete document rather than a truncated one. Nothing here touches session
 * data: the registry is the plugin's own, and losing it only costs the devices'
 * re-registration.
 * @module dsh-pwa-push/store
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** AES128GCM key material a browser hands out for one subscription. */
export interface StoredPushKeys {
  /** The subscription's public key (base64url, uncompressed P-256 point). */
  p256dh: string;
  /** The subscription's authentication secret (base64url, 16 bytes). */
  auth: string;
}

/** One browser endpoint this deployment delivers to. */
export interface StoredSubscription {
  /** The push service URL the browser issued; its origin names the service. */
  endpoint: string;
  keys: StoredPushKeys;
  /** Epoch ms the endpoint was first registered. */
  createdAt: number;
  /** Epoch ms of the last successful delivery, when known. */
  lastSentAt?: number;
  /** User agent the registering page reported, for the operator's bookkeeping. */
  userAgent?: string;
}

/** The VAPID key pair Web Push signs with, exactly as generated. */
export interface VapidKeyPair {
  /** Base64url public key the page passes to `pushManager.subscribe`. */
  publicKey: string;
  /** Base64url private key, never leaves the host. */
  privateKey: string;
}

/** A JSON document store backed by one file written atomically. */
class JsonFile<T> {
  /**
   * @param path - the absolute file path holding the document.
   */
  constructor(readonly path: string) {}

  /**
   * Read the document, tolerating "not written yet".
   * @returns the parsed document, or `undefined` when the file does not exist.
   */
  async read(): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as T;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /**
   * Replace the document atomically.
   * @param value - the complete document to persist.
   */
  async write(value: T): Promise<void> {
    await mkdir(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

/**
 * Whether an fs error is a missing-file condition.
 * @param error - the caught value.
 * @returns true for ENOENT.
 */
function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return (error as { code?: unknown }).code === "ENOENT";
}

/** The subscription registry, serialized through one in-process promise chain. */
export class SubscriptionStore {
  private readonly file: JsonFile<StoredSubscription[]>;
  private chain: Promise<unknown> = Promise.resolve();

  /**
   * @param stateDir - the plugin's state directory.
   */
  constructor(stateDir: string) {
    this.file = new JsonFile<StoredSubscription[]>(join(stateDir, "subscriptions.json"));
  }

  /**
   * Every registered endpoint.
   * @returns the registry, oldest first.
   */
  async list(): Promise<StoredSubscription[]> {
    return (await this.file.read()) ?? [];
  }

  /**
   * Register an endpoint, replacing any earlier registration for the same URL.
   * @param record - the subscription the page registered.
   * @param limit - maximum endpoints to keep; the oldest are evicted past it.
   * @returns the registry after the write.
   */
  async upsert(
    record: Omit<StoredSubscription, "createdAt"> & { createdAt?: number },
    limit: number,
  ): Promise<StoredSubscription[]> {
    return this.mutate(async (current) => {
      const existing = current.find((entry) => entry.endpoint === record.endpoint);
      const next = current.filter((entry) => entry.endpoint !== record.endpoint);
      next.push({
        endpoint: record.endpoint,
        keys: record.keys,
        createdAt: existing?.createdAt ?? record.createdAt ?? Date.now(),
        userAgent: record.userAgent ?? existing?.userAgent,
        ...(existing?.lastSentAt === undefined ? {} : { lastSentAt: existing.lastSentAt }),
      });
      return next.slice(Math.max(0, next.length - limit));
    });
  }

  /**
   * Forget one endpoint (the page revoked permission, or the push service answered 410).
   * @param endpoint - the subscription URL to drop.
   * @returns the registry after the write.
   */
  async remove(endpoint: string): Promise<StoredSubscription[]> {
    return this.mutate((current) => current.filter((entry) => entry.endpoint !== endpoint));
  }

  /**
   * Record a successful delivery for one endpoint, if it is still registered.
   * @param endpoint - the endpoint that accepted the message.
   */
  async markSent(endpoint: string): Promise<void> {
    await this.mutate((current) =>
      current.map((entry) =>
        entry.endpoint === endpoint ? { ...entry, lastSentAt: Date.now() } : entry,
      ),
    );
  }

  /**
   * Serialize one read-modify-write pass against the file.
   * @param change - the transformation to apply to the current registry.
   * @returns the registry after the write.
   */
  private async mutate(
    change: (current: StoredSubscription[]) => StoredSubscription[] | Promise<StoredSubscription[]>,
  ): Promise<StoredSubscription[]> {
    const run = this.chain.then(async () => {
      const next = await change((await this.file.read()) ?? []);
      await this.file.write(next);
      return next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** The VAPID key pair, created on first use and reused afterwards. */
export class VapidStore {
  private readonly file: JsonFile<VapidKeyPair>;
  private cached: VapidKeyPair | undefined;
  private inFlight: Promise<VapidKeyPair> | undefined;

  /**
   * @param stateDir - the plugin's state directory.
   */
  constructor(stateDir: string) {
    this.file = new JsonFile<VapidKeyPair>(join(stateDir, "vapid.json"));
  }

  /**
   * Read the stored pair, or generate and persist one.
   * Concurrent cold-start callers share one in-flight operation so two
   * conflicting key pairs are never generated.
   * @param generate - the key generator (injected so tests stay deterministic).
   * @returns the pair this deployment signs with.
   */
  async ensure(generate: () => VapidKeyPair): Promise<VapidKeyPair> {
    if (this.cached !== undefined) return this.cached;
    if (this.inFlight !== undefined) return this.inFlight;
    const pending = (async (): Promise<VapidKeyPair> => {
      const stored = await this.file.read();
      if (stored !== undefined) {
        this.cached = stored;
        return stored;
      }
      const created = generate();
      await this.file.write(created);
      this.cached = created;
      return created;
    })();
    this.inFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.inFlight === pending) this.inFlight = undefined;
    }
  }
}
