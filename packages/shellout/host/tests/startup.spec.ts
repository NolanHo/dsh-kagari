/**
 * The plugin's startup contract: a runner that is not up yet must not remove the
 * tool from the process.
 *
 * The old behaviour returned early when the controller missed the startup
 * window, so every session in that process silently lost `shell` until the next
 * restart — one slow handshake became a permanent capability loss. The tool is
 * now registered before the first attempt and the connection keeps retrying.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { apply, resolveConfig } from "../src/index.js";
import {
  BoundedStreamBuffer,
  MAX_STREAM_BUFFER_CHARS,
  registerShellTool,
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
});
