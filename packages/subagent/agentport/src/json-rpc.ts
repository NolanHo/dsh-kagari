import type { Readable, Writable } from "node:stream";

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

type NotificationHandler = (method: string, params: unknown) => void;
type RequestHandler = (method: string, params: unknown) => Promise<unknown>;

/** Transport surface a managed product process must expose. */
export interface JsonRpcTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly done: Promise<unknown>;
  close(): void;
}

/**
 * Minimal newline-delimited JSON-RPC 2.0 peer over a child's stdio. Product
 * adapters own method semantics; this class owns framing and correlation.
 */
export class JsonRpcPeer {
  readonly #transport: JsonRpcTransport;
  readonly #stdin: Writable;
  readonly #pending = new Map<string, Pending>();
  readonly #notifications = new Set<NotificationHandler>();
  readonly #requests = new Map<string, RequestHandler>();
  #nextId = 0;
  #buffer = "";
  #closed = false;

  constructor(transport: JsonRpcTransport) {
    this.#transport = transport;
    this.#stdin = transport.stdin;
    transport.stdout.setEncoding("utf8");
    transport.stdout.on("data", (chunk: string) => this.#onData(chunk));
    transport.done.then(
      () => this.#failPending(new Error("JSON-RPC peer exited")),
      (error: unknown) =>
        this.#failPending(error instanceof Error ? error : new Error(String(error))),
    );
  }

  onNotification(handler: NotificationHandler): void {
    this.#notifications.add(handler);
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.#requests.set(method, handler);
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("JSON-RPC peer is closed"));
    const id = `req_${++this.#nextId}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const pending: Pending = {
      resolve: (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    const onAbort = (): void => {
      this.#pending.delete(id);
      reject(new Error(`JSON-RPC request "${method}" aborted`));
    };
    if (signal?.aborted) return Promise.reject(new Error(`JSON-RPC request "${method}" aborted`));
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#pending.set(id, pending);
    try {
      this.#write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.#pending.delete(id);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  notify(method: string, params?: unknown): void {
    this.#write(
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params },
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#failPending(new Error("JSON-RPC peer closed"));
    this.#transport.close();
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const index = this.#buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line === "") continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      this.#onFrame(frame);
    }
  }

  #onFrame(frame: unknown): void {
    if (typeof frame !== "object" || frame === null) return;
    const candidate = frame as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
    if (typeof candidate.id === "string" && typeof candidate.method === "string") {
      void this.#onServerRequest(candidate.id, candidate.method, candidate.params);
      return;
    }
    if (typeof candidate.id === "string") {
      const pending = this.#pending.get(candidate.id);
      if (pending === undefined) return;
      this.#pending.delete(candidate.id);
      if (candidate.error !== undefined) {
        pending.reject(toError(candidate.error));
        return;
      }
      pending.resolve(candidate.result);
      return;
    }
    if (typeof candidate.method === "string") {
      for (const handler of this.#notifications) {
        handler(candidate.method, candidate.params);
      }
    }
  }

  async #onServerRequest(id: string, method: string, params: unknown): Promise<void> {
    const handler = this.#requests.get(method);
    if (handler === undefined) {
      this.#write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `unsupported request: ${method}` },
      });
      return;
    }
    try {
      const result = await handler(method, params);
      this.#write({ jsonrpc: "2.0", id, result });
    } catch (error) {
      this.#write({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  #write(frame: object): void {
    this.#stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

function toError(value: unknown): Error {
  if (typeof value === "object" && value !== null && "message" in value) {
    return new Error(typeof value.message === "string" ? value.message : "JSON-RPC error");
  }
  return new Error(typeof value === "string" ? value : "JSON-RPC error");
}
