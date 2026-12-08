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
    let stagedDirsBefore: Set<string>;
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

    stagedDirsBefore = new Set(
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
});
