/**
 * The plugin's startup contract: a runner that is not up yet must not remove the
 * tool from the process.
 *
 * The old behaviour returned early when the controller missed the startup
 * window, so every session in that process silently lost `shell` until the next
 * restart — one slow handshake became a permanent capability loss. The tool is
 * now registered before the first attempt and the connection keeps retrying.
 */
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  encodeFrame,
  type Envelope,
} from "dsh-shellout-protocol";
import { apply, resolveConfig, type ShelloutHosts } from "../src/index.js";
import {
  BoundedStreamBuffer,
  MAX_STREAM_BUFFER_CHARS,
  registerShellTool,
  resolveTimeoutMs,
} from "../src/dsh/tool.js";

interface Registered {
  readonly name: string;
}

/** A cordis context stub: services, effects, injection and logs, nothing else. */
function stubContext(): {
  ctx: Record<string, unknown>;
  registered: Registered[];
  warnings: string[];
  dispose: () => void;
} {
  const registered: Registered[] = [];
  const warnings: string[] = [];
  const disposers: Array<() => void> = [];
  const ctx = {
    provide(): void {},
    effect(run: () => void | (() => void)): () => void {
      const disposer = run();
      if (typeof disposer === "function") disposers.push(disposer);
      return () => {};
    },
    get(): undefined {
      return undefined;
    },
    inject(_names: string[], run: (scope: unknown) => void): void {
      run({ tools: { register: (definition: Registered) => registered.push(definition) } });
    },
    logger: { warn: (message: string) => warnings.push(message), info: (): void => {} },
  };
  return {
    ctx,
    registered,
    warnings,
    dispose: () => {
      for (const disposer of disposers) disposer();
    },
  };
}

