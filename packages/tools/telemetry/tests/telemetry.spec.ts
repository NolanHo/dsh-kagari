import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  analyzeSessionList,
  analyzeSessionsDir,
  decompressZstdFrames,
  diffTelemetryReports,
  formatTelemetryReport,
  hasCodeFilePath,
  runTelemetryCli,
  scanZstdFrames,
} from "../src/index.ts";

function makeSyntheticSessionEvents() {
  return [
    { type: "session", version: 4, id: "sess-1", createdAt: 1000, cwd: "/tmp/demo" },
    { type: "turn/start", data: { turn: 1 } },
    { type: "step/start", data: { turn: 1, step: 1 } },
    {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 10000, outputTokens: 500, cacheReadTokens: 0, totalTokens: 10500 },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c1", name: "tool_search", arguments: { query: "recall" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c1",
          isError: false,
          content: [
            {
              type: "text",
              text: "Activated tools (available next step): session_recall\n\nDeferred tool groups:\n- recall [active]",
            },
          ],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c2", name: "tool_search", arguments: { query: "nonexistent-tool" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c2",
          isError: false,
          content: [{ type: "text", text: "Available deferred tool groups:\n- pty [deferred]" }],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c3", name: "code_structure", arguments: { action: "outline", path: "src" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c3",
          isError: false,
          content: [{ type: "text", text: "Repo map: src (4 files)" }],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c4", name: "bash", arguments: { command: "rg TODO src/" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c4",
          isError: false,
          content: [
            {
              type: "text",
              text: "preview...\n\n(Omitted 12345 bytes. Full formatted result stored at: /tmp/spill.txt. Use read.)",
            },
          ],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c5", name: "bash", arguments: { command: "pkill node" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c5",
          isError: true,
          content: [
            {
              type: "text",
              text: 'KAGARI_FORBIDDEN: matched rule "pattern-kill": use pgrep',
            },
          ],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c6", name: "bash", arguments: { command: "rm -rf build" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c6",
          isError: false,
          content: [
            {
              type: "text",
              text: '[job j1 is held by kagari admission — not executed]\n- matched rule: recursive-rm ("rm -rf build")',
            },
          ],
        },
      },
    },
    {
      type: "tool/call",
      data: {
        callId: "c7",
        name: "job_bypass",
        arguments: { job_id: "j1", reason: "Clean stale dist directory before rebuilding." },
      },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c7",
          isError: false,
          content: [{ type: "text", text: "job j1 released: Clean stale dist directory" }],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c8", name: "edit", arguments: { path: "src/app.ts" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c8",
          isError: false,
          content: [{ type: "text", text: "edited src/app.ts" }],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c9", name: "bash", arguments: { command: "pnpm test" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c9",
          isError: false,
          content: [{ type: "text", text: "all tests passed" }],
        },
      },
    },
    {
      type: "tool/call",
      data: { callId: "c10", name: "subagent", arguments: { role: "reviewer", prompt: "review" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c10",
          isError: false,
          content: [{ type: "text", text: "spawned" }],
        },
      },
    },
    {
      type: "user/message",
      data: {
        source: { kind: "plugin", name: "kagari-thrash-guard" },
        content: [
          {
            type: "text",
            text: '[thrash-guard] `pnpm test` failed 4 times in a row. Consider calling subagent({ role: "consult" }).',
          },
        ],
      },
    },
    {
      type: "user/message",
      data: {
        source: { kind: "plugin", name: "plugin:kagari-turn-guard" },
        content: [
          { type: "text", text: "kagari turn guard: 1 direct subagent(s) are still running." },
        ],
      },
    },
    { type: "compaction/prune", data: { shadowedTokenCount: 4200 } },
    { type: "compaction/summary", data: { shadowedTokenCount: 18000 } },
    { type: "llm/retry", data: { retry: 1 } },
    { type: "plugin:kagari/turn-watchdog", data: { action: "cancel-requested" } },
    { type: "step/start", data: { turn: 1, step: 2 } },
    {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 2,
        usage: { inputTokens: 2400, outputTokens: 300, cacheReadTokens: 9600, totalTokens: 12300 },
      },
    },
    { type: "turn/end", data: { turn: 1, reason: "completed" } },
    // Turn 2: edits code and finishes WITHOUT verification
    { type: "turn/start", data: { turn: 2 } },
    {
      type: "tool/call",
      data: { callId: "c11", name: "edit", arguments: { path: "src/helper.ts" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c11",
          isError: false,
          content: [{ type: "text", text: "edited src/helper.ts" }],
        },
      },
    },
    { type: "turn/end", data: { turn: 2, reason: "completed" } },
    // Turn 3: edits markdown only (not a code file) -> should NOT count as unverified code edit
    { type: "turn/start", data: { turn: 3 } },
    {
      type: "tool/call",
      data: { callId: "c12", name: "edit", arguments: { path: "README.md" } },
    },
    {
      type: "tool/result",
      data: {
        message: {
          toolCallId: "c12",
          isError: false,
          content: [{ type: "text", text: "edited README.md" }],
        },
      },
    },
    { type: "turn/end", data: { turn: 3, reason: "completed" } },
  ];
}

