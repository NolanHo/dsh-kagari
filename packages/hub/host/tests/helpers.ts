/**
 * In-memory stand-ins for the host facilities the hub consumes: a table, a
 * domain handle, and (in the route tests) node's request and response faces.
 *
 * These are test doubles for a facility the plugin reaches structurally, so
 * they carry only the operations the plugin calls — nothing about which
 * backend serves the real entries.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HubDomainHandle, HubTable } from "../src/domain.ts";

/** One in-memory table standing in for a durable one. */
export function memoryTable<V>(): HubTable<V> {
  const rows = new Map<string, V>();
  return {
    get: (key) => rows.get(key),
    entries: () => rows.entries(),
    keys: () => rows.keys(),
    put: async (key, value) => {
      rows.set(key, value);
    },
    update: async (key, next) => {
      const current = rows.get(key);
      if (current === undefined) throw new Error(`missing ${key}`);
      const value = next(current);
      rows.set(key, value);
      return value;
    },
    delete: async (key) => {
      rows.delete(key);
    },
  };
}

/** One in-memory domain handle. */
export function memoryDomain(): HubDomainHandle {
  const tables = new Map<string, HubTable<never>>();
  return {
    table<V>(name: string): HubTable<V> {
      let table = tables.get(name);
      if (table === undefined) {
        table = memoryTable<V>() as HubTable<never>;
        tables.set(name, table);
      }
      return table as HubTable<V>;
    },
    close: async () => {},
  };
}

/**
 * One domain whose receipt deletes fail a few times and then work, so a test
 * can tell "the failure was tolerated" from "the failure was permanent".
 */
export function flakyReceiptDeletes(failures: number): HubDomainHandle {
  const domain = memoryDomain();
  let remaining = failures;
  return {
    table<V>(name: string): HubTable<V> {
      const table = domain.table<V>(name);
      if (name !== "receipts") return table;
      return {
        ...table,
        delete: async (key: string) => {
          if (remaining > 0) {
            remaining -= 1;
            throw new Error("storage is briefly read-only");
          }
          await table.delete(key);
        },
      };
    },
    close: () => domain.close(),
  };
}

/**
 * One domain whose receipt deletes always fail: the storage contract lets the
 * two tables fail independently, and a removal must not depend on cleaning up
 * an idempotency receipt.
 */
export function failingReceiptDeletes(): HubDomainHandle {
  const domain = memoryDomain();
  return {
    table<V>(name: string): HubTable<V> {
      const table = domain.table<V>(name);
      if (name !== "receipts") return table;
      return {
        ...table,
        delete: async () => {
          throw new Error("storage is read-only");
        },
      };
    },
    close: () => domain.close(),
  };
}

/** One fake request: whatever node facts the routes read, and an optional body. */
export function fakeRequest(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): IncomingMessage {
  const body = options.body === undefined ? [] : [Buffer.from(options.body, "utf8")];
  return {
    url: options.url,
    method: options.method ?? "GET",
    headers: options.headers ?? { host: "127.0.0.1:3097" },
    async *[Symbol.asyncIterator]() {
      for (const chunk of body) yield chunk;
    },
  } as unknown as IncomingMessage;
}

/** What the fake response recorded. */
export interface FakeResponseLog {
  status: number | undefined;
  headers: Record<string, unknown>;
  chunks: string[];
  ended: boolean;
  destroyed: boolean;
  /** Emit one event to the listeners the route registered. */
  emit(event: "close" | "error" | "drain"): void;
  /** The JSON body of an answered request. */
  json(): unknown;
  /** Everything the route wrote, concatenated. */
  text(): string;
}

/**
 * One fake response.
 * @param writeResults - what successive `write` calls report; the last value
 * repeats. `false` is the node signal "buffer full, wait for drain".
 */
export function fakeResponse(writeResults: readonly boolean[] = [true]): {
  response: ServerResponse;
  log: FakeResponseLog;
} {
  const listeners = new Map<string, Array<() => void>>();
  const chunks: string[] = [];
  let status: number | undefined;
  let headers: Record<string, unknown> = {};
  let ended = false;
  let destroyed = false;
  let writeIndex = 0;
  const log: FakeResponseLog = {
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    get chunks() {
      return chunks;
    },
    get ended() {
      return ended;
    },
    get destroyed() {
      return destroyed;
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    json() {
      return JSON.parse(chunks.join("")) as unknown;
    },
    text() {
      return chunks.join("");
    },
  };
  const response = {
    get destroyed() {
      return destroyed;
    },
    get writableEnded() {
      return ended;
    },
    writeHead(nextStatus: number, nextHeaders: Record<string, unknown> = {}) {
      status = nextStatus;
      headers = nextHeaders;
      return response;
    },
    write(chunk: string): boolean {
      if (destroyed) return false;
      chunks.push(chunk);
      const allowed = writeResults[Math.min(writeIndex, writeResults.length - 1)] ?? true;
      writeIndex += 1;
      return allowed;
    },
    end(chunk?: string) {
      if (chunk !== undefined) chunks.push(chunk);
      ended = true;
      return response;
    },
    destroy() {
      destroyed = true;
      for (const listener of listeners.get("close") ?? []) listener();
      return response;
    },
    on(event: string, listener: () => void) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return response;
    },
  };
  return { response: response as unknown as ServerResponse, log };
}
