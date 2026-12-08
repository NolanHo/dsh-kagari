import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi, type Mock } from "vitest";
import { AgentPortError } from "../src/error.ts";
import { JsonRpcPeer, type JsonRpcTransport } from "../src/json-rpc.ts";

interface ClientFrame {
  readonly jsonrpc: "2.0";
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

interface Harness {
  readonly peer: JsonRpcPeer;
  /** Client-to-server pipe; a `data` event means one request frame arrived. */
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly frames: ClientFrame[];
  readonly close: Mock;
  reply(frame: ClientFrame, result: unknown): void;
  replyError(frame: ClientFrame, error: unknown): void;
}

function harness(done: Promise<unknown> = Promise.withResolvers<unknown>().promise): Harness {
  const stdin = new PassThrough();
  stdin.setEncoding("utf8");
  const stdout = new PassThrough();
  const close = vi.fn();
  const transport: JsonRpcTransport = { stdin, stdout, done, close };
  const peer = new JsonRpcPeer(transport);
  const frames: ClientFrame[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue;
      frames.push(JSON.parse(line) as ClientFrame);
    }
  });
  const reply = (frame: ClientFrame, result: unknown): void => {
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
  };
  const replyError = (frame: ClientFrame, error: unknown): void => {
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, error })}\n`);
  };
  return { peer, stdin, stdout, frames, close, reply, replyError };
}

describe("JsonRpcPeer request deadlines", () => {
  it("rejects a timed-out request with a labelled AgentPortError", async () => {
    const h = harness();
    const pending = h.peer.request(
      "thread/start",
      { cwd: "/repo" },
      { timeoutMs: 10, label: "thread/start" },
    );
    await expect(pending).rejects.toMatchObject({
      name: "AgentPortError",
      code: "AGENTPORT_REQUEST_TIMEOUT",
      stage: "thread/start",
      details: { method: "thread/start", timeoutMs: 10 },
    });
  });

  it("resolves a response and keeps callers without options working", async () => {
    const h = harness();
    const frameReady = once(h.stdin, "data");
    const pending = h.peer.request("initialize", { clientInfo: {} });
    await frameReady;
    const frame = h.frames[0];
    expect(frame?.method).toBe("initialize");
    if (frame === undefined) throw new Error("no frame written");
    h.reply(frame, { ok: true });
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("turns a JSON-RPC error frame into AgentPortError and preserves code and data", async () => {
    const h = harness();
    const frameReady = once(h.stdin, "data");
    const pending = h.peer.request("turn/start", { threadId: "t" }, { label: "turn/start" });
    await frameReady;
    const frame = h.frames[0];
    if (frame === undefined) throw new Error("no frame written");
    h.replyError(frame, { code: -32602, message: "bad turn", data: { field: "input" } });
    await expect(pending).rejects.toMatchObject({
      code: "AGENTPORT_JSON_RPC_ERROR",
      stage: "turn/start",
      message: "bad turn",
      details: { jsonRpcCode: -32602, jsonRpcData: { field: "input" } },
    });
  });

  it("rejects pending requests when the transport exits", async () => {
    const exit = Promise.withResolvers<unknown>();
    const h = harness(exit.promise);
    const pending = h.peer.request("thread/start", {}, { timeoutMs: 10_000 });
    exit.reject(new AgentPortError("AGENTPORT_PROCESS_EXIT", "gone", { stage: "process" }));
    await expect(pending).rejects.toMatchObject({ code: "AGENTPORT_PROCESS_EXIT" });
  });

  it("honors an abort signal on the request", async () => {
    const h = harness();
    const controller = new AbortController();
    const pending = h.peer.request("thread/resume", {}, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(h.close).not.toHaveBeenCalled();
  });

  it("dispatches server requests with numeric ids and replies with matching numeric id", async () => {
    const h = harness();
    const notifications: Array<{ method: string; params: unknown }> = [];
    h.peer.onNotification((method, params) => notifications.push({ method, params }));
    h.peer.onRequest("item/commandExecution/requestApproval", async (_method, params) => ({
      decision: "accept",
      echo: params,
    }));

    const replyReady = once(h.stdin, "data");
    h.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "t-1" },
      })}\n`,
    );
    await replyReady;

    expect(notifications).toEqual([]);
    expect(h.frames).toContainEqual({
      jsonrpc: "2.0",
      id: 42,
      result: { decision: "accept", echo: { threadId: "t-1" } },
    });

    // Unsupported numeric-id server request returns -32601 with matching numeric id.
    const unsupportedReady = once(h.stdin, "data");
    h.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "unknown/method" })}\n`);
    await unsupportedReady;
    expect(h.frames).toContainEqual({
      jsonrpc: "2.0",
      id: 99,
      error: { code: -32601, message: "unsupported request: unknown/method" },
    });
  });

  it("fails pending requests and closes cleanly on stdin/stdout stream errors without crashing", async () => {
    const h1 = harness();
    const pending1 = h1.peer.request("turn/start", {}, { timeoutMs: 10_000 });
    h1.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(pending1).rejects.toMatchObject({
      code: "AGENTPORT_PROTOCOL_ERROR",
      message: expect.stringContaining("stdin error"),
    });
    expect(h1.close).toHaveBeenCalledTimes(1);
    // Post-close stream errors must not throw unhandled errors.
    expect(() => h1.stdin.emit("error", new Error("late EPIPE"))).not.toThrow();

    const h2 = harness();
    const pending2 = h2.peer.request("turn/start", {}, { timeoutMs: 10_000 });
    h2.stdout.emit("error", new Error("read ECONNRESET"));
    await expect(pending2).rejects.toMatchObject({
      code: "AGENTPORT_PROTOCOL_ERROR",
      message: expect.stringContaining("stdout error"),
    });
    expect(h2.close).toHaveBeenCalledTimes(1);
  });

  it("guards writes and requests when stdin is destroyed or ended", async () => {
    const h = harness();
    h.stdin.end();
    await expect(h.peer.request("ping", {})).rejects.toThrow(/closed/);
    expect(() => h.peer.notify("initialized")).not.toThrow();
  });
});
