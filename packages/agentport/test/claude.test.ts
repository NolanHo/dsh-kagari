import { describe, expect, it } from "vitest";
import { mapClaudeMessage } from "../src/adapters/claude.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

describe("Claude adapter message mapping", () => {
  it("streams text, thinking, tool lifecycle, usage, and structured errors", () => {
    const live = { session: { remoteId: "temp-1", cwd: "/tmp" } };

    expect(
      mapClaudeMessage(
        { type: "system", subtype: "init", session_id: "claude-real-1" } as unknown as SDKMessage,
        live,
      ),
    ).toEqual([]);
    expect(live.session.remoteId).toBe("claude-real-1");

    expect(
      mapClaudeMessage(
        {
          type: "assistant",
          message: {
            content: [
              { type: "thinking", thinking: "plan step" },
              { type: "text", text: "running tool" },
              { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
            ],
          },
        } as unknown as SDKMessage,
        live,
      ),
    ).toEqual([
      { kind: "thinking_delta", text: "plan step" },
      { kind: "text_delta", text: "running tool" },
      { kind: "tool_start", id: "tu-1", name: "Bash", input: { command: "ls" } },
    ]);

    expect(
      mapClaudeMessage(
        {
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false }],
          },
        } as unknown as SDKMessage,
        live,
      ),
    ).toEqual([{ kind: "tool_end", id: "tu-1", output: "ok", isError: false }]);

    expect(
      mapClaudeMessage(
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["rate limit exceeded"],
          usage: { input_tokens: 100, output_tokens: 20 },
        } as unknown as SDKMessage,
        live,
      ),
    ).toEqual([
      {
        kind: "usage",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      {
        kind: "turn_end",
        stopReason: "error",
        error: { message: "rate limit exceeded" },
      },
    ]);
  });
});
