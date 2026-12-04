import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { ResolvedSubagentStartRequest } from "@deepseek-ai/dsh-subagent";
import { describe, expect, it, vi } from "vitest";
import { ompHarnessArgs } from "../src/adapters/omp.ts";
import { AgentPortProvider } from "../src/provider.ts";
import type { AgentPortService } from "../src/service.ts";
import type { ExternalAdapter } from "../src/types.ts";

type StartManagedInput = Parameters<AgentPortService["startManaged"]>[0];

function fakeAdapter(id: string, label: string): ExternalAdapter {
  return {
    id,
    label,
    async available() {
      return true;
    },
    async start() {
      return { remoteId: `${id}-remote`, cwd: "/tmp" };
    },
    async *prompt() {},
    async cancel() {},
    async dispose() {},
  };
}

describe("AgentPort prompt injection protocol", () => {
  it("forwards multi-line L2 philosophy + role persona via appendSystemPrompt for codex and omp", async () => {
    const injected = [
      "You are running as an L2 (Leaf Worker) teammate.",
      "",
      "Role persona: implementer — keep scope strict and cite real test output.",
    ].join("\n");

    for (const [id, label] of [
      ["codex", "Codex"],
      ["omp", "OMP"],
    ] as const) {
      let captured: StartManagedInput | undefined;
      const startManaged = vi.fn(async (input: StartManagedInput) => {
        captured = input;
        return {
          childId: `${id}-child`,
          remoteId: `${id}-remote`,
          result: Promise.resolve({ output: [], stopReason: "completed" as const }),
          dispose: async () => undefined,
        };
      });
      const service = { startManaged } as unknown as AgentPortService;
      const provider = new AgentPortProvider(
        service,
        fakeAdapter(id, label),
        { command: id, args: [], env: {} },
        ["gpt-6.1-sol"],
      );
      const parent = { id: SessionId("root-1") } as Agent;
      const request = {
        parent,
        prompt: [{ type: "text", text: "Fix kernel stride bug" }],
        cwd: "/repo",
        signal: new AbortController().signal,
        agentOptions: {
          agentport: {
            model: "gpt-6.1-sol",
            reasoningEffort: "high",
            appendSystemPrompt: injected,
          },
        },
      } as ResolvedSubagentStartRequest;

      await provider.start(request);

      expect(startManaged).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: expect.objectContaining({
            model: "gpt-6.1-sol",
            reasoningEffort: "high",
            appendSystemPrompt: injected,
          }),
          prompt: expect.objectContaining({
            appendSystem: injected,
            user: request.prompt,
          }),
        }),
      );

      if (id === "omp") {
        expect(captured).toBeDefined();
        expect(ompHarnessArgs(captured!.runtime)).toContain(`--append-system-prompt=${injected}`);
      }
    }
  });

  it("throws harness-unsupported on an unknown adapter so callers can fall back to user prompt", async () => {
    const startManaged = vi.fn();
    const service = { startManaged } as unknown as AgentPortService;
    const provider = new AgentPortProvider(service, fakeAdapter("custom-cli", "Custom"), {
      command: "custom-cli",
      args: [],
      env: {},
    });
    const parent = { id: SessionId("root-1") } as Agent;
    await expect(
      provider.start({
        parent,
        prompt: [{ type: "text", text: "task" }],
        cwd: "/repo",
        signal: new AbortController().signal,
        agentOptions: {
          agentport: {
            model: "custom-1",
            appendSystemPrompt: "persona text",
          },
        },
      } as ResolvedSubagentStartRequest),
    ).rejects.toThrow("agentport/harness-unsupported");
    expect(startManaged).not.toHaveBeenCalled();
  });

  it("delivers user-fallback prompts cleanly when appendSystemPrompt is omitted", async () => {
    let captured: StartManagedInput | undefined;
    const startManaged = vi.fn(async (input: StartManagedInput) => {
      captured = input;
      return {
        childId: "codex-fallback",
        remoteId: "remote-fallback",
        result: Promise.resolve({ output: [], stopReason: "completed" as const }),
        dispose: async () => undefined,
      };
    });
    const service = { startManaged } as unknown as AgentPortService;
    const provider = new AgentPortProvider(
      service,
      fakeAdapter("codex", "Codex"),
      { command: "codex", args: [], env: {} },
      ["gpt-6.1-sol"],
    );
    const parent = { id: SessionId("root-1") } as Agent;
    const combinedUserPrompt = [
      { type: "text" as const, text: "L2 Persona\n\nFix kernel stride bug" },
    ];
    await provider.start({
      parent,
      prompt: combinedUserPrompt,
      cwd: "/repo",
      signal: new AbortController().signal,
      agentOptions: { agentport: { model: "gpt-6.1-sol" } },
    } as ResolvedSubagentStartRequest);

    expect(captured?.prompt).toEqual({ user: combinedUserPrompt });
    expect(captured?.runtime.appendSystemPrompt).toBeUndefined();
  });
});
