import { Context } from "@deepseek-ai/cordis";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/index.ts";

const cleanup: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface Mounted {
  readonly providers: string[];
  readonly warnings: string[];
}

async function mount(overrides: Record<string, unknown> = {}): Promise<Mounted> {
  const home = await mkdtemp(join(tmpdir(), "agentport-plugin-"));
  cleanup.push(home);
  vi.stubEnv("DSH_HOME", home);
  const providers: string[] = [];
  const warnings: string[] = [];
  const subagents = {
    async prompt() {
      return { messageId: "m" };
    },
    interruptByParent() {
      return { accepted: true };
    },
    async sendMessage() {
      return "message";
    },
    interrupt() {},
    registerProvider(provider: { readonly name: string }) {
      providers.push(provider.name);
      return () => undefined;
    },
    getProvider(name: string) {
      return name === "agentport:omp" ? { name } : undefined;
    },
    async listChildren() {
      return [];
    },
  };
  const ctx = new Context();
  vi.spyOn(ctx.logger, "warn").mockImplementation((message) => {
    warnings.push(String(message));
  });
  ctx.provide("tools", {
    register() {
      throw new Error("agentport must not register a model-facing tool");
    },
  });
  ctx.provide("subagents", subagents as never);
  ctx.provide("subprocess", {
    spawn() {
      throw new Error("not used");
    },
  });
  ctx.provide("sessions", {});
  ctx.provide("sessionData", {});
  ctx.provide("agents", {
    get() {
      return undefined;
    },
  });
  await apply(ctx, {
    idleTimeoutMs: 600_000,
    maxConcurrent: 8,
    permission: "reject",
    providers: {},
    harnesses: {},
    ...overrides,
  } as never);
  return { providers, warnings };
}

describe("agentport plugin", () => {
  it("registers one subagent provider per available adapter and no tools", async () => {
    const { providers } = await mount({
      providers: {
        omp: { enabled: true, command: process.execPath },
        codex: { enabled: false },
        claude: { enabled: false },
      },
    });

    expect(providers).toEqual(["agentport:omp"]);
  });

  it("warns when the removed model-catalog keys are still configured", async () => {
    const { warnings } = await mount({
      providers: { omp: { enabled: false }, codex: { enabled: false }, claude: { enabled: false } },
      models: { native: { adapter: "dsh", model: "deepseek-flash" } },
      defaultModel: "native",
    });

    expect(warnings.some((message) => message.includes("config.models"))).toBe(true);
  });

  it("registers nothing when every configured adapter is unavailable", async () => {
    const { providers } = await mount({
      providers: {
        omp: { enabled: true, command: "/definitely/not/an/executable" },
        codex: { enabled: false },
        claude: { enabled: false },
      },
    });

    expect(providers).toEqual([]);
  });
});
