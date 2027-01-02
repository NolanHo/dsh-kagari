import { describe, expect, it } from "vitest";
import { apply, createCommandEvaluator, inject, name } from "../src/admission.ts";

function makeHarness(config = {}) {
  let preExec: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined;
  const ctx = {
    tools: {},
    get(service: string) {
      if (service === "agentPresets") {
        return {
          composedPreset(agentCtx: { preset?: string }) {
            return agentCtx?.preset;
          },
        };
      }
      return undefined;
    },
    effect(fn: () => (() => void) | void) {
      fn();
    },
    on(event: string, listener: (...args: never[]) => unknown) {
      if (event === "tools/pre-execute") {
        preExec = listener as unknown as (exec: unknown, next: () => unknown) => Promise<unknown>;
      }
      return () => {};
    },
  };
  apply(ctx, config);
  return {
    run: (exec: unknown) => preExec!(exec, () => ({ kind: "allow" })),
  };
}

describe("dsh-shell-policy/admission", () => {
  it("exports plugin contract and evaluates structural rules", () => {
    expect(name).toBe("dsh-shell-admission");
    expect(inject).toEqual(["tools"]);
    const evalCmd = createCommandEvaluator();
    expect(evalCmd("rm -rf /")?.policy).toBe("forbidden");
    expect(evalCmd("echo 'rm -rf /'")).toBeUndefined();
  });

  it("blocks dangerous commands on regular sessions and Supermesh workers, skips control roles", async () => {
    const hints = new Set<string>(["worker-1"]);
    const sym = Symbol.for("dsh-supermesh.worker-session-hints");
    (globalThis as Record<symbol, unknown>)[sym] = hints;
    try {
      const h = makeHarness();

      // Regular coding session -> blocked
      const resRegular = (await h.run({
        name: "bash",
        agent: { id: "sess-1", ctx: { preset: "standard" } },
        arguments: { command: "rm -rf /" },
      })) as { kind: string; reason?: string };
      expect(resRegular.kind).toBe("deny");
      expect(resRegular.reason).toContain("KAGARI_FORBIDDEN");

      // Supermesh Worker -> blocked
      const resWorker = (await h.run({
        name: "bash",
        agent: { id: "worker-1", session: { id: "worker-1" }, ctx: { preset: "ptc" } },
        arguments: { command: "pkill node" },
      })) as { kind: string };
      expect(resWorker.kind).toBe("deny");

      // Supermesh Manager -> skipped by default
      const resMgr = (await h.run({
        name: "bash",
        agent: { id: "mgr-1", ctx: { preset: "manager" } },
        arguments: { command: "rm -rf /tmp/scratch" },
      })) as { kind: string };
      expect(resMgr.kind).toBe("allow");

      // Mnemon background agent -> skipped
      const resMnemon = (await h.run({
        name: "bash",
        agent: { id: "mnemon-review-1" },
        arguments: { command: "rm -rf /tmp/scratch" },
      })) as { kind: string };
      expect(resMnemon.kind).toBe("allow");
    } finally {
      delete (globalThis as Record<symbol, unknown>)[sym];
    }
  });
});
