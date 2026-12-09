import { describe, expect, it } from "vitest";
import type { Config, HarnessConfig } from "../src/config.ts";
import {
  applyRunOptions,
  harnessRuntime,
  resolveHarness,
  validateHarnesses,
} from "../src/harness.ts";
import type { ExternalAdapter, ProviderRuntimeOptions } from "../src/types.ts";

const adapter: ExternalAdapter = {
  id: "omp",
  label: "OMP",
  async available() {
    return true;
  },
  async start() {
    return { remoteId: "remote", cwd: "/tmp" };
  },
  async *prompt() {},
  async cancel() {},
  async dispose() {},
};

const base: ProviderRuntimeOptions = { command: "omp", args: [], env: {} };

describe("harnessRuntime", () => {
  it("maps every supported OMP field into an immutable run runtime", () => {
    const harness: HarnessConfig = {
      adapter: "omp",
      appendSystemPrompt: "append",
      model: "model-a",
      reasoningEffort: "high",
    };
    const runtime = harnessRuntime("reviewer", harness, adapter, base);
    expect(runtime).toMatchObject({
      appendSystemPrompt: "append",
      model: "model-a",
      reasoningEffort: "high",
    });
    expect(runtime).not.toBe(base);
  });

  it("applies inline runtime overrides over a harness base", () => {
    const runtime = applyRunOptions(
      "inline",
      { appendSystemPrompt: "inline", reasoningEffort: "low" },
      adapter,
      { ...base, appendSystemPrompt: "harness", model: "base-model" },
    );
    expect(runtime).toMatchObject({
      appendSystemPrompt: "inline",
      reasoningEffort: "low",
      model: "base-model",
    });
  });
  it("rejects an adapter mismatch and an empty prompt channel", () => {
    expect(() => harnessRuntime("mismatch", { adapter: "claude" }, adapter, base)).toThrow(
      "agentport/harness-adapter-mismatch",
    );
    expect(() =>
      harnessRuntime("empty", { adapter: "omp", appendSystemPrompt: "  " }, adapter, base),
    ).toThrow("agentport/harness-unsupported");
  });
});

describe("validateHarnesses", () => {
  it("rejects a harness without an adapter", () => {
    expect(() =>
      validateHarnesses({
        idleTimeoutMs: 1,
        turnWatchdogMs: 1,
        maxConcurrent: 1,
        permission: "reject",
        providers: {},
        harnesses: { broken: {} as HarnessConfig },
      }),
    ).toThrow("agentport/harness-unsupported");
  });
});

describe("resolveHarness", () => {
  const makeConfig = (harnesses: Config["harnesses"]): Config => ({
    idleTimeoutMs: 1,
    turnWatchdogMs: 1,
    maxConcurrent: 1,
    permission: "reject",
    providers: {},
    harnesses,
  });
  const config: Config = makeConfig({
    reviewer: { adapter: "omp", appendSystemPrompt: "review" },
    coder: { adapter: "codex" },
  });

  it("selects no harness when none was requested", () => {
    expect(resolveHarness(undefined, "omp", config)).toBeUndefined();
  });

  it("resolves a harness that targets the running adapter", () => {
    expect(resolveHarness("reviewer", "omp", config)).toEqual({
      adapter: "omp",
      appendSystemPrompt: "review",
    });
  });

  it("lists the configured harness ids for an unknown harness", () => {
    expect(() => resolveHarness("ghost", "omp", config)).toThrow(
      'agentport/harness-unknown: harness "ghost" is not configured (available: reviewer, coder)',
    );
    expect(() => resolveHarness("ghost", "omp", makeConfig({}))).toThrow("(available: none)");
  });

  it("rejects a harness that targets another adapter", () => {
    expect(() => resolveHarness("coder", "omp", config)).toThrow(
      'agentport/harness-adapter-mismatch: harness "coder" targets "codex", not "omp"',
    );
  });
});