describe("dsh-kagari-telemetry", () => {
  it("analyzeSessionList computes KV-cache, tool_search, guards, spill, and verification metrics", () => {
    const report = analyzeSessionList([makeSyntheticSessionEvents()]);

    expect(report.corpus.sessionsAnalyzed).toBe(1);
    expect(report.corpus.rootSessions).toBe(1);
    expect(report.corpus.subagentSessions).toBe(0);
    expect(report.corpus.totalTurns).toBe(3);
    expect(report.corpus.llmRetries).toBe(1);

    expect(report.kvCache.stepsWithUsage).toBe(2);
    expect(report.kvCache.warmStepsWithUsage).toBe(1);
    expect(report.kvCache.warmHitRate).toBe(0.8);
    expect(report.kvCache.overallHitRate).toBe(Math.round((9600 / 22000) * 10000) / 10000);

    expect(report.context.microCompactCount).toBe(1);
    expect(report.context.microCompactShadowedTokens).toBe(4200);
    expect(report.context.fullCompactCount).toBe(1);
    expect(report.context.fullCompactShadowedTokens).toBe(18000);
    expect(report.context.spillCount).toBe(1);
    expect(report.context.totalSpilledBytes).toBe(12345);

    expect(report.tools.toolSearch.totalCalls).toBe(2);
    expect(report.tools.toolSearch.hitCalls).toBe(1);
    expect(report.tools.toolSearch.zeroHitCalls).toBe(1);
    expect(report.tools.toolSearch.hitRate).toBe(0.5);
    expect(report.tools.toolSearch.activatedTools.session_recall).toBe(1);

    expect(report.tools.exploration.codeStructureOutline).toBe(1);
    expect(report.tools.exploration.bashExploreCalls).toBe(1);

    expect(report.guards.thrash.total).toBe(1);
    expect(report.guards.thrash.cmdFail).toBe(1);
    expect(report.guards.thrash.escalationHint).toBe(1);
    expect(report.guards.admission.forbidden).toBe(1);
    expect(report.guards.admission.forbiddenByRule["pattern-kill"]).toBe(1);
    expect(report.guards.admission.held).toBe(1);
    expect(report.guards.admission.heldByRule["recursive-rm"]).toBe(1);
    expect(report.guards.admission.bypassAccepted).toBe(1);
    expect(report.guards.turnGuard.activeWorkNudges).toBe(1);
    expect(report.guards.watchdog.streamStallCancels).toBe(1);

    expect(report.verification.turnsWithCodeEdits).toBe(2);
    expect(report.verification.turnsVerifiedAfterEdit).toBe(1);
    expect(report.verification.turnsEndedUnverified).toBe(1);
    expect(report.verification.unverifiedFinishRate).toBe(0.5);

    expect(report.delegation.spawnCalls).toBe(1);
    expect(report.delegation.byRole.reviewer).toBe(1);

    // Zero-PII check: report JSON must not contain session ids, paths, or prompt contents.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("sess-1");
    expect(serialized).not.toContain("/tmp/demo");
    expect(serialized).not.toContain("src/app.ts");
  });

  const nativeZstdCompress = (zlib as { readonly zstdCompressSync?: (buf: Buffer) => Buffer })
    .zstdCompressSync;

  it.skipIf(typeof nativeZstdCompress !== "function")(
    "multi-frame zstd scanner/decoder handles concatenated frames and torn trailing bytes",
    () => {
      const compress = nativeZstdCompress!;
      const events = makeSyntheticSessionEvents();
      const frame1 = compress(Buffer.from(`${JSON.stringify(events[0])}\n`, "utf8"));
      const frame2 = compress(
        Buffer.from(
          `${events
            .slice(1, 6)
            .map((e) => JSON.stringify(e))
            .join("\n")}\n`,
          "utf8",
        ),
      );
      const tornTail = frame2.subarray(0, 6);
      const combined = Buffer.concat([frame1, frame2, tornTail]);

      const scan = scanZstdFrames(combined);
      expect(scan.frames.length).toBe(2);
      expect(scan.tornStart).toBe(frame1.length + frame2.length);

      const decoded = decompressZstdFrames(combined);
      const lines = decoded.trim().split("\n");
      expect(lines.length).toBe(6);

      // End-to-end directory scan over both .jsonl and .jsonl.zstd files
      const root = mkdtempSync(join(tmpdir(), "kagari-telemetry-test-"));
      try {
        const dirA = join(root, "--demo--", "sess-a");
        const dirB = join(root, "--demo--", "sess-b");
        mkdirSync(dirA, { recursive: true });
        mkdirSync(dirB, { recursive: true });
        writeFileSync(join(dirA, "session.v4.jsonl.zstd"), Buffer.concat([frame1, frame2]));
        writeFileSync(
          join(dirB, "session.v4.jsonl"),
          `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
        );

        const report = analyzeSessionsDir(root, { days: 0 });
        expect(report.corpus.filesDiscovered).toBe(2);
        expect(report.corpus.sessionsAnalyzed).toBe(2);

        const deltas = diffTelemetryReports(report, report);
        expect(deltas.length).toBeGreaterThanOrEqual(6);
        expect(deltas.every((d) => d.delta === 0 || d.delta === null)).toBe(true);

        const formatted = formatTelemetryReport(report, report);
        expect(formatted).toContain("# Kagari Harness Telemetry Report");
        expect(formatted).toContain("## 5. Baseline Diff");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("hasCodeFilePath distinguishes source code from prose/config docs", () => {
    expect(hasCodeFilePath(["packages/kagari/src/index.ts"])).toBe(true);
    expect(hasCodeFilePath(["scripts/deploy.py"])).toBe(true);
    expect(hasCodeFilePath(["README.md", "docs/notes.txt"])).toBe(false);
  });

  it("runTelemetryCli returns exit code 1 when a flag value is missing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const flag of ["--dir", "--days", "--limit", "--save", "--compare"]) {
        errorSpy.mockClear();
        expect(runTelemetryCli([flag])).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(`Missing required value for ${flag}`);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("caps KV-Cache hit rate in [0, 1] under uncached-input token accounting and ignores KAGARI_FORBIDDEN in non-error bash stdout", () => {
    const events = [
      { type: "session", version: 4, id: "sess-uncached", createdAt: 1000, cwd: "/tmp/demo" },
      { type: "turn/start", data: { turn: 1 } },
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          // Uncached-input convention (DSH/Anthropic): cacheReadTokens >> inputTokens
          usage: { inputTokens: 100, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 900 },
        },
      },
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 2,
          usage: {
            inputTokens: 100,
            outputTokens: 200,
            cacheReadTokens: 8_200,
            cacheWriteTokens: 100,
          },
        },
      },
      // Reading admission/index.ts via bash (isError: false) prints template literal KAGARI_FORBIDDEN
      {
        type: "tool/call",
        data: {
          callId: "c-read-admission",
          name: "bash",
          arguments: { command: "cat packages/kagari/src/plugins/admission/index.ts" },
        },
      },
      {
        type: "tool/result",
        data: {
          message: {
            toolCallId: "c-read-admission",
            isError: false,
            content: [
              {
                type: "text",
                text: 'reason: `KAGARI_FORBIDDEN: matched rule "${rule.id}": ${rule.reason}`',
              },
            ],
          },
        },
      },
      {
        type: "tool/call",
        data: { callId: "c-ts", name: "tool_search", arguments: { query: "*" } },
      },
      {
        type: "tool/result",
        data: {
          message: {
            toolCallId: "c-ts",
            isError: false,
            content: [{ type: "text", text: "Available deferred tool groups:" }],
          },
        },
      },
      { type: "turn/end", data: { turn: 1, reason: "completed" } },
    ];

    const report = analyzeSessionList([events]);
    // Step 1 prompt = 100 + 0 + 900 = 1000; Step 2 prompt = 100 + 8200 + 100 = 8400
    expect(report.kvCache.warmHitRate).toBe(Math.round((8200 / 8400) * 10000) / 10000);
    expect(report.kvCache.overallHitRate).toBe(Math.round((8200 / 9400) * 10000) / 10000);
    expect(report.kvCache.warmHitRate).toBeLessThanOrEqual(1);
    expect(report.kvCache.overallHitRate).toBeLessThanOrEqual(1);
    // Non-error stdout containing KAGARI_FORBIDDEN template literal must NOT count as admission forbidden.
    expect(report.guards.admission.forbidden).toBe(0);
    expect(report.guards.admission.forbiddenByRule).toEqual({});

    // Sub-50% cache hit rate (`cacheRead < input`, `cacheWrite === 0`) still uses disjoint
    // `input + cacheRead + cacheWrite` denominator with no 50% cliff.
    const subHalfEvents = [
      { type: "session", version: 4, id: "sess-sub50", createdAt: 1000, cwd: "/tmp/demo" },
      { type: "turn/start", data: { turn: 1 } },
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 7000, outputTokens: 100, cacheReadTokens: 3000 },
        },
      },
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 2,
          usage: { inputTokens: 7000, outputTokens: 100, cacheReadTokens: 3000 },
        },
      },
      {
        type: "tool/call",
        data: { callId: "c-ts-2", name: "tool_search", arguments: { query: "*" } },
      },
      { type: "turn/end", data: { turn: 1, reason: "completed" } },
    ];
    const subHalf = analyzeSessionList([subHalfEvents]);
    expect(subHalf.kvCache.warmHitRate).toBe(0.3);
    expect(subHalf.kvCache.overallHitRate).toBe(0.3);
  });
});
