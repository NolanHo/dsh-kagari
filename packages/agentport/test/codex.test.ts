import { describe, expect, it } from "vitest";
import { codexToolEnd, codexToolStart, commandLabel } from "../src/adapters/codex.ts";

describe("Codex item projection", () => {
  it("announces a command execution as the host bash Tool with its command and workdir", () => {
    const event = codexToolStart({
      id: "exec-1",
      type: "commandExecution",
      command: "/usr/bin/zsh -lc 'rg -n bootstrap'",
      cwd: "/repo",
    });
    expect(event).toEqual({
      kind: "tool_start",
      id: "exec-1",
      name: "bash",
      // The host renders a shell card only for a call that carries a
      // description; a bare `bash` call is read as a persistent shell.
      input: {
        command: "/usr/bin/zsh -lc 'rg -n bootstrap'",
        description: "rg -n bootstrap",
        workdir: "/repo",
      },
    });
  });

  it("keeps the bash Tool name when the product omits the command", () => {
    const event = codexToolStart({ id: "exec-2", type: "commandExecution" });
    expect(event).toMatchObject({
      name: "bash",
      input: { command: undefined, description: undefined, workdir: undefined },
    });
  });

  it("labels a command without its shell wrapper, quotes, extra lines, or unbounded length", () => {
    expect(commandLabel("/usr/bin/zsh -lc 'cat AGENTS.md'")).toBe("cat AGENTS.md");
    expect(commandLabel('/bin/bash -c "git status --short"')).toBe("git status --short");
    expect(commandLabel("python3 -m pytest -q")).toBe("python3 -m pytest -q");
    expect(commandLabel("/usr/bin/zsh -lc 'df -h /tmp\ndu -sh /repo'")).toBe("df -h /tmp");
    const long = commandLabel(`/usr/bin/zsh -lc '${"x".repeat(120)}'`);
    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
    expect(commandLabel("   ")).toBe("");
  });

  it("projects file changes, MCP calls, and dynamic calls under their own names", () => {
    expect(codexToolStart({ id: "f-1", type: "fileChange", changes: [{ path: "a.ts" }] })).toEqual({
      kind: "tool_start",
      id: "f-1",
      name: "fileChange",
      input: [{ path: "a.ts" }],
    });
    expect(
      codexToolStart({
        id: "m-1",
        type: "mcpToolCall",
        server: "fs",
        tool: "read",
        arguments: { path: "a" },
      }),
    ).toEqual({ kind: "tool_start", id: "m-1", name: "fs.read", input: { path: "a" } });
    expect(codexToolStart({ id: "m-2", type: "mcpToolCall" })).toMatchObject({ name: "mcp.tool" });
    expect(
      codexToolStart({ id: "d-1", type: "dynamicToolCall", tool: "lookup", arguments: { q: "x" } }),
    ).toEqual({ kind: "tool_start", id: "d-1", name: "lookup", input: { q: "x" } });
  });

  it("ignores items without an id or without a tool projection", () => {
    expect(codexToolStart({ type: "commandExecution", command: "ls" })).toBeUndefined();
    expect(codexToolStart({ id: "x", type: "agentMessage", text: "hi" })).toBeUndefined();
  });

  it("reports a finished command's aggregated output and failure status", () => {
    expect(
      codexToolEnd({ id: "exec-1", type: "commandExecution", aggregatedOutput: "ok", exitCode: 0 }),
    ).toEqual({ kind: "tool_end", id: "exec-1", output: "ok", isError: false });
    expect(
      codexToolEnd({ id: "exec-2", type: "commandExecution", status: "failed" }),
    ).toMatchObject({ kind: "tool_end", isError: true });
    expect(
      codexToolEnd({ id: "exec-3", type: "commandExecution", status: "declined" }),
    ).toMatchObject({ isError: true });
  });

  it("reports file change, MCP, and unknown completion without inventing a result", () => {
    expect(codexToolEnd({ id: "f-1", type: "fileChange", changes: [{ path: "a.ts" }] })).toEqual({
      kind: "tool_end",
      id: "f-1",
      output: JSON.stringify([{ path: "a.ts" }]),
      isError: false,
    });
    expect(codexToolEnd({ id: "m-1", type: "mcpToolCall", result: { ok: true } })).toEqual({
      kind: "tool_end",
      id: "m-1",
      output: JSON.stringify({ ok: true }),
      isError: false,
    });
    expect(
      codexToolEnd({ id: "m-2", type: "mcpToolCall", status: "failed", error: { code: "boom" } }),
    ).toMatchObject({ isError: true });
    // A dynamic tool call starts like any other; without an end it would be
    // closed as a synthetic error at turn end, reporting success as failure.
    expect(
      codexToolEnd({ id: "d-1", type: "dynamicToolCall", output: "done", success: true }),
    ).toEqual({ kind: "tool_end", id: "d-1", output: "done", isError: false });
    expect(
      codexToolEnd({
        id: "d-1b",
        type: "dynamicToolCall",
        contentItems: [{ type: "inputText", text: "delivered to parent" }],
        success: true,
      }),
    ).toEqual({ kind: "tool_end", id: "d-1b", output: "delivered to parent", isError: false });
    expect(
      codexToolEnd({ id: "d-2", type: "dynamicToolCall", status: "failed", error: { code: "no" } }),
    ).toMatchObject({ isError: true });
    expect(codexToolEnd({ id: "x", type: "agentMessage", text: "hi" })).toBeUndefined();
    expect(codexToolEnd({ type: "commandExecution", aggregatedOutput: "no id" })).toBeUndefined();
  });
});
