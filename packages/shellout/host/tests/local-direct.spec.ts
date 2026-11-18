/**
 * Foreground shell commands must remain usable when the runner's state/spill
 * storage is unavailable: the direct path writes no shim or state files.
 */
import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vitest";

import { ShelloutExecutor, resolveConfig } from "../src/dsh/provider.ts";

describe("foreground direct execution", () => {
  it("runs a foreground command without touching the runner", async () => {
    let requests = 0;
    const client = {
      descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 1_024 },
      executions: [],
      request: async () => {
        requests += 1;
        throw new Error("runner must not be used for a foreground command");
      },
      onSettled: () => () => {},
      onClose: () => () => {},
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const ctx = new Context();
    const executor = new ShelloutExecutor(
      ctx,
      resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 1_024 } }),
      client as never,
    );
    const spec = executor.resolve({ command: "printf direct-ok", timeoutMs: 5_000 });
    const execution = await executor.execute(spec);
    const result = await execution.result();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.text).toBe("direct-ok");
    expect(requests).toBe(0);
    await (ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });

  it("honors the foreground deadline and abort signal", async () => {
    const make = () => {
      const client = {
        descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 1_024 },
        executions: [],
        request: async () => ({}),
        onSettled: () => () => {},
        onClose: () => () => {},
        onDisconnect: () => () => {},
        onReconnect: () => () => {},
        close: () => {},
      };
      const ctx = new Context();
      return {
        ctx,
        executor: new ShelloutExecutor(
          ctx,
          resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 1_024 } }),
          client as never,
        ),
      };
    };
    const timed = make();
    const timeoutResult = await (
      await timed.executor.execute(timed.executor.resolve({ command: "sleep 30", timeoutMs: 100 }))
    ).result();
    expect(timeoutResult.timedOut).toBe(true);
    await (timed.ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();

    const aborted = make();
    const controller = new AbortController();
    const process = await aborted.executor.execute(
      aborted.executor.resolve({
        command: "sleep 30",
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    );
    controller.abort();
    const abortResult = await process.result();
    expect(abortResult.aborted).toBe(true);
    await (aborted.ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });

  it("classifies an aborted TERM-trapping command as killed", async () => {
    const client = {
      descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 64 },
      executions: [],
      request: async () => ({}),
      onSettled: () => () => {},
      onClose: () => () => {},
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const ctx = new Context();
    const executor = new ShelloutExecutor(
      ctx,
      resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 64, graceMs: 100 } }),
      client as never,
    );
    const controller = new AbortController();
    const execution = await executor.execute(
      executor.resolve({
        command: "trap 'exit 0' TERM; sleep 30",
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    );
    controller.abort();
    const result = await execution.result();
    expect(result.aborted).toBe(true);
    expect(execution.status).toBe("killed");
    await (ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });

  it("settles when a detached descendant keeps the pipes open", async () => {
    const client = {
      descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 64 },
      executions: [],
      request: async () => ({}),
      onSettled: () => () => {},
      onClose: () => () => {},
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const ctx = new Context();
    const executor = new ShelloutExecutor(
      ctx,
      resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 64, graceMs: 100 } }),
      client as never,
    );
    const started = Date.now();
    const result = await (
      await executor.execute(
        executor.resolve({ command: "setsid sh -c 'sleep 5' & exit 0", timeoutMs: 5_000 }),
      )
    ).result();
    expect(Date.now() - started).toBeLessThan(2_000);
    await (ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });

  it("waits for stream close and retains the output tail", async () => {
    const client = {
      descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 64 },
      executions: [],
      request: async () => ({}),
      onSettled: () => () => {},
      onClose: () => () => {},
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const ctx = new Context();
    const executor = new ShelloutExecutor(
      ctx,
      resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 64 } }),
      client as never,
    );
    const spec = executor.resolve({
      command: "(trap '' TERM; sleep 0.1; printf 'FAIL\\n') & printf 'PASS\\n'",
      timeoutMs: 5_000,
      stdoutMaxBytes: 64,
    });
    const result = await (await executor.execute(spec)).result();
    expect(result.stdout.text).toContain("PASS");
    expect(result.stdout.text).toContain("FAIL");
    await (ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();

    const tail = await (
      await executor.execute(
        executor.resolve({
          command: "printf '0123456789-abcdefghij'",
          timeoutMs: 5_000,
          stdoutMaxBytes: 10,
        }),
      )
    ).result();
    expect(tail.stdout.truncated).toBe(true);
    expect(tail.stdout.text).toBe("abcdefghij");
  });

  it("still sends background jobs through the runner", async () => {
    const requested: string[] = [];
    const client = {
      descriptor: { cwd: "/tmp", timeoutMs: 5_000, maxTimeoutMs: 5_000, maxOutputBytes: 1_024 },
      executions: [],
      request: async (method: string) => {
        requested.push(method);
        return method === "exec" ? { executionId: "x" } : { text: "", nextOffset: 0, lossy: false };
      },
      onSettled: () => () => {},
      onClose: () => () => {},
      onDisconnect: () => () => {},
      onReconnect: () => () => {},
      close: () => {},
    };
    const ctx = new Context();
    const executor = new ShelloutExecutor(
      ctx,
      resolveConfig({ foregroundDirect: true, local: { maxOutputBytes: 1_024 } }),
      client as never,
    );
    const spec = executor.resolve({ command: "sleep 60", timeoutMs: 5_000, onExpiry: "none" });
    void executor.execute(spec).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested).toContain("exec");
    await (ctx as unknown as { dispose?: () => Promise<void> }).dispose?.();
  });
});
