import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as zlib from "node:zlib";
import {
  analyzeSessionList,
  analyzeSessionsDir,
  decompressZstdFrames,
  diffTelemetryReports,
  formatTelemetryReport,
  hasCodeFilePath,
  scanZstdFrames,
} from "../lib/telemetry/index.js";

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
        usage: { inputTokens: 12000, outputTokens: 300, cacheReadTokens: 9600, totalTokens: 12300 },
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

test("analyzeSessionList computes KV-cache, tool_search, guards, spill, and verification metrics", () => {
  const report = analyzeSessionList([makeSyntheticSessionEvents()]);

  assert.equal(report.corpus.sessionsAnalyzed, 1);
  assert.equal(report.corpus.rootSessions, 1);
  assert.equal(report.corpus.subagentSessions, 0);
  assert.equal(report.corpus.totalTurns, 3);
  assert.equal(report.corpus.llmRetries, 1);

  assert.equal(report.kvCache.stepsWithUsage, 2);
  assert.equal(report.kvCache.warmStepsWithUsage, 1);
  assert.equal(report.kvCache.warmHitRate, 0.8);
  assert.equal(report.kvCache.overallHitRate, Math.round((9600 / 22000) * 10000) / 10000);

  assert.equal(report.context.microCompactCount, 1);
  assert.equal(report.context.microCompactShadowedTokens, 4200);
  assert.equal(report.context.fullCompactCount, 1);
  assert.equal(report.context.fullCompactShadowedTokens, 18000);
  assert.equal(report.context.spillCount, 1);
  assert.equal(report.context.totalSpilledBytes, 12345);

  assert.equal(report.tools.toolSearch.totalCalls, 2);
  assert.equal(report.tools.toolSearch.hitCalls, 1);
  assert.equal(report.tools.toolSearch.zeroHitCalls, 1);
  assert.equal(report.tools.toolSearch.hitRate, 0.5);
  assert.equal(report.tools.toolSearch.activatedTools.session_recall, 1);

  assert.equal(report.tools.exploration.codeStructureOutline, 1);
  assert.equal(report.tools.exploration.bashExploreCalls, 1);

  assert.equal(report.guards.thrash.total, 1);
  assert.equal(report.guards.thrash.cmdFail, 1);
  assert.equal(report.guards.thrash.escalationHint, 1);
  assert.equal(report.guards.admission.forbidden, 1);
  assert.equal(report.guards.admission.forbiddenByRule["pattern-kill"], 1);
  assert.equal(report.guards.admission.held, 1);
  assert.equal(report.guards.admission.heldByRule["recursive-rm"], 1);
  assert.equal(report.guards.admission.bypassAccepted, 1);
  assert.equal(report.guards.turnGuard.activeWorkNudges, 1);
  assert.equal(report.guards.watchdog.streamStallCancels, 1);

  assert.equal(report.verification.turnsWithCodeEdits, 2);
  assert.equal(report.verification.turnsVerifiedAfterEdit, 1);
  assert.equal(report.verification.turnsEndedUnverified, 1);
  assert.equal(report.verification.unverifiedFinishRate, 0.5);

  assert.equal(report.delegation.spawnCalls, 1);
  assert.equal(report.delegation.byRole.reviewer, 1);

  // Zero-PII check: report JSON must not contain session ids, paths, or prompt contents.
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes("sess-1"));
  assert.ok(!serialized.includes("/tmp/demo"));
  assert.ok(!serialized.includes("src/app.ts"));
});

test("multi-frame zstd scanner/decoder handles concatenated frames and torn trailing bytes", (t) => {
  const compress = zlib.zstdCompressSync;
  if (typeof compress !== "function") {
    t.skip("Node runtime lacks zlib.zstdCompressSync");
    return;
  }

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
  assert.equal(scan.frames.length, 2);
  assert.equal(scan.tornStart, frame1.length + frame2.length);

  const decoded = decompressZstdFrames(combined);
  const lines = decoded.trim().split("\n");
  assert.equal(lines.length, 6);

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
    assert.equal(report.corpus.filesDiscovered, 2);
    assert.equal(report.corpus.sessionsAnalyzed, 2);

    const deltas = diffTelemetryReports(report, report);
    assert.ok(deltas.length >= 6);
    assert.ok(deltas.every((d) => d.delta === 0 || d.delta === null));

    const formatted = formatTelemetryReport(report, report);
    assert.ok(formatted.includes("# Kagari Harness Telemetry Report"));
    assert.ok(formatted.includes("## 5. Baseline Diff"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hasCodeFilePath distinguishes source code from prose/config docs", () => {
  assert.equal(hasCodeFilePath(["packages/kagari/src/index.ts"]), true);
  assert.equal(hasCodeFilePath(["scripts/deploy.py"]), true);
  assert.equal(hasCodeFilePath(["README.md", "docs/notes.txt"]), false);
});
