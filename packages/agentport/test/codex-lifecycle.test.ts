import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { SubprocessOutcome } from "@deepseek-ai/dsh-subprocess";
import { describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/adapters/codex.ts";
import { Config, resolveProviderOptions } from "../src/config.ts";
import { isAgentPortError } from "../src/error.ts";
import type { ExternalEvent, ProviderRuntimeOptions } from "../src/types.ts";

/**
 * A stand-in Codex app-server. It speaks newline-delimited JSON-RPC and selects
 * one failure/lifecycle script from FAKE_CODEX_MODE.
 *
 * The script's real timers are deliberate: fake timers cannot drive a
 * separately spawned executable, and every scenario settles in milliseconds.
 */
const FAKE_APP_SERVER = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_CODEX_MODE || "completed";
const label = process.env.FAKE_CODEX_LABEL || "default";
const logPath = process.env.FAKE_CODEX_LOG;
const log = (line) => { if (logPath) appendFileSync(logPath, line + "\\n"); };
if (process.env.FAKE_CODEX_STDERR) process.stderr.write(process.env.FAKE_CODEX_STDERR + "\\n");

let threadCounter = 0;
let serverCounter = 0;
let turnCounter = 0;
const serverRequests = new Map();
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");

const afterTurnStart = (threadId) => {
  if (mode === "failed") {
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
      id: "turn-1", status: "failed", error: {
        message: "model exploded",
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 404 } },
        additionalDetails: "upstream detail",
      },
    } } });
    return;
  }
  if (mode === "interrupted") {
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
      id: "turn-1", status: "interrupted",
    } } });
    return;
  }
  if (mode === "exit-after-turn") {
    setTimeout(() => {
      process.stderr.write("fake app-server: transport broke\\n");
      process.exit(3);
    }, 10);
    return;
  }
  if (mode === "idle") {
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
    return;
  }
  if (mode === "reasoning-item") {
    send({ jsonrpc: "2.0", method: "item/completed", params: {
      threadId,
      item: { id: "r-1", type: "reasoning", summary: [{ text: "checked the config" }], content: [] },
    } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
      id: "turn-1", status: "completed",
    } } });
    return;
  }
  if (mode === "usage-stream") {
    // Only the streaming notification carries counts; the turn itself ends bare.
    // last is this turn, total is the whole thread — the adapter must read
    // last, or every report would re-count the earlier turns.
    send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: {
      threadId,
      turnId: "turn-1",
      tokenUsage: {
        total: { total_tokens: 9000, input_tokens: 8000, cached_input_tokens: 0, output_tokens: 1000 },
        last: { total_tokens: 512, input_tokens: 500, cached_input_tokens: 0, output_tokens: 12 },
      },
    } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
      id: "turn-1", status: "completed",
    } } });
    return;
  }
  if (mode === "retry") {
    let attempt = 0;
    const timer = setInterval(() => {
      attempt += 1;
      if (attempt <= 4) {
        send({ jsonrpc: "2.0", method: "error", params: {
          threadId, turnId: "turn-1", willRetry: true,
          error: {
            message: "Reconnecting... " + attempt + "/10",
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 404 } },
          },
        } });
        return;
      }
      clearInterval(timer);
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
        id: "turn-1", status: "failed", error: {
          message: "model unavailable",
          codexErrorInfo: "usageLimitExceeded",
          additionalDetails: "quota exhausted",
        },
      } } });
    }, 50);
    return;
  }
  if (mode === "error-false") {
    send({ jsonrpc: "2.0", method: "error", params: {
      threadId, turnId: "turn-1", willRetry: false,
      error: {
        message: "bad model",
        codexErrorInfo: "usageLimitExceeded",
        additionalDetails: "check model alias",
      },
    } });
    return;
  }
  if (mode === "legacy-approval") {
    const id = "srv_" + (++serverCounter);
    serverRequests.set(id, { threadId, label, mode });
    send({ jsonrpc: "2.0", id, method: "execCommandApproval", params: {
      conversationId: threadId, callId: "call-1", command: ["ls"], cwd: "/tmp",
    } });
    return;
  }
  if (mode === "numeric-approval") {
    const id = ++serverCounter;
    serverRequests.set(id, { threadId, label, mode: "permission" });
    send({ jsonrpc: "2.0", id, method: "item/commandExecution/requestApproval", params: {
      threadId, itemId: "item-1", command: "echo hi",
    } });
    return;
  }
  if (mode === "permission") {
    const id = "srv_" + (++serverCounter);
    serverRequests.set(id, { threadId, label, mode });
    send({ jsonrpc: "2.0", id, method: "item/commandExecution/requestApproval", params: {
      threadId, itemId: "item-1", command: "rm -rf /tmp/none",
    } });
    return;
  }
  if (mode === "permissions-approval") {
    const id = "srv_" + (++serverCounter);
    serverRequests.set(id, { threadId, label, mode: "permission" });
    send({ jsonrpc: "2.0", id, method: "item/permissions/requestApproval", params: {
      threadId,
      itemId: "item-perm-1",
      permissions: { network: { enabled: true }, fileSystem: { write: ["/tmp/out"] } },
    } });
    return;
  }
  if (mode === "dynamic-tool") {
    const turnId = "turn-" + turnCounter;
    const id = "srv_" + (++serverCounter);
    serverRequests.set(id, { threadId, turnId, label, mode: "permission" });
    send({ jsonrpc: "2.0", id, method: "item/tool/call", params: {
      threadId,
      turnId,
      callId: "call-dyn-" + turnCounter,
      tool: "send_parent_note",
      arguments: { text: "halfway done" },
    } });
    return;
  }
  send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: {
    id: "turn-1", status: "completed",
    // Codex reports the prompt whole, cached part included; the adapter is the
    // one that splits it into uncached input plus cache reads.
    usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 34 },
  } } });
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (typeof frame.method === "string") {
    log("request " + frame.method + " " + JSON.stringify(frame.params || null));
  } else if (frame.id !== undefined && serverRequests.has(frame.id)) {
    const info = serverRequests.get(frame.id);
    serverRequests.delete(frame.id);
    log("decision " + info.threadId + " " + info.label + " " + JSON.stringify(frame.result));
    if (info.mode === "legacy-approval") {
      send({ jsonrpc: "2.0", method: "turn/completed", params: {
        threadId: info.threadId, turn: { id: "turn-1", status: "completed" },
      } });
    }
    if (info.mode === "permission") {
      send({ jsonrpc: "2.0", method: "turn/completed", params: {
        threadId: info.threadId, turn: { id: info.turnId || "turn-1", status: "completed" },
      } });
    }
    return;
  }

  switch (frame.method) {
    case "initialize":
      if (mode === "stall-initialize") return;
      send({ jsonrpc: "2.0", id: frame.id, result: { userAgent: "fake-codex" } });
      return;
    case "initialized":
      return;
    case "thread/start": {
      if (mode === "stall-thread") return;
      const id = "thread-" + process.pid + "-" + (++threadCounter);
      send({ jsonrpc: "2.0", id: frame.id, result: { thread: { id } } });
      return;
    }
    case "thread/resume": {
      send({ jsonrpc: "2.0", id: frame.id, result: { thread: { id: frame.params.threadId } } });
      return;
    }
    case "turn/start": {
      if (mode === "stall-turn") return;
      if (mode === "two-turn") {
        // First turn completes normally; the second acknowledges turn/start,
        // streams one message and then goes quiet without the turn/completed
        // that would end the adapter's turn.
        const threadId = frame.params.threadId;
        const turnId = (++turnCounter) === 1 ? "turn-1" : "turn-2";
        log("response turn/start " + turnId);
        send({ jsonrpc: "2.0", id: frame.id, result: { turn: { id: turnId } } });
        if (turnId === "turn-1") {
          send({ jsonrpc: "2.0", method: "turn/completed", params: {
            threadId, turn: { id: turnId, status: "completed" },
          } });
          return;
        }
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "turn/started", params: {
            threadId, turn: { id: turnId },
          } });
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: {
            threadId, turnId, itemId: "item-2", delta: "still working",
          } });
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: {
            threadId, turnId, itemId: "item-2", delta: " then silence",
          } });
        }, 20);
        return;
      }
      if (mode === "started-stall") {
        send({ jsonrpc: "2.0", method: "turn/started", params: {
          threadId: frame.params.threadId, turn: { id: "turn-1" },
        } });
        return;
      }
      if (mode === "stale-turn") {
        const threadId = frame.params.threadId;
        const turnId = (++turnCounter) === 1 ? "turn-old" : "turn-new";
        log("response turn/start " + turnId);
        send({ jsonrpc: "2.0", id: frame.id, result: { turn: { id: turnId } } });
        if (turnId === "turn-new") {
          send({ jsonrpc: "2.0", method: "error", params: {
            threadId, turnId: "turn-old", willRetry: false,
            error: { message: "stale old turn" },
          } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: {
            threadId, turn: { id: "turn-new", status: "completed" },
          } });
        }
        return;
      }
      if (mode === "early-return") {
        // First turn: acknowledge, start it and stream one delta, then stay on
        // the wire without the turn/completed that would end it. Second turn
        // completes normally so the same session can prove it still works.
        // Nothing here answers the interrupt beyond acknowledging it: what the
        // adapter owes the abandoned turn has to come from the adapter.
        const threadId = frame.params.threadId;
        const turnId = (++turnCounter) === 1 ? "turn-1" : "turn-2";
        log("response turn/start " + turnId);
        send({ jsonrpc: "2.0", id: frame.id, result: { turn: { id: turnId } } });
        if (turnId !== "turn-1") {
          send({ jsonrpc: "2.0", method: "turn/completed", params: {
            threadId, turn: { id: turnId, status: "completed" },
          } });
          return;
        }
        send({ jsonrpc: "2.0", method: "turn/started", params: {
          threadId, turn: { id: turnId },
        } });
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: {
          threadId, turnId, itemId: "item-1", delta: "abandoned stream",
        } });
        return;
      }
      const threadId = frame.params.threadId;
      const turnId = mode === "dynamic-tool" ? "turn-" + (++turnCounter) : "turn-1";
      const delay = mode === "abort-before-id" ? 1_000 : 0;
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: frame.id, result: { turn: { id: turnId } } });
        afterTurnStart(threadId);
      }, delay);
      return;
    }
    case "turn/interrupt":
      if (mode === "abort-before-id") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: {
          threadId: frame.params.threadId,
          turn: { id: frame.params.turnId, status: "interrupted" },
        } });
      }
      if (mode === "early-return") {
        // Acknowledge the request so an adapter that awaits the interrupt
        // settles; the abandoned turn itself is never completed here.
        send({ jsonrpc: "2.0", id: frame.id, result: {} });
      }
      return;
    default:
      return;
  }
});
`;

interface Harness {
  readonly ctx: Context;
  readonly dir: string;
  readonly logPath: string;
  readonly options: ProviderRuntimeOptions;
  cleanup(): Promise<void>;
}

interface FakeSpawnSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

async function harness(extraEnv: Readonly<Record<string, string>> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "agentport-codex-test-"));
  const scriptPath = join(dir, "app-server.mjs");
  const logPath = join(dir, "rpc.log");
  await writeFile(scriptPath, FAKE_APP_SERVER);
  // Create the watch target before the child starts so fs.watch cannot miss
  // the first append while the file is being created.
  await writeFile(logPath, "");
  const children: ChildProcessWithoutNullStreams[] = [];
  const ctx = new Context();
  ctx.provide("subprocess", {
    spawn(spec: FakeSpawnSpec) {
      const [command, ...args] = spec.argv;
      if (command === undefined) throw new Error("fake subprocess: empty argv");
      const child = spawn(command, args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env, FAKE_CODEX_LOG: logPath, ...extraEnv },
      });
      children.push(child);
      const chunks: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
      const exited = Promise.withResolvers<SubprocessOutcome>();
      child.once("close", (code, signal) => exited.resolve({ exitCode: code, signal }));
      const done = exited.promise;
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        collected: {
          stderr: {
            readFrom: () => ({ text: Buffer.concat(chunks).toString("utf8") }),
          },
        },
        done,
        terminate: () => {
          child.kill("SIGTERM");
        },
        waitForExit: async () => {
          await done;
          return true;
        },
      };
    },
  } as never);
  return {
    ctx,
    dir,
    logPath,
    options: {
      command: process.execPath,
      args: [scriptPath],
      codexPath: process.execPath,
      env: {},
      timeoutMs: 10_000,
      turnStartTimeoutMs: 2_000,
      turnIdleTimeoutMs: 0,
    },
    async cleanup() {
      for (const child of children) {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const PROMPT = [{ type: "text" as const, text: "hello" }];

function optionsFor(
  h: Harness,
  mode: string,
  overrides: Partial<ProviderRuntimeOptions> = {},
): ProviderRuntimeOptions {
  return { ...h.options, env: { FAKE_CODEX_MODE: mode }, ...overrides };
}

async function collect(
  iterable: AsyncIterable<ExternalEvent>,
): Promise<{ events: ExternalEvent[]; error?: Error }> {
  const events: ExternalEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
    return { events };
  } catch (error) {
    return {
      events,
      error: isAgentPortError(error) ? error : new Error(String(error)),
    };
  }
}

async function readLog(h: Harness): Promise<string> {
  return await readFile(h.logPath, "utf8").catch(() => "");
}

/**
 * Reject with `label` when `promise` has not settled within `ms`, so a prompt
 * that never ends fails the case by name instead of by the test runner's
 * timeout.
 */
function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not end within ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Wait for the fake server to record a frame. This is child-process integration,
 * and a file event can be lost if the append lands between the initial read and
 * the watcher arming; a bounded poll is the deterministic cross-platform fallback.
 *
 * The deadline belongs to the caller: a frame that never arrives must fail as an
 * assertion that names what was awaited and dumps what did arrive, not as a hang
 * or the runner's timeout.
 */
async function waitForLog(h: Harness, text: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const log = await readLog(h);
    if (log.includes(text)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `the fake app-server did not receive "${text}" within ${ms}ms; it recorded:\n${
          log === "" ? "<nothing>" : log
        }`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Codex lifecycle failures", () => {
  it("bounds initialize with timeoutMs and reports the startup context", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stall-initialize", {
        timeoutMs: 1_500,
        env: { FAKE_CODEX_MODE: "stall-initialize", FAKE_CODEX_STDERR: "initialize stalled" },
      });
      const start = adapter.start(options, h.dir);
      await expect(start).rejects.toMatchObject({
        code: "AGENTPORT_STARTUP_TIMEOUT",
        stage: "initialize",
        adapter: "codex",
        details: {
          command: `${process.execPath} ${h.options.args[0]}`,
          cwd: h.dir,
          stderrTail: "initialize stalled",
        },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("bounds thread/start and carries the stderr tail after teardown", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stall-thread", {
        timeoutMs: 1_500,
        env: { FAKE_CODEX_MODE: "stall-thread", FAKE_CODEX_STDERR: "thread start broke" },
      });
      await expect(adapter.start(options, h.dir)).rejects.toMatchObject({
        code: "AGENTPORT_STARTUP_TIMEOUT",
        stage: "thread/start",
        details: { cwd: h.dir, stderrTail: "thread start broke" },
      });
    } finally {
      await h.cleanup();
    }
  });

  it("rejects a stalled turn/start with a bounded request error", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stall-turn", {
        timeoutMs: 10_000,
        turnStartTimeoutMs: 400,
      });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_REQUEST_TIMEOUT",
        stage: "turn/start",
        details: { threadId: session.remoteId },
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("fails the active sink with stderr when the app-server exits after turn/start", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "exit-after-turn");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_PROCESS_EXIT",
        stage: "process",
        details: { exitCode: 3, stderrTail: "fake app-server: transport broke" },
      });
      expect(result.error?.message).not.toContain("transport broke");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("keeps reasoning that arrived only as a completed item", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "reasoning-item");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      // No deltas were streamed for this item, so the completed payload is the
      // only copy of the model's reasoning; dropping it hides the thinking.
      expect(result.events).toContainEqual({
        kind: "thinking_delta",
        text: "checked the config",
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("falls back to the streaming token-usage notification", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "usage-stream");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      // The turn ends without its own counts, so the streamed report is the only
      // measurement available. It must be the per-turn `last` block: the thread
      // total in the same payload would report 8000 input for one small turn.
      expect(result.events).toContainEqual({
        kind: "usage",
        inputTokens: 500,
        outputTokens: 12,
      });
      expect(result.events).not.toContainEqual(
        expect.objectContaining({ kind: "usage", inputTokens: 8000 }),
      );
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("records the turn's token counts, splitting cached input out", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "completed");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      // Codex reports 1200 input tokens of which 1000 were cache reads; the
      // session's buckets keep those apart, so the recorded input is the 200
      // that were actually uncached.
      expect(result.events).toContainEqual({
        kind: "usage",
        inputTokens: 200,
        outputTokens: 34,
        cacheReadTokens: 1000,
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("reports a failed turn and preserves turn.error diagnostics", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "failed");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.events).toContainEqual({
        kind: "turn_end",
        stopReason: "failed",
        error: {
          message: "model exploded",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 404 } },
          additionalDetails: "upstream detail",
          httpStatusCode: 404,
        },
      });
      expect(result.error).toMatchObject({
        code: "AGENTPORT_TURN_FAILED",
        stage: "turn/completed",
        details: {
          status: "failed",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 404 } },
          additionalDetails: "upstream detail",
          httpStatusCode: 404,
        },
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("maps an interrupted turn to AGENTPORT_TURN_ABORTED", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "interrupted");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.events).toContainEqual({
        kind: "turn_end",
        stopReason: "interrupted",
        error: { message: "agentport/codex: turn interrupted" },
      });
      expect(result.error).toMatchObject({ code: "AGENTPORT_TURN_ABORTED" });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("treats retry notifications as activity and fails only the terminal turn", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "retry", { turnIdleTimeoutMs: 5_000 });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_TURN_FAILED",
        details: {
          status: "failed",
          message: "model unavailable",
          codexErrorInfo: "usageLimitExceeded",
          additionalDetails: "quota exhausted",
        },
      });
      expect(result.error?.message).not.toContain("idle");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("fails on a standalone error notification with willRetry false", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "error-false");
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_TURN_FAILED",
        stage: "error",
        details: {
          message: "bad model",
          willRetry: false,
          codexErrorInfo: "usageLimitExceeded",
          additionalDetails: "check model alias",
        },
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("interrupts once the turn id arrives after an early abort", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "abort-before-id");
      const session = await adapter.start(options, h.dir);
      const controller = new AbortController();
      const resultPromise = collect(adapter.prompt(session, PROMPT, controller.signal, options));
      // Abort after turn/start was submitted but before its response names the
      // turn, so no turn id is known yet.
      await waitForLog(h, "request turn/start");
      controller.abort();
      const result = await resultPromise;
      expect(result.events).toEqual([]);
      expect(result.error).toBeUndefined();
      await waitForLog(h, "request turn/interrupt");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("ignores a terminal notification from a previous turn on the same thread", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stale-turn");
      const session = await adapter.start(options, h.dir);
      const first = new AbortController();
      const firstResult = collect(adapter.prompt(session, PROMPT, first.signal, options));
      await waitForLog(h, "response turn/start turn-old");
      first.abort();
      await firstResult;

      const secondResult = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(secondResult.error).toBeUndefined();
      expect(secondResult.events).toContainEqual({
        kind: "turn_end",
        stopReason: "completed",
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("does not submit a turn when the prompt signal is already aborted", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "completed");
      const session = await adapter.start(options, h.dir);
      const controller = new AbortController();
      controller.abort();
      const result = await collect(adapter.prompt(session, PROMPT, controller.signal, options));
      expect(result.events).toEqual([]);
      expect(result.error).toBeUndefined();
      expect(await readLog(h)).not.toContain("request turn/start");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("does not apply turn idle time before turn/start is acknowledged", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stall-turn", {
        timeoutMs: 10_000,
        turnStartTimeoutMs: 500,
        turnIdleTimeoutMs: 20,
      });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_REQUEST_TIMEOUT",
        stage: "turn/start",
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("does not apply turn idle time for turn/started before turn/start ack", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "started-stall", {
        timeoutMs: 10_000,
        turnStartTimeoutMs: 500,
        turnIdleTimeoutMs: 20,
      });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_REQUEST_TIMEOUT",
        stage: "turn/start",
      });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("interrupts and fails the sink on turn inactivity", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "idle", { turnIdleTimeoutMs: 40 });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toMatchObject({
        code: "AGENTPORT_TURN_ABORTED",
        stage: "turn/idle",
        details: { idleTimeoutMs: 40 },
      });
      await waitForLog(h, "request turn/interrupt");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("fails the second turn on turn inactivity when turn/completed never arrives", async () => {
    // A turn whose sink stops receiving a terminal notification must still end
    // with a terminal error: otherwise the caller waits on a settlement that
    // cannot arrive (#39: the child stayed `running` with no second turn/end).
    // The idle bound is the only thing left to close this turn.
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "two-turn", { turnIdleTimeoutMs: 400 });
      const session = await adapter.start(options, h.dir);
      const first = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(first.error).toBeUndefined();
      expect(first.events).toContainEqual({ kind: "turn_end", stopReason: "completed" });

      const second = await within(
        collect(adapter.prompt(session, PROMPT, new AbortController().signal, options)),
        2_000,
        "the second prompt",
      );
      // The second turn really ran and streamed; it just never completed.
      expect(second.events).toContainEqual({ kind: "text_delta", text: "still working" });
      expect(second.events.filter((event) => event.kind === "turn_end")).toHaveLength(0);
      expect(second.error).toMatchObject({
        code: "AGENTPORT_TURN_ABORTED",
        stage: "turn/idle",
      });
      await waitForLog(h, "request turn/interrupt");
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("interrupts the product turn it abandoned when the consumer returns early", async () => {
    // A consumer may stop early: a `for await` + `break` runs the generator's
    // return(), so `prompt()`'s finally fires while the product turn is still
    // live on the wire. Dropping the sink there leaves that turn running with
    // nobody listening (#39), so the adapter must cancel it and stay usable.
    // turnIdleTimeoutMs stays 0: only the early return can produce the
    // interrupt this case waits for.
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "early-return");
      const session = await adapter.start(options, h.dir);
      const iterator = adapter
        .prompt(session, PROMPT, new AbortController().signal, options)
        [Symbol.asyncIterator]();
      const consumed: ExternalEvent[] = [];
      while (!consumed.some((event) => event.kind === "text_delta")) {
        const next = await within(iterator.next(), 2_000, "the abandoned prompt's next event");
        if (next.done === true) break;
        consumed.push(next.value);
      }
      // The turn really started and streamed before the consumer walked away.
      expect(consumed).toContainEqual({ kind: "text_delta", text: "abandoned stream" });

      const abandoned = iterator.return?.(undefined);
      expect(abandoned).toBeDefined();
      await within(abandoned ?? Promise.resolve(undefined), 2_000, "the abandoned prompt's return");

      await waitForLog(h, "request turn/interrupt", 1_000);
      // The turn id must ride the interrupt frame itself, not merely appear
      // somewhere in the log: only that frame cancels the abandoned turn.
      expect(await readLog(h)).toMatch(/request turn\/interrupt .*"turnId":"turn-1"/);

      // The abandoned turn must not leave the session stuck: a second prompt on
      // the same thread still runs and ends on turn/completed.
      const second = await within(
        collect(adapter.prompt(session, PROMPT, new AbortController().signal, options)),
        3_000,
        "the second prompt after an early return",
      );
      expect(second.error).toBeUndefined();
      expect(second.events).toContainEqual({ kind: "turn_end", stopReason: "completed" });
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("answers the v1 approval methods with the v1 decision vocabulary", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "legacy-approval", {
        permissionMode: "allow",
        env: { FAKE_CODEX_MODE: "legacy-approval", FAKE_CODEX_LABEL: "legacy" },
      });
      const session = await adapter.start(options, h.dir);
      await collect(adapter.prompt(session, PROMPT, new AbortController().signal, options));
      const log = await readLog(h);
      // The v1 methods take `approved` / `denied`; the v2 `accept` / `decline`
      // would be an invalid decision there and the prompt would never resolve.
      expect(log).toContain(' legacy {"decision":"approved"}');
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("decides approvals from the requesting thread's permission mode", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const allowOptions = optionsFor(h, "permission", {
        permissionMode: "allow",
        env: { FAKE_CODEX_MODE: "permission", FAKE_CODEX_LABEL: "allow" },
      });
      const rejectOptions = optionsFor(h, "permission", {
        permissionMode: "reject",
        env: { FAKE_CODEX_MODE: "permission", FAKE_CODEX_LABEL: "reject" },
      });
      const allow = await adapter.start(allowOptions, h.dir);
      const reject = await adapter.start(rejectOptions, h.dir);
      const signal = new AbortController().signal;
      await Promise.all([
        collect(adapter.prompt(allow, PROMPT, signal, allowOptions)),
        collect(adapter.prompt(reject, PROMPT, signal, rejectOptions)),
      ]);
      const log = await readLog(h);
      expect(log).toContain(' allow {"decision":"accept"}');
      expect(log).toContain(' reject {"decision":"decline"}');
      await adapter.dispose(allow);
      await adapter.dispose(reject);
    } finally {
      await h.cleanup();
    }
  });

  it("isolates v1 legacy approvals per session with no singleton permission cross-talk", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const allowOptions = optionsFor(h, "legacy-approval", {
        permissionMode: "allow",
        env: { FAKE_CODEX_MODE: "legacy-approval", FAKE_CODEX_LABEL: "legacy-allow" },
      });
      const rejectOptions = optionsFor(h, "legacy-approval", {
        permissionMode: "reject",
        env: { FAKE_CODEX_MODE: "legacy-approval", FAKE_CODEX_LABEL: "legacy-reject" },
      });
      // Start allow first, then reject second: a singleton defaultPermission would
      // flip allow's legacy approval to "denied".
      const allow = await adapter.start(allowOptions, h.dir);
      const reject = await adapter.start(rejectOptions, h.dir);
      const signal = new AbortController().signal;
      await Promise.all([
        collect(adapter.prompt(allow, PROMPT, signal, allowOptions)),
        collect(adapter.prompt(reject, PROMPT, signal, rejectOptions)),
      ]);
      const log = await readLog(h);
      expect(log).toContain(' legacy-allow {"decision":"approved"}');
      expect(log).toContain(' legacy-reject {"decision":"denied"}');
      await adapter.dispose(allow);
      await adapter.dispose(reject);
    } finally {
      await h.cleanup();
    }
  });

  it("answers numeric-id server approval requests without deadlocking", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "numeric-approval", {
        permissionMode: "allow",
        env: { FAKE_CODEX_MODE: "numeric-approval", FAKE_CODEX_LABEL: "num" },
      });
      const session = await adapter.start(options, h.dir);
      const result = await within(
        collect(adapter.prompt(session, PROMPT, new AbortController().signal, options)),
        2_000,
        "numeric-id approval turn",
      );
      expect(result.error).toBeUndefined();
      expect(await readLog(h)).toContain(' num {"decision":"accept"}');
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("returns promptly on abort while turn/start is stalled instead of waiting for turnStartTimeoutMs", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "stall-turn", {
        timeoutMs: 10_000,
        turnStartTimeoutMs: 15_000,
      });
      const session = await adapter.start(options, h.dir);
      const controller = new AbortController();
      const resultPromise = collect(adapter.prompt(session, PROMPT, controller.signal, options));
      await waitForLog(h, "request turn/start");
      const startedAbort = Date.now();
      controller.abort();
      const result = await within(resultPromise, 1_500, "aborted stalled turn/start");
      expect(Date.now() - startedAbort).toBeLessThan(1_500);
      expect(result.error).toBeUndefined();
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("disposes the previous app-server process when resume() overwrites a live session", async () => {
    const h = await harness();
    try {
      const terminated: number[] = [];
      const originalSpawn = h.ctx.subprocess.spawn.bind(h.ctx.subprocess);
      let spawnCount = 0;
      vi.spyOn(h.ctx.subprocess, "spawn").mockImplementation((spec) => {
        const id = ++spawnCount;
        const handle = originalSpawn(spec);
        const originalTerminate = handle.terminate.bind(handle);
        return {
          ...handle,
          terminate: () => {
            terminated.push(id);
            originalTerminate();
          },
        };
      });
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "completed");
      const session = await adapter.start(options, h.dir);
      expect(spawnCount).toBe(1);
      expect(terminated).toEqual([]);
      // Resuming the same remoteId while live must dispose the prior process (id 1).
      await adapter.resume(options, session.remoteId, h.dir);
      expect(spawnCount).toBe(2);
      expect(terminated).toContain(1);
      await adapter.dispose(session);
      expect(terminated).toContain(2);
    } finally {
      await h.cleanup();
    }
  });

  it("grants requested permissions on item/permissions/requestApproval when allowed and denies when rejected", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const allowOptions = optionsFor(h, "permissions-approval", {
        permissionMode: "allow",
        env: { FAKE_CODEX_MODE: "permissions-approval", FAKE_CODEX_LABEL: "perm-allow" },
      });
      const rejectOptions = optionsFor(h, "permissions-approval", {
        permissionMode: "reject",
        env: { FAKE_CODEX_MODE: "permissions-approval", FAKE_CODEX_LABEL: "perm-reject" },
      });
      const allow = await adapter.start(allowOptions, h.dir);
      const reject = await adapter.start(rejectOptions, h.dir);
      const signal = new AbortController().signal;
      await Promise.all([
        collect(adapter.prompt(allow, PROMPT, signal, allowOptions)),
        collect(adapter.prompt(reject, PROMPT, signal, rejectOptions)),
      ]);
      const log = await readLog(h);
      expect(log).toContain(
        ' perm-allow {"permissions":{"network":{"enabled":true},"fileSystem":{"write":["/tmp/out"]}},"scope":"turn"}',
      );
      expect(log).toContain(' perm-reject {"permissions":{},"scope":"turn"}');
      await adapter.dispose(allow);
      await adapter.dispose(reject);
    } finally {
      await h.cleanup();
    }
  });

  it("declines item/tool/call safely with a structured message when no dynamic tool handler is registered", async () => {
    const h = await harness();
    try {
      const adapter = new CodexAdapter(h.ctx);
      const options = optionsFor(h, "dynamic-tool", {
        env: { FAKE_CODEX_MODE: "dynamic-tool", FAKE_CODEX_LABEL: "dyn-none" },
      });
      const session = await adapter.start(options, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(result.error).toBeUndefined();
      const log = await readLog(h);
      expect(log).toContain('"experimentalApi":false');
      expect(log).not.toContain('"dynamicTools"');
      expect(log).toContain(
        ' dyn-none {"contentItems":[{"type":"inputText","text":"Dynamic tool \\"send_parent_note\\" is not available: no dynamic tool handler is registered on this AgentPort session."}],"success":false}',
      );
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });

  it("advertises dynamicTools with experimentalApi=true, dispatches onToolCall, and contains handler errors", async () => {
    const h = await harness();
    try {
      const seenCalls: unknown[] = [];
      const dynamicTools = [
        {
          name: "send_parent_note",
          description: "Send a status note back to the parent session.",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
      ];
      let shouldThrow = false;
      const adapter = new CodexAdapter(h.ctx, {
        dynamicTools,
        onToolCall: async (call) => {
          seenCalls.push(call);
          if (shouldThrow) throw new Error("parent channel closed");
          return {
            contentItems: [{ type: "inputText", text: "note delivered" }],
            success: true,
          };
        },
      });
      const options = optionsFor(h, "dynamic-tool", {
        enableDynamicTools: true,
        env: { FAKE_CODEX_MODE: "dynamic-tool", FAKE_CODEX_LABEL: "dyn-ok" },
      });
      const session = await adapter.start(options, h.dir);
      const okResult = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(okResult.error).toBeUndefined();
      expect(seenCalls).toEqual([
        {
          threadId: session.remoteId,
          turnId: "turn-1",
          callId: "call-dyn-1",
          tool: "send_parent_note",
          arguments: { text: "halfway done" },
        },
      ]);
      const okLog = await readLog(h);
      expect(okLog).toContain('"experimentalApi":true');
      expect(okLog).toContain('"dynamicTools":[{"name":"send_parent_note"');
      expect(okLog).toContain(
        ' dyn-ok {"contentItems":[{"type":"inputText","text":"note delivered"}],"success":true}',
      );

      // Handler exception must become a structured failed tool response, not a protocol fault.
      shouldThrow = true;
      const errResult = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, options),
      );
      expect(errResult.error).toBeUndefined();
      expect(await readLog(h)).toContain(
        '{"contentItems":[{"type":"inputText","text":"Dynamic tool \\"send_parent_note\\" failed: parent channel closed"}],"success":false}',
      );

      // Explicit enableDynamicTools=false disables experimentalApi and dynamic tool dispatch.
      const disabledOpts = optionsFor(h, "dynamic-tool", {
        enableDynamicTools: false,
        env: { FAKE_CODEX_MODE: "dynamic-tool", FAKE_CODEX_LABEL: "dyn-off" },
      });
      const disabledSession = await adapter.start(disabledOpts, h.dir);
      await collect(
        adapter.prompt(disabledSession, PROMPT, new AbortController().signal, disabledOpts),
      );
      expect(await readLog(h)).toContain(
        ' dyn-off {"contentItems":[{"type":"inputText","text":"Dynamic tool \\"send_parent_note\\" is not available: no dynamic tool handler is registered on this AgentPort session."}],"success":false}',
      );
      await adapter.dispose(session);
      await adapter.dispose(disabledSession);
    } finally {
      await h.cleanup();
    }
  });

  it("keeps dynamicTools strictly opt-in when enableDynamicTools is undefined even if specs and onToolCall are passed", async () => {
    const h = await harness();
    try {
      const onToolCall = vi.fn(async () => ({
        contentItems: [{ type: "inputText" as const, text: "should not run" }],
        success: true,
      }));
      const adapter = new CodexAdapter(h.ctx, {
        dynamicTools: [
          {
            name: "send_parent_note",
            description: "Send note.",
            inputSchema: { type: "object" },
          },
        ],
        onToolCall,
      });
      const opts = optionsFor(h, "dynamic-tool", {
        env: { FAKE_CODEX_MODE: "dynamic-tool", FAKE_CODEX_LABEL: "dyn-default-off" },
      });
      const session = await adapter.start(opts, h.dir);
      const result = await collect(
        adapter.prompt(session, PROMPT, new AbortController().signal, opts),
      );
      expect(result.error).toBeUndefined();
      expect(onToolCall).not.toHaveBeenCalled();
      const log = await readLog(h);
      expect(log).toContain('"experimentalApi":false');
      expect(log).not.toContain('"dynamicTools"');
      expect(log).toContain(
        ' dyn-default-off {"contentItems":[{"type":"inputText","text":"Dynamic tool \\"send_parent_note\\" is not available: no dynamic tool handler is registered on this AgentPort session."}],"success":false}',
      );
      await adapter.dispose(session);
    } finally {
      await h.cleanup();
    }
  });
});

describe("AgentPort configuration for Codex timing and capacity", () => {
  it("projects the turn timing fields and enableDynamicTools into provider runtime options", () => {
    const config = Config({
      providers: {
        codex: {
          turnStartTimeoutMs: 15_000,
          turnIdleTimeoutMs: 120_000,
          maxConcurrent: 2,
          enableDynamicTools: true,
        },
      },
    } as never);
    const options = resolveProviderOptions("codex", config);
    expect(options.turnStartTimeoutMs).toBe(15_000);
    expect(options.turnIdleTimeoutMs).toBe(120_000);
    expect(options.enableDynamicTools).toBe(true);
    expect(config.providers.codex?.maxConcurrent).toBe(2);
  });

  it("rejects a non-positive or fractional per-adapter maxConcurrent", () => {
    expect(() => Config({ providers: { codex: { maxConcurrent: 0 } } } as never)).toThrow();
    expect(() => Config({ providers: { codex: { maxConcurrent: 1.5 } } } as never)).toThrow();
  });
});
