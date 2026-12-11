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

  it("emits partial stream_event deltas without duplicating final assistant text or thinking", () => {
    const live = { session: { remoteId: "claude-stream-1", cwd: "/tmp" } };
    const feed = (msg: object) => mapClaudeMessage(msg as SDKMessage, live);

    expect(
      feed({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
    ).toEqual([]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "plan " },
        },
      }),
    ).toEqual([{ kind: "thinking_delta", text: "plan " }]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "step" },
        },
      }),
    ).toEqual([{ kind: "thinking_delta", text: "step" }]);
    // Per-block assistant message for thinking must not duplicate streamed thinking.
    expect(
      feed({
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "plan step" }] },
      }),
    ).toEqual([]);

    // Nested subagent stream_event must be ignored.
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: "sub-tool-1",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "nested subagent text" },
        },
      }),
    ).toEqual([]);

    // Top-level text deltas stream live, then assistant message suppresses duplicate text
    // while still emitting tool_use.
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "hello " },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "hello " }]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "world" },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "world" }]);
    expect(
      feed({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "hello world" },
            { type: "tool_use", id: "tu-2", name: "Read", input: { path: "a.ts" } },
          ],
        },
      }),
    ).toEqual([{ kind: "tool_start", id: "tu-2", name: "Read", input: { path: "a.ts" } }]);

    // After tool_result, a non-streamed assistant fallback message still emits its text.
    expect(
      feed({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu-2", content: "file", is_error: false }],
        },
      }),
    ).toEqual([{ kind: "tool_end", id: "tu-2", output: "file", isError: false }]);
    expect(
      feed({
        type: "assistant",
        message: { content: [{ type: "text", text: "done" }] },
      }),
    ).toEqual([{ kind: "text_delta", text: "done" }]);
  });

  it("preserves parent streaming state across interleaved subagent frames, multi-block messages, and unstreamed error text", () => {
    const live = { session: { remoteId: "claude-stream-2", cwd: "/tmp" } };
    const feed = (msg: object) => mapClaudeMessage(msg as SDKMessage, live);

    // 1. Interleaved nested subagent assistant/user frames must NOT wipe top-level streaming state.
    expect(
      feed({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
    ).toEqual([]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "parent " },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "parent " }]);
    expect(
      feed({
        type: "assistant",
        parent_tool_use_id: "sub-call-1",
        message: {
          content: [{ type: "tool_use", id: "sub-tu-1", name: "Bash", input: { command: "pwd" } }],
        },
      }),
    ).toEqual([{ kind: "tool_start", id: "sub-tu-1", name: "Bash", input: { command: "pwd" } }]);
    expect(
      feed({
        type: "user",
        parent_tool_use_id: "sub-call-1",
        message: {
          content: [{ type: "tool_result", tool_use_id: "sub-tu-1", content: "/tmp" }],
        },
      }),
    ).toEqual([{ kind: "tool_end", id: "sub-tu-1", output: "/tmp", isError: false }]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "reply" },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "reply" }]);
    expect(
      feed({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "parent reply" }] },
      }),
    ).toEqual([]);

    // 2. Multi-block [text_1, tool_use, text_2, empty_text]: streamed blocks deduplicate,
    // empty blocks are skipped, and unstreamed text is still emitted.
    expect(
      feed({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
    ).toEqual([]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "first part" },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "first part" }]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_stop", index: 0 },
      }),
    ).toEqual([]);
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "text_delta", text: "second part" },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "second part" }]);
    expect(
      feed({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          content: [
            { type: "text", text: "first part" },
            { type: "tool_use", id: "tu-multi", name: "Read", input: { path: "x" } },
            { type: "text", text: "second part" },
            { type: "text", text: "" },
            { type: "text", text: "unstreamed addendum" },
          ],
        },
      }),
    ).toEqual([
      { kind: "tool_start", id: "tu-multi", name: "Read", input: { path: "x" } },
      { kind: "text_delta", text: "unstreamed addendum" },
    ]);

    // 3. Unstreamed synthetic error assistant message after an incomplete partial delta
    // must NOT be silently dropped.
    expect(
      feed({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "partial before failure" },
        },
      }),
    ).toEqual([{ kind: "text_delta", text: "partial before failure" }]);
    expect(
      feed({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "API Error: overloaded" }] },
      }),
    ).toEqual([{ kind: "text_delta", text: "API Error: overloaded" }]);
  });
});
