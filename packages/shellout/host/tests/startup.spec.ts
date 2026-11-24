/**
 * The plugin's startup contract: a runner that is not up yet must not remove the
 * tool from the process.
 *
 * The old behaviour returned early when the controller missed the startup
 * window, so every session in that process silently lost `shell` until the next
 * restart — one slow handshake became a permanent capability loss. The tool is
 * now registered before the first attempt and the connection keeps retrying.
 */
import { describe, expect, test } from "vitest";
import { apply } from "../src/index.js";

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
        hosts: { mac: { target: "nolan-mac" } },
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
});