describe("shellout startup", () => {
  test("registers the shell tool even when the runner never answers", async () => {
    const { ctx, registered, warnings, dispose } = stubContext();
    await apply(
      ctx as never,
      {
        socketPath: `/tmp/dsh-shellout-test-${String(process.pid)}-absent.sock`,
        hosts: { mac: { target: "remote-mac" } },
        connectTimeoutMs: 20,
        connectRetryMs: 40,
      } as never,
    );
    expect(registered.map((entry) => entry.name)).toContain("shell");
    expect(warnings.join("\n")).toMatch(/stays registered/);
    dispose();
  });

  test("keeps the surface unchanged when no host is configured", async () => {
    const { ctx, registered, warnings, dispose } = stubContext();
    await apply(
      ctx as never,
      {
        socketPath: `/tmp/dsh-shellout-test-${String(process.pid)}-absent.sock`,
        hosts: {},
        connectTimeoutMs: 20,
        connectRetryMs: 40,
      } as never,
    );
    expect(registered).toHaveLength(0);
    expect(warnings.join("\n")).toMatch(/named-host service is unavailable/);
    dispose();
  });

  test("cancels startup retry loop promptly when disposed", async () => {
    const { ctx, dispose } = stubContext();
    const started = Date.now();
    const pending = apply(
      ctx as never,
      {
        socketPath: `/tmp/dsh-shellout-test-${String(process.pid)}-dispose.sock`,
        hosts: { mac: { target: "remote-mac" } },
        connectTimeoutMs: 20,
        connectRetryMs: 5_000,
      } as never,
    );
    setTimeout(() => dispose(), 40);
    await pending;
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  test("resolveConfig falls back to os.homedir() when HOME and DSH_HOME are unset", () => {
    const resolved = resolveConfig({}, {});
    expect(resolved.socketPath).toBe(join(homedir(), ".dsh", "shellout", "control.sock"));
  });

  test("bounds background shell job streams and tracks lossy tail offsets", async () => {
    const buf = new BoundedStreamBuffer(8);
    buf.append("12345");
    expect(buf.read(0)).toEqual({ text: "12345", nextOffset: 5, lossy: false });
    buf.append("67890");
    expect(buf.read(0)).toEqual({ text: "34567890", nextOffset: 10, lossy: true });
    expect(buf.read(5)).toEqual({ text: "67890", nextOffset: 10, lossy: false });

    const chunk = "a".repeat(400_000);
    const tail = "END-TAIL";
    const captured: Array<{
      name: string;
      execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<string>;
    }> = [];
    let outputRead:
      | ((from: number) => { text: string; nextOffset: number; lossy: boolean })
      | undefined;
    let donePromise: Promise<{ status: string; detail: string }> | undefined;

    const fakeJobs = {
      start(spec: {
        output: readonly {
          channel: string;
          read: (from: number) => { text: string; nextOffset: number; lossy: boolean };
        }[];
        run: (job: { id: string; updateProgress: (line: string) => void }) => {
          cancel: () => void;
          done: Promise<{ status: string; detail: string }>;
        };
      }) {
        outputRead = spec.output.find((o) => o.channel === "stdout")?.read;
        donePromise = spec.run({ id: "job-bg-1", updateProgress: () => {} }).done;
        return "job-bg-1";
      },
    };
    const fakeCtx = {
      get: (name: string) => (name === "jobs" ? fakeJobs : undefined),
      inject: (_deps: string[], cb: (scope: unknown) => void) =>
        cb({
          tools: {
            register: (def: {
              name: string;
              execute: (
                args: Record<string, unknown>,
                exec: Record<string, unknown>,
              ) => Promise<string>;
            }) => {
              captured.push(def);
              return () => {};
            },
          },
        }),
    };
    const fakeHosts = {
      maxTimeoutMs: 60_000,
      startOn: async () => ({ runId: "r-1" }),
      killRun: async () => true,
      async *watchRun() {
        let offset = 0;
        for (let i = 0; i < 3; i += 1) {
          offset += chunk.length;
          yield {
            stream: "stdout" as const,
            nextOffset: offset,
            dataBase64: Buffer.from(chunk).toString("base64"),
            settled: false,
            exitCode: null,
            signal: null,
            timedOut: false,
          };
        }
        offset += tail.length;
        yield {
          stream: "stdout" as const,
          nextOffset: offset,
          dataBase64: Buffer.from(tail).toString("base64"),
          settled: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
        };
        yield {
          stream: "stderr" as const,
          nextOffset: 0,
          dataBase64: "",
          settled: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
        };
      },
    };

    await registerShellTool(fakeCtx as never, {
      hosts: fakeHosts as never,
      readScript: async () => ({ path: "", bytes: new Uint8Array() }),
    });
    const tool = captured.find((t) => t.name === "shell")!;
    await tool.execute(
      { host: "mac", command: "yes", background: true },
      { signal: new AbortController().signal, agent: { id: "agent-1" } },
    );
    await donePromise;
    const read = outputRead!(0);
    expect(read.lossy).toBe(true);
    expect(read.text.length).toBe(MAX_STREAM_BUFFER_CHARS);
    expect(read.text.endsWith(tail)).toBe(true);
    expect(read.nextOffset).toBe(chunk.length * 3 + tail.length);
  });

  test("retries full connection set when kill or watch plane fails transiently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shellout-partial-conn-"));
    const socketPath = join(dir, "control.sock");
    let attempts = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      attempts += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      // Fail the 2nd connection (kill plane on first attempt) so connectOnce
      // must tear down sup and retry rather than running permanently degraded.
      if (attempts === 2) {
        socket.destroy();
        return;
      }
      const decoder = new FrameDecoder();
      socket.on("data", (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (frame.kind === "req" && frame.method === "hello") {
            socket.write(
              encodeFrame({
                id: frame.id,
                kind: "res",
                method: "hello",
                payload: {
                  protocol: "2.0",
                  runnerBuild: "test",
                  runnerBootId: "boot-1",
                  descriptor: {
                    cwd: "/tmp",
                    timeoutMs: 1_000,
                    maxTimeoutMs: 10_000,
                    maxOutputBytes: 64_000,
                  },
                  maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
                  heartbeatMs: 60_000,
                },
              } satisfies Envelope),
            );
          } else if (frame.kind === "req" && frame.method === "supRead") {
            socket.write(
              encodeFrame({
                id: frame.id,
                kind: "res",
                method: "supRead",
                payload: {
                  nextOffset: 0,
                  dataBase64: "",
                  settled: true,
                  exitCode: 0,
                  signal: null,
                  timedOut: false,
                },
              } satisfies Envelope),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });

    let providedHosts: ShelloutHosts | undefined;
    const { ctx, dispose } = stubContext();
    ctx.provide = (_name: string, value: ShelloutHosts) => {
      providedHosts = value;
    };
    try {
      await apply(
        ctx as never,
        {
          socketPath,
          hosts: { mac: { target: "remote-mac" } },
          connectTimeoutMs: 200,
          connectRetryMs: 1_000,
          heartbeatMs: 60_000,
        } as never,
      );
      // Initial attempt failed on kill plane, so hosts is not yet connected.
      expect(providedHosts?.isConnected()).toBe(false);
      // Wait for retry timer (1_000 ms floor in scheduleRetry) to establish all three planes.
      const deadline = Date.now() + 2_500;
      while (!providedHosts?.isConnected() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(providedHosts?.isConnected()).toBe(true);
      await expect(
        providedHosts!.readRun({ runId: "r-1", stream: "stdout", offset: 0 }),
      ).resolves.toMatchObject({ settled: true });
    } finally {
      dispose();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("clamps invalid or out-of-range timeout_ms before calling runOn", async () => {
    const seenTimeouts: number[] = [];
    const captured: Array<{
      name: string;
      execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<string>;
    }> = [];
    const fakeCtx = {
      get: () => undefined,
      inject: (_deps: string[], cb: (scope: unknown) => void) =>
        cb({
          tools: {
            register: (def: {
              name: string;
              execute: (
                args: Record<string, unknown>,
                exec: Record<string, unknown>,
              ) => Promise<string>;
            }) => {
              captured.push(def);
              return () => {};
            },
          },
        }),
    };
    const fakeHosts = {
      maxTimeoutMs: 120_000,
      runOn: async (_host: string, req: { timeoutMs: number }) => {
        seenTimeouts.push(req.timeoutMs);
        return {
          stdout: "",
          stderr: "",
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
        };
      },
      killRun: async () => true,
    };

    await registerShellTool(fakeCtx as never, {
      hosts: fakeHosts as never,
      readScript: async () => ({ path: "", bytes: new Uint8Array() }),
    });
    const tool = captured.find((t) => t.name === "shell")!;
    const exec = { signal: new AbortController().signal };

    for (const raw of [-1, 0, 0.5, 5_000, 999_999]) {
      await tool.execute({ host: "mac", command: "true", timeout_ms: raw }, exec);
    }
    expect(seenTimeouts).toEqual([60_000, 60_000, 1, 5_000, 120_000]);
    expect(resolveTimeoutMs(Number.NaN, 120_000)).toBe(60_000);
    expect(resolveTimeoutMs(Number.POSITIVE_INFINITY, 120_000)).toBe(60_000);
    expect(resolveTimeoutMs(undefined, 30_000)).toBe(30_000);
  });
});
