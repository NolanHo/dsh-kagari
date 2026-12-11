import { access, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderRuntimeOptions } from "../src/types.ts";

const queryMock = vi.fn();

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

const { ClaudeAdapter } = await import("../src/adapters/claude.ts");

const OPTIONS: ProviderRuntimeOptions = {
  command: "claude",
  args: [],
  env: {},
  permissionMode: "bypassPermissions",
};

function makeFileBlock(name: string, bytes: number): ContentBlock {
  return {
    type: "file",
    attachment: {
      id: `att-${name}`,
      name,
      bytes,
      mediaType: "text/plain",
      sha256: "0".repeat(64),
    },
  } as unknown as ContentBlock;
}

describe("ClaudeAdapter staging and lifecycle hardening", () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it("cleans up staged tempDir and removes abort listener when query() throws synchronously", async () => {
    const ctx = new Context();
    ctx.provide("attachments", {
      async *readFileStream() {
        yield Buffer.from("secret-bytes");
      },
    } as never);

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

    const stagedDirsBefore = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("agentport-claude-")),
    );

    queryMock.mockImplementation((arg: { prompt: AsyncIterable<unknown> }) => {
      // Capture prompt reference to prove staging ran before synchronous throw.
      expect(typeof arg.prompt).toBe("object");
      throw new Error("sync sdk boom");
    });

    const run = async (): Promise<void> => {
      for await (const _event of adapter.prompt(
        session,
        [makeFileBlock("../../evil.txt", 12)],
        controller.signal,
        OPTIONS,
      )) {
        // unreachable
      }
    };

    await expect(run()).rejects.toThrow("sync sdk boom");
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    const stagedDirsAfter = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("agentport-claude-") && !stagedDirsBefore.has(name),
    );
    expect(stagedDirsAfter).toEqual([]);
    await adapter.dispose(session);
  });

  it("stages duplicate and traversal file names without overwriting and cleans up after query", async () => {
    const ctx = new Context();
    let call = 0;
    ctx.provide("attachments", {
      async *readFileStream() {
        call += 1;
        yield Buffer.from(`payload-${call}`);
      },
    } as never);

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");

    const stagedPaths: string[] = [];
    queryMock.mockImplementation(
      (arg: {
        prompt: AsyncIterable<{ message: { content: Array<{ type: string; text?: string }> } }>;
      }) => {
        async function* stream() {
          for await (const msg of arg.prompt) {
            for (const block of msg.message.content) {
              if (block.type === "text" && block.text !== undefined) {
                const lines = block.text.split("\n");
                if (lines.length === 2) stagedPaths.push(lines[1]!);
              }
            }
          }
          yield { type: "result", subtype: "success", is_error: false };
        }
        const gen = stream();
        return Object.assign(gen, { close: vi.fn(), interrupt: vi.fn(async () => undefined) });
      },
    );

    const events = [];
    for await (const event of adapter.prompt(
      session,
      [makeFileBlock("../../dup.txt", 9), makeFileBlock("sub/dup.txt", 9)],
      new AbortController().signal,
      OPTIONS,
    )) {
      events.push(event);
    }

    expect(stagedPaths).toHaveLength(2);
    expect(basename(stagedPaths[0]!)).toBe("0-dup.txt");
    expect(basename(stagedPaths[1]!)).toBe("1-dup.txt");
    expect(dirname(stagedPaths[0]!)).toBe(dirname(stagedPaths[1]!));
    expect(events).toContainEqual({ kind: "turn_end", stopReason: "completed" });
    // Temp directory must be removed in finally.
    await expect(access(dirname(stagedPaths[0]!))).rejects.toThrow();
    await adapter.dispose(session);
  });

  it("returns immediately without calling query() when signal is pre-aborted", async () => {
    const ctx = new Context();
    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const controller = new AbortController();
    controller.abort("already-stopped");

    const events = [];
    for await (const event of adapter.prompt(
      session,
      [{ type: "text", text: "hello" }],
      controller.signal,
      OPTIONS,
    )) {
      events.push(event);
    }
    expect(events).toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();
    await adapter.dispose(session);
  });

  it("does not spawn query() and cleans up tempDir if disposed while resolving attachments", async () => {
    const gate = Promise.withResolvers<void>();
    const ctx = new Context();
    ctx.provide("attachments", {
      async *readFileStream() {
        await gate.promise;
        yield Buffer.from("delayed");
      },
    } as never);

    const stagedDirsBefore = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("agentport-claude-")),
    );

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");

    const collect = (async () => {
      const events = [];
      for await (const event of adapter.prompt(
        session,
        [makeFileBlock("delayed.txt", 7)],
        new AbortController().signal,
        OPTIONS,
      )) {
        events.push(event);
      }
      return events;
    })();

    // Wait a microtask so prompt() is awaiting readFileStream(), then dispose.
    await Promise.resolve();
    await adapter.dispose(session);
    gate.resolve();

    await expect(collect).resolves.toEqual([]);
    expect(queryMock).not.toHaveBeenCalled();

    const leaked = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("agentport-claude-") && !stagedDirsBefore.has(name),
    );
    expect(leaked).toEqual([]);
  });

  it("cleans up tempDir if staging fails mid-loop", async () => {
    const ctx = new Context();
    let count = 0;
    ctx.provide("attachments", {
      async *readFileStream() {
        count += 1;
        yield Buffer.from(`chunk-${count}`);
      },
    } as never);

    const stagedDirsBefore = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("agentport-claude-")),
    );

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");

    // Passing a file name longer than filesystem NAME_MAX (255 bytes) forces writeFile ENAMETOOLONG on the 2nd item.
    const tooLong = "x".repeat(500);
    const run = async (): Promise<void> => {
      for await (const _event of adapter.prompt(
        session,
        [makeFileBlock("ok.txt", 7), makeFileBlock(tooLong, 7)],
        new AbortController().signal,
        OPTIONS,
      )) {
        // unreachable
      }
    };

    await expect(run()).rejects.toThrow();
    const leaked = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("agentport-claude-") && !stagedDirsBefore.has(name),
    );
    expect(leaked).toEqual([]);
    await adapter.dispose(session);
  });

  it("enables includePartialMessages and streams live deltas without duplicating assistant text", async () => {
    const ctx = new Context();
    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");

    queryMock.mockImplementation((arg: { options: { includePartialMessages?: boolean } }) => {
      expect(arg.options.includePartialMessages).toBe(true);
      async function* stream() {
        yield {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "live " },
          },
        };
        yield {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "chunk" },
          },
        };
        yield {
          type: "assistant",
          message: { content: [{ type: "text", text: "live chunk" }] },
        };
        yield { type: "result", subtype: "success", is_error: false };
      }
      return Object.assign(stream(), { close: vi.fn(), interrupt: vi.fn(async () => undefined) });
    });

    const events = [];
    for await (const event of adapter.prompt(
      session,
      [{ type: "text", text: "hi" }],
      new AbortController().signal,
      OPTIONS,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { kind: "text_delta", text: "live " },
      { kind: "text_delta", text: "chunk" },
      { kind: "turn_end", stopReason: "completed" },
    ]);
    await adapter.dispose(session);
  });

  it("unblocks promptly when signal aborts a wedged prompt() iterator and cleans up child", async () => {
    const ctx = new Context();
    const terminate = vi.fn();
    const waitForExit = vi.fn(async () => true);
    ctx.provide("subprocess", {
      spawn: () => ({
        stdin: {
          write: vi.fn(),
          end: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          removeListener: vi.fn(),
        },
        stdout: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        stderr: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        done: new Promise(() => undefined),
        terminate,
        waitForExit,
      }),
    } as never);

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const close = vi.fn();
    const interrupt = vi.fn(() => new Promise<void>(() => undefined));
    const started = Promise.withResolvers<void>();

    queryMock.mockImplementation(
      (arg: {
        options: {
          spawnClaudeCodeProcess?: (opts: {
            command: string;
            args: string[];
            cwd: string;
            env: Record<string, string | undefined>;
            signal: AbortSignal;
          }) => unknown;
        };
      }) => {
        arg.options.spawnClaudeCodeProcess?.({
          command: "claude",
          args: [],
          cwd: "/tmp",
          env: {},
          signal: new AbortController().signal,
        });
        const wedged: AsyncIterable<unknown> = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                started.resolve();
                return new Promise(() => undefined);
              },
            };
          },
        };
        return Object.assign(wedged, { close, interrupt });
      },
    );

    const controller = new AbortController();
    const collected = (async () => {
      const events = [];
      for await (const event of adapter.prompt(
        session,
        [{ type: "text", text: "wedged" }],
        controller.signal,
        OPTIONS,
      )) {
        events.push(event);
      }
      return events;
    })();

    await started.promise;
    controller.abort("cancelled");
    await expect(collected).resolves.toEqual([]);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    await adapter.dispose(session);
  });

  it("cancel() interrupts, aborts, and terminates a wedged Claude prompt deterministically", async () => {
    const ctx = new Context();
    const terminate = vi.fn();
    const waitForExit = vi.fn(async () => true);
    ctx.provide("subprocess", {
      spawn: () => ({
        stdin: {
          write: vi.fn(),
          end: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          removeListener: vi.fn(),
        },
        stdout: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        stderr: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        done: new Promise(() => undefined),
        terminate,
        waitForExit,
      }),
    } as never);

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const close = vi.fn();
    const interrupt = vi.fn(async () => undefined);
    const started = Promise.withResolvers<void>();
    let capturedAbort: AbortController | undefined;

    queryMock.mockImplementation(
      (arg: {
        options: {
          abortController?: AbortController;
          spawnClaudeCodeProcess?: (opts: {
            command: string;
            args: string[];
            cwd: string;
            env: Record<string, string | undefined>;
            signal: AbortSignal;
          }) => unknown;
        };
      }) => {
        capturedAbort = arg.options.abortController;
        arg.options.spawnClaudeCodeProcess?.({
          command: "claude",
          args: [],
          cwd: "/tmp",
          env: {},
          signal: new AbortController().signal,
        });
        const wedged: AsyncIterable<unknown> = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                started.resolve();
                return new Promise(() => undefined);
              },
            };
          },
        };
        return Object.assign(wedged, { close, interrupt });
      },
    );

    const collected = (async () => {
      const events = [];
      for await (const event of adapter.prompt(
        session,
        [{ type: "text", text: "wedged-cancel" }],
        new AbortController().signal,
        OPTIONS,
      )) {
        events.push(event);
      }
      return events;
    })();

    await started.promise;
    await adapter.cancel(session);
    await expect(collected).resolves.toEqual([]);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(capturedAbort?.signal.aborted).toBe(true);
    expect(close).toHaveBeenCalled();
    expect(terminate).toHaveBeenCalled();
    await adapter.dispose(session);
  });

  it("cancel() awaits interrupt before aborting and survives synchronous interrupt throws", async () => {
    const ctx = new Context();
    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const order: string[] = [];
    const started = Promise.withResolvers<void>();

    queryMock.mockImplementation((arg: { options: { abortController?: AbortController } }) => {
      arg.options.abortController?.signal.addEventListener("abort", () => order.push("abort"), {
        once: true,
      });
      const wedged: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              started.resolve();
              return new Promise(() => undefined);
            },
          };
        },
      };
      return Object.assign(wedged, {
        close: vi.fn(() => order.push("close")),
        interrupt: vi.fn(async () => {
          order.push("interrupt-start");
          await Promise.resolve();
          order.push("interrupt-end");
        }),
      });
    });

    const collected = (async () => {
      for await (const _event of adapter.prompt(
        session,
        [{ type: "text", text: "grace-order" }],
        new AbortController().signal,
        OPTIONS,
      )) {
        // unreachable
      }
    })();

    await started.promise;
    await adapter.cancel(session);
    await collected;
    expect(order.slice(0, 3)).toEqual(["interrupt-start", "interrupt-end", "abort"]);
    await adapter.dispose(session);

    // Synchronous throw from interrupt() must not prevent abort/cleanup.
    const session2 = await adapter.start(OPTIONS, "/tmp");
    const started2 = Promise.withResolvers<void>();
    let aborted2 = false;
    queryMock.mockImplementation((arg: { options: { abortController?: AbortController } }) => {
      arg.options.abortController?.signal.addEventListener("abort", () => {
        aborted2 = true;
      });
      const wedged: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              started2.resolve();
              return new Promise(() => undefined);
            },
          };
        },
      };
      return Object.assign(wedged, {
        close: vi.fn(),
        interrupt: vi.fn(() => {
          throw new Error("transport already closed");
        }),
      });
    });

    const collected2 = (async () => {
      for await (const _event of adapter.prompt(
        session2,
        [{ type: "text", text: "sync-throw" }],
        new AbortController().signal,
        OPTIONS,
      )) {
        // unreachable
      }
    })();

    await started2.promise;
    await adapter.cancel(session2);
    await collected2;
    expect(aborted2).toBe(true);
    await adapter.dispose(session2);
  });

  it("dispose() bounds a wedged query.interrupt() instead of hanging forever", async () => {
    const ctx = new Context();
    const terminate = vi.fn();
    const waitForExit = vi.fn(async () => true);
    ctx.provide("subprocess", {
      spawn: () => ({
        stdin: {
          write: vi.fn(),
          end: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          removeListener: vi.fn(),
        },
        stdout: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        stderr: { on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
        done: new Promise(() => undefined),
        terminate,
        waitForExit,
      }),
    } as never);

    const adapter = new ClaudeAdapter(ctx);
    const session = await adapter.start(OPTIONS, "/tmp");
    const started = Promise.withResolvers<void>();
    queryMock.mockImplementation(
      (arg: {
        options: {
          spawnClaudeCodeProcess?: (opts: {
            command: string;
            args: string[];
            cwd: string;
            env: Record<string, string | undefined>;
            signal: AbortSignal;
          }) => unknown;
        };
      }) => {
        arg.options.spawnClaudeCodeProcess?.({
          command: "claude",
          args: [],
          cwd: "/tmp",
          env: {},
          signal: new AbortController().signal,
        });
        const wedged: AsyncIterable<unknown> = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                started.resolve();
                return new Promise(() => undefined);
              },
            };
          },
        };
        return Object.assign(wedged, {
          close: vi.fn(),
          interrupt: vi.fn(() => new Promise<void>(() => undefined)),
        });
      },
    );

    const collected = (async () => {
      for await (const _event of adapter.prompt(
        session,
        [{ type: "text", text: "wedged-dispose" }],
        new AbortController().signal,
        OPTIONS,
      )) {
        // unreachable
      }
    })();

    await started.promise;
    const t0 = Date.now();
    await adapter.dispose(session);
    await collected;
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(terminate).toHaveBeenCalled();
  });
});
