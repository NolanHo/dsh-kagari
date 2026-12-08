import type { Readable, Writable } from "node:stream";
import { AgentPortError } from "./error.ts";

type JsonRpcId = string | number;

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

interface Pending {
  readonly method: string;
  readonly label?: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

type NotificationHandler = (method: string, params: unknown) => void;
type RequestHandler = (method: string, params: unknown) => Promise<unknown>;

/** Per-request cancellation and deadline options. */
export interface JsonRpcRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly label?: string;
}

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
  readonly #pending = new Map<JsonRpcId, Pending>();
  readonly #notifications = new Set<NotificationHandler>();
  readonly #requests = new Map<string, RequestHandler>();
  #nextId = 0;
  #buffer = "";
  #closed = false;

  constructor(transport: JsonRpcTransport) {
    this.#transport = transport;
    this.#stdin = transport.stdin;
    const onStreamError =
      (stream: "stdin" | "stdout") =>
      (error: Error): void => {
        if (this.#closed) return;
        this.#closed = true;
        this.#failPending(
          new AgentPortError(
            "AGENTPORT_PROTOCOL_ERROR",
            `JSON-RPC peer ${stream} error: ${error.message}`,
            { stage: "peer", cause: error },
          ),
        );
        this.#transport.close();
      };
    transport.stdin.on("error", onStreamError("stdin"));
    transport.stdout.on("error", onStreamError("stdout"));
    transport.stdout.setEncoding("utf8");
    transport.stdout.on("data", (chunk: string) => this.#onData(chunk));
    transport.done.then(
      () =>
        this.#failPending(
          new AgentPortError("AGENTPORT_PROTOCOL_ERROR", "JSON-RPC peer exited", {
            stage: "peer",
          }),
        ),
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

  /**
   * Send one correlated request.
   *
   * The third argument accepts either the historical `AbortSignal` or the
   * timeout/label options. Omitting it keeps the unbounded, signal-less
   * behavior older callers relied on.
   */
  request(
    method: string,
    params: unknown,
    options: JsonRpcRequestOptions | AbortSignal = {},
  ): Promise<unknown> {
    const settings: JsonRpcRequestOptions = "aborted" in options ? { signal: options } : options;
    const { signal, timeoutMs, label } = settings;
    if (this.#closed || this.#stdin.destroyed || this.#stdin.writableEnded) {
      return Promise.reject(new Error("JSON-RPC peer is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`JSON-RPC request "${method}" aborted`));
    }
    const id = `req_${++this.#nextId}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const pending: Pending = {
      method,
      label,
      resolve: (value) => {
        cleanup();
        resolve(value);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    };
    const onAbort = (): void => {
      this.#pending.delete(id);
      pending.reject(new Error(`JSON-RPC request "${method}" aborted`));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(
        () => {
          this.#pending.delete(id);
          const name = label ?? method;
          pending.reject(
            new AgentPortError(
              "AGENTPORT_REQUEST_TIMEOUT",
              `JSON-RPC request "${name}" timed out after ${timeoutMs}ms`,
              {
                stage: name,
                details: { method, timeoutMs },
              },
            ),
          );
        },
        Math.max(0, timeoutMs),
      );
    }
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
    if (isJsonRpcId(candidate.id) && typeof candidate.method === "string") {
      void this.#onServerRequest(candidate.id, candidate.method, candidate.params);
      return;
    }
    if (isJsonRpcId(candidate.id)) {
      const pending = this.#pending.get(candidate.id);
      if (pending === undefined) return;
      this.#pending.delete(candidate.id);
      if (candidate.error !== undefined) {
        pending.reject(toRequestError(candidate.error, pending));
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

  async #onServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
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
    if (this.#closed || this.#stdin.destroyed || this.#stdin.writableEnded) return;
    this.#stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

/**
 * Preserve the JSON-RPC error frame's `code` and `data` instead of flattening
 * it to a bare Error. Some app-server failures carry the useful diagnosis in
 * `data`, and callers branch on the numeric code.
 */
function toRequestError(value: unknown, pending: Pending): AgentPortError {
  const name = pending.label ?? pending.method;
  if (typeof value === "object" && value !== null) {
    const code = "code" in value ? value.code : undefined;
    const data = "data" in value ? value.data : undefined;
    const message =
      "message" in value && typeof value.message === "string"
        ? value.message
        : `JSON-RPC request "${name}" failed`;
    const details: Record<string, unknown> = { method: pending.method };
    if (code !== undefined) details.jsonRpcCode = code;
    if (data !== undefined) details.jsonRpcData = data;
    return new AgentPortError("AGENTPORT_JSON_RPC_ERROR", message, {
      stage: name,
      details,
    });
  }
  return new AgentPortError(
    "AGENTPORT_JSON_RPC_ERROR",
    typeof value === "string" ? value : `JSON-RPC request "${name}" failed`,
    { stage: name, details: { method: pending.method } },
  );
}
