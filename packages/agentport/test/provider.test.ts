import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ResolvedSubagentStartRequest } from "@deepseek-ai/dsh-subagent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { describe, expect, it, vi } from "vitest";
import { AgentPortProvider } from "../src/provider.ts";
import type { AgentPortService } from "../src/service.ts";
import type { ExternalAdapter } from "../src/types.ts";

const adapter: ExternalAdapter = {
  id: "fake",
  label: "Fake",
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

describe("AgentPortProvider", () => {
  it("forwards the resolved cwd and content prompt to a managed run", async () => {
    const dispose = vi.fn(async () => undefined);
    const startManaged = vi.fn(async () => ({
      childId: "child-1",
      remoteId: "remote-1",
      result: Promise.resolve({ output: [], stopReason: "completed" as const }),
      dispose,
    }));
    const service = { startManaged } as unknown as AgentPortService;
    const provider = new AgentPortProvider(service, adapter, {
      command: "fake",
      args: [],
      env: {},
      cwd: "/ignored",
    });
    const parent = { id: SessionId("parent-1") } as Agent;
    const request = {
      parent,
      prompt: [{ type: "text", text: "work" }],
      cwd: "/tmp/project",
      signal: new AbortController().signal,
      label: "job",
    } as ResolvedSubagentStartRequest;

    const run = await provider.start(request);

    expect(startManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        parent,
        content: request.prompt,
        prompt: { user: request.prompt },
        cwd: "/tmp/project",
        label: "job",
      }),
    );
    expect(run.id).toBe(SessionId("child-1"));
    await run.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("enforces the model allowlist before starting", async () => {
    const startManaged = vi.fn(async () => ({
      childId: "child-2",
      remoteId: "remote-2",
      result: Promise.resolve({ output: [], stopReason: "completed" as const }),
      dispose: async () => undefined,
    }));
    const service = { startManaged } as unknown as AgentPortService;
    const parent = { id: SessionId("parent-1") } as Agent;
    const request = {
      parent,
      prompt: [{ type: "text", text: "work" }],
      cwd: "/tmp",
      signal: new AbortController().signal,
      agentOptions: { model: "allowed" },
    } as ResolvedSubagentStartRequest;
    const allowed = new AgentPortProvider(
      service,
      adapter,
      {
        command: "fake",
        args: [],
        env: {},
      },
      ["allowed"],
    );
    await allowed.start(request);
    expect(startManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: expect.objectContaining({ model: "allowed" }),
      }),
    );

    const denied = new AgentPortProvider(
      service,
      adapter,
      {
        command: "fake",
        args: [],
        env: {},
      },
      ["other"],
    );
    await expect(denied.start({ ...request, agentOptions: { model: "denied" } })).rejects.toThrow(
      "agentport/model-not-allowed",
    );
    expect(startManaged).toHaveBeenCalledOnce();
  });

  it("persists the agentOptions label and resolves a requested harness", async () => {
    const startManaged = vi.fn(async () => ({
      childId: "child-3",
      remoteId: "remote-3",
      result: Promise.resolve({ output: [], stopReason: "completed" as const }),
      dispose: async () => undefined,
    }));
    const service = { startManaged } as unknown as AgentPortService;
    const parent = { id: SessionId("parent-1") } as Agent;
    const harnessRuntime = { command: "fake", args: [], env: {}, systemPrompt: "harness" };
    const ompAdapter = { ...adapter, id: "omp" } as ExternalAdapter;
    const provider = new AgentPortProvider(
      service,
      ompAdapter,
      { command: "fake", args: [], env: {} },
      undefined,
      () => harnessRuntime,
    );
    const request = {
      parent,
      prompt: [{ type: "text", text: "work" }],
      cwd: "/tmp",
      signal: new AbortController().signal,
      agentOptions: {
        agentport: { harness: "reviewer", label: "named child" },
      } as ResolvedSubagentStartRequest["agentOptions"],
    } as ResolvedSubagentStartRequest;

    await provider.start(request);
    expect(startManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "named child",
        runtime: expect.objectContaining({ systemPrompt: "harness" }),
      }),
    );

    const empty = new AgentPortProvider(service, ompAdapter, {
      command: "fake",
      args: [],
      env: {},
    });
    await expect(
      empty.start({
        ...request,
        agentOptions: {
          agentport: { label: "  " },
        } as ResolvedSubagentStartRequest["agentOptions"],
      }),
    ).rejects.toThrow("agentport/label-invalid");
  });

  it("trusts a deployment model when no allowlist is configured but rejects a bare caller model", async () => {
    const startManaged = vi.fn(async () => ({
      childId: "child-4",
      remoteId: "remote-4",
      result: Promise.resolve({ output: [], stopReason: "completed" as const }),
      dispose: async () => undefined,
    }));
    const service = { startManaged } as unknown as AgentPortService;
    const parent = { id: SessionId("parent-1") } as Agent;
    const ompAdapter = { ...adapter, id: "omp" } as ExternalAdapter;
    const provider = new AgentPortProvider(service, ompAdapter, {
      command: "fake",
      args: [],
      env: {},
    });
    const request = {
      parent,
      prompt: [{ type: "text", text: "work" }],
      cwd: "/tmp",
      signal: new AbortController().signal,
      agentOptions: {
        agentport: { model: "gpt-6.1-sol" },
      } as ResolvedSubagentStartRequest["agentOptions"],
    } as ResolvedSubagentStartRequest;

    // No allowlist is configured, so deployment models are trusted.
    await provider.start(request);
    expect(startManaged).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: expect.objectContaining({ model: "gpt-6.1-sol" }),
      }),
    );

    // A bare caller-selected model has no deployment validation behind it.
    await expect(
      provider.start({ ...request, agentOptions: { model: "caller-model" } }),
    ).rejects.toThrow(
      'agentport/model-not-allowed: model "caller-model" is not allowed for adapter "omp"',
    );
    expect(startManaged).toHaveBeenCalledOnce();
  });

  it("enforces a configured allowlist on deployment models too", async () => {
    const startManaged = vi.fn(async () => ({
      childId: "child-5",
      remoteId: "remote-5",
      result: Promise.resolve({ output: [], stopReason: "completed" as const }),
      dispose: async () => undefined,
    }));
    const service = { startManaged } as unknown as AgentPortService;
    const parent = { id: SessionId("parent-1") } as Agent;
    const ompAdapter = { ...adapter, id: "omp" } as ExternalAdapter;
    const provider = new AgentPortProvider(
      service,
      ompAdapter,
      { command: "fake", args: [], env: {} },
      ["gpt-6.1-sol"],
    );
    const request = {
      parent,
      prompt: [{ type: "text", text: "work" }],
      cwd: "/tmp",
      signal: new AbortController().signal,
      agentOptions: {
        agentport: { model: "gpt-6.1-sol" },
      } as ResolvedSubagentStartRequest["agentOptions"],
    } as ResolvedSubagentStartRequest;

    await provider.start(request);
    await expect(
      provider.start({
        ...request,
        agentOptions: {
          agentport: { model: "gpt-6-luna" },
        } as ResolvedSubagentStartRequest["agentOptions"],
      }),
    ).rejects.toThrow(
      'agentport/model-not-allowed: model "gpt-6-luna" is not allowed for adapter "omp" (allowed: gpt-6.1-sol)',
    );
    expect(startManaged).toHaveBeenCalledOnce();
  });
});
