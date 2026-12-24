import { describe, expect, it } from "vitest";
import {
  apply,
  inject,
  name,
  pruneContentByTool,
  type MicroCompactConfig,
  type MicroCompactSessionLike,
  type PruneSessionResult,
} from "../src/index.ts";

interface SyntheticEvent {
  seq?: number;
  type: string;
  time?: number;
  data: Record<string, unknown>;
  opts?: Record<string, unknown>;
}

interface SyntheticSession extends MicroCompactSessionLike {
  readonly appended: SyntheticEvent[];
}

function makeSession(events: SyntheticEvent[]): SyntheticSession {
  const log: SyntheticEvent[] = [...events];
  const nodes = log.map((_, idx) => idx);
  const appended: SyntheticEvent[] = [];
  return {
    surface: { nodes },
    eventAt: (seq) => log[seq] as ReturnType<MicroCompactSessionLike["eventAt"]>,
    deriveEventMessage: (ev) =>
      (ev.data as { message: unknown }).message as ReturnType<
        NonNullable<MicroCompactSessionLike["deriveEventMessage"]>
      >,
    append(type, data, opts) {
      const seq = log.length;
      const entry: SyntheticEvent = { seq, type, data, opts };
      log.push(entry);
      appended.push(entry);
      const surfaceOp = opts?.surfaceOp as { op?: string; startSeq?: number } | undefined;
      if (surfaceOp?.op === "replace" && typeof surfaceOp.startSeq === "number") {
        const pos = nodes.indexOf(surfaceOp.startSeq);
        if (pos !== -1) nodes[pos] = seq;
      }
      return { seq };
    },
    appended,
  };
}

interface MountedPruner {
  readonly pruner: {
    pruneSession(session: MicroCompactSessionLike): PruneSessionResult;
  };
  readonly listeners: Map<
    string,
    (
      event: { agent?: { session?: MicroCompactSessionLike } },
      next: () => Promise<{ kind: string; messages?: unknown[]; startsRequestSeries?: boolean }>,
    ) => Promise<{ kind: string; messages?: unknown[]; startsRequestSeries?: boolean }>
  >;
}

function mount(config: MicroCompactConfig = {}): MountedPruner {
  const provided = new Map<string, unknown>();
  const listeners: MountedPruner["listeners"] = new Map();
  apply(
    {
      provide: (serviceName, value) => {
        provided.set(serviceName, value);
      },
      effect: (run) => {
        const d = run();
        return typeof d === "function" ? d : () => {};
      },
      on: (ev, fn) => {
        listeners.set(
          ev,
          fn as MountedPruner["listeners"] extends Map<string, infer V> ? V : never,
        );
        return () => {
          listeners.delete(ev);
        };
      },
      tokenMeter: {
        estimateMessage(msg) {
          const text = (msg?.content ?? []).map((b) => b.text ?? "").join("");
          return Math.ceil(text.length / 4);
        },
      },
    },
    config,
  );
  return {
    pruner: provided.get("toolResultPruner") as MountedPruner["pruner"],
    listeners,
  };
}

describe("dsh-session-micro-compact", () => {
  it("exports Cordis plugin metadata", () => {
    expect(name).toBe("kagari-micro-compact");
    expect(inject).toEqual(["tokenMeter"]);
  });

  it("semantic-prune collapses read/code_structure to 1-line locator and preserves spill paths", () => {
    const big = "x".repeat(4000);
    const spillLine =
      "(Omitted 50000 bytes. Full formatted result stored at: /tmp/s/001-bash.txt. Use read with offset/limit, or grep this path to search within it.)";

    const readPruned = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "read",
      args: { path: "src/app.ts", offset: 1, limit: 200 },
    });
    expect(readPruned).not.toBeNull();
    expect(readPruned![0]?.text).toMatch(/\[pruned read: src\/app\.ts L1-201 \(4000 chars\)/);

    const bashPruned = pruneContentByTool(
      [{ type: "text", text: `HEAD\n${big}\n${spillLine}\n${big}\nTAIL_ERROR` }],
      { toolName: "bash", args: { command: "pnpm test" } },
    );
    expect(bashPruned).not.toBeNull();
    expect(bashPruned![0]?.text).toMatch(/HEAD/);
    expect(bashPruned![0]?.text).toMatch(/TAIL_ERROR/);
    expect(bashPruned![0]?.text).toContain(spillLine);

    // Under threshold returns null (untouched).
    expect(pruneContentByTool([{ type: "text", text: "short" }], { toolName: "read" })).toBeNull();
  });

  it("reads tool-call blocks from DSH assistant/message surface nodes and protects recent turns/errors", () => {
    const big = "a".repeat(3000);
    const session = makeSession([
      // Turn 1: old read (should collapse to 1-line semantic locator using assistant tool-call args)
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            source: { kind: "model", provider: "ds", model: "ds" },
            content: [
              {
                type: "tool-call",
                id: "c1",
                name: "read",
                arguments: JSON.stringify({ path: "src/old.ts", offset: 10, limit: 80 }),
              },
            ],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "c1",
            source: { kind: "tool", callId: "c1" },
            isError: false,
            content: [{ type: "text", text: big }],
          },
        },
      },
      // Turn 3: recent error (age = 5 - 3 = 2 < 5, isError lives on message.isError -> must keep!)
      {
        type: "assistant/message",
        data: {
          turn: 3,
          step: 1,
          message: {
            role: "assistant",
            source: { kind: "model", provider: "ds", model: "ds" },
            content: [
              {
                type: "tool-call",
                id: "c2",
                name: "bash",
                arguments: JSON.stringify({ command: "pnpm test" }),
              },
            ],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 3,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "c2",
            source: { kind: "tool", callId: "c2" },
            isError: true,
            content: [{ type: "text", text: big }],
          },
        },
      },
      // Turn 5: latest turn (age = 0 < 3, should keep!)
      {
        type: "assistant/message",
        data: {
          turn: 5,
          step: 1,
          message: {
            role: "assistant",
            source: { kind: "model", provider: "ds", model: "ds" },
            content: [
              {
                type: "tool-call",
                id: "c3",
                name: "read",
                arguments: JSON.stringify({ path: "src/new.ts" }),
              },
            ],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 5,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "c3",
            source: { kind: "tool", callId: "c3" },
            isError: false,
            content: [{ type: "text", text: big }],
          },
        },
      },
    ]);

    const { pruner, listeners } = mount({ keepRecentTurns: 3, keepRecentErrorTurns: 5 });
    // Default idleMicroCompactMs = 0 registers NO pre-step hook (protects DeepSeek KV-Cache).
    expect(listeners.has("agent/pre-step")).toBe(false);

    const res = pruner.pruneSession(session);
    expect(res.pruned.length).toBe(1);
    expect(res.pruned[0]?.callId).toBe("c1");
    expect(res.charsRemoved).toBeGreaterThan(2500);

    // Verify adjacent compaction/prune shadow-price event + semantic replacement tool/result.
    expect(session.appended.length).toBe(2);
    expect(session.appended[0]?.type).toBe("compaction/prune");
    expect(session.appended[0]?.data.shadowedSeqs).toEqual([1]);
    expect(session.appended[0]?.data.shadowedTokenCount).toBe(750);
    expect(session.appended[1]?.type).toBe("tool/result");
    const replacedMsg = session.appended[1]?.data.message as { content: { text: string }[] };
    expect(replacedMsg.content[0]?.text).toMatch(
      /\[pruned read: src\/old\.ts L10-90 \(3000 chars\)/,
    );
    expect(session.appended[1]?.opts?.sourceEventSeqs).toEqual([1]);
    expect(session.appended[1]?.opts?.surfaceOp).toEqual({
      op: "replace",
      startSeq: 1,
      endSeq: 1,
    });
  });

  it("opt-in idleMicroCompactMs skips hot sessions and sets startsRequestSeries when cold", async () => {
    const big = "z".repeat(4000);
    const now = Date.now();
    const makeIdleSession = (lastTime: number) =>
      makeSession([
        {
          type: "tool/call",
          data: { callId: "c1", name: "read", arguments: { path: "a.ts" }, turn: 1 },
        },
        {
          type: "tool/result",
          data: {
            turn: 1,
            message: {
              role: "tool",
              source: { callId: "c1" },
              content: [{ type: "text", text: big }],
            },
          },
        },
        { type: "assistant/message", time: lastTime, data: { turn: 5 } },
      ]);

    const { listeners } = mount({
      idleMicroCompactMs: 60_000,
      minTokensToMicroCompact: 500,
      keepRecentTurns: 3,
    });
    const preStep = listeners.get("agent/pre-step");
    expect(preStep).toBeDefined();

    // Hot session (10s ago): never prunes, never breaks KV-Cache.
    const hot = makeIdleSession(now - 10_000);
    const hotDec = await preStep!({ agent: { session: hot } }, async () => ({
      kind: "enter",
      messages: [],
    }));
    expect(hotDec.startsRequestSeries).toBeUndefined();
    expect(hot.appended.length).toBe(0);

    // Cold session (5m ago): prunes old turn and marks startsRequestSeries: true.
    const cold = makeIdleSession(now - 300_000);
    const coldDec = await preStep!({ agent: { session: cold } }, async () => ({
      kind: "enter",
      messages: [],
    }));
    expect(coldDec.startsRequestSeries).toBe(true);
    expect(cold.appended.length).toBe(2);
  });

  it("semantic pruning preserves matched paths/headers for kanon_search and mnemon_recall while dropping verbose snippets", () => {
    const bigKanon = [
      "Found 3 documents in /docs (knowledge):",
      "- [knowledge] knowledge/ops/service.md | Service runbook (score 900)",
      `  > ${"verbose snippet text ".repeat(60)}`,
      "- [knowledge] knowledge/projects/dsh-kagari/README.md | dsh-kagari (score 850)",
      `  > ${"more verbose snippet text ".repeat(60)}`,
      "- [memory · auto-synthesized] memory/2026/12/a1.md | Note (score 400)",
      `  > ${"another long snippet ".repeat(60)}`,
    ].join("\n");

    const pruned = pruneContentByTool([{ type: "text", text: bigKanon }], {
      toolName: "kanon_search",
    });
    expect(pruned).not.toBeNull();
    const text = pruned![0]?.text ?? "";
    expect(text).toMatch(/knowledge\/ops\/service\.md/);
    expect(text).toMatch(/knowledge\/projects\/dsh-kagari\/README\.md/);
    expect(text).toMatch(/memory\/2026\/12\/a1\.md/);
    expect(text).not.toMatch(/verbose snippet text/);
    expect(text.length).toBeLessThan(bigKanon.length);
  });

  it("step-based recency prunes older steps inside a long single-turn session while protecting recent steps and recent errors", () => {
    const big = "x".repeat(3000);
    const events: SyntheticEvent[] = [];
    for (let step = 1; step <= 15; step += 1) {
      const isErr = step === 3 || step === 8;
      const callId = `c-${step}`;
      events.push({
        type: "assistant/message",
        data: {
          turn: 1,
          step,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: callId,
                name: isErr ? "bash" : "read",
                arguments: JSON.stringify(
                  isErr ? { command: "pnpm test" } : { path: `f-${step}.ts` },
                ),
              },
            ],
          },
        },
      });
      events.push({
        type: "tool/result",
        data: {
          turn: 1,
          step,
          message: {
            role: "tool",
            toolCallId: callId,
            source: { kind: "tool", callId },
            isError: isErr,
            content: [{ type: "text", text: big }],
          },
        },
      });
    }
    const session = makeSession(events);
    // Default config: keepRecentSteps=6 (steps 10..15 protected), keepRecentErrorSteps=10 (error at step 8 protected, error at step 3 pruned).
    const { pruner } = mount();
    const res = pruner.pruneSession(session);
    const prunedIds = res.pruned.map((entry) => entry.callId);
    expect(prunedIds).toEqual(["c-1", "c-2", "c-3", "c-4", "c-5", "c-6", "c-7", "c-9"]);
    expect(prunedIds).not.toContain("c-8");
    expect(prunedIds).not.toContain("c-10");
  });

  it("minSavingsChars skips pruning when stubbing saves fewer characters than the floor", () => {
    const text = "b".repeat(2100);
    const skipped = pruneContentByTool(
      [{ type: "text", text }],
      { toolName: "bash" },
      { bashHeadChars: 800, bashTailChars: 900, minSavingsChars: 512 },
    );
    expect(skipped).toBeNull();

    const pruned = pruneContentByTool([{ type: "text", text }], { toolName: "bash" });
    expect(pruned).not.toBeNull();
    expect((pruned![0]?.text ?? "").length).toBeLessThan(900);
  });

  it("semantic locators fold web_fetch, web_search, list_agents, and job_list compactly", () => {
    const big = Array.from({ length: 80 }, (_, i) => `line ${i} ${"payload ".repeat(5)}`).join(
      "\n",
    );

    const wf = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "web_fetch",
      args: { url: "https://example.com/docs" },
    });
    expect(wf).not.toBeNull();
    expect(wf![0]?.text).toMatch(/\[pruned web_fetch: https:\/\/example\.com\/docs/);
    expect((wf![0]?.text ?? "").length).toBeLessThan(160);

    const ws = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "web_search",
      args: { query: "cordis waterfall" },
    });
    expect(ws).not.toBeNull();
    expect(ws![0]?.text).toMatch(/\[pruned web_search: "cordis waterfall"/);
    expect((ws![0]?.text ?? "").length).toBeLessThan(160);

    const wsMulti = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "web_search",
      args: {
        queries: ["  cordis lifecycle  ", "", 42, "dsh session format"],
        channels: ["brave"],
      },
    });
    expect(wsMulti).not.toBeNull();
    expect(wsMulti![0]?.text).toMatch(
      /\[pruned web_search: "cordis lifecycle; dsh session format"/,
    );

    const wsLong = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "web_search",
      args: { queries: ["alpha ".repeat(15), "beta ".repeat(15)] },
    });
    expect(wsLong).not.toBeNull();
    expect(wsLong![0]?.text).toMatch(/…"/);
    expect((wsLong![0]?.text ?? "").length).toBeLessThan(220);

    const la = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "list_agents",
      args: { agent: "worker-1" },
    });
    expect(la).not.toBeNull();
    expect(la![0]?.text).toMatch(/\[pruned list_agents\(worker-1\)/);

    const jl = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "job_list",
      args: { status: "active" },
    });
    expect(jl).not.toBeNull();
    expect(jl![0]?.text).toMatch(/\[pruned job_list status=active/);
  });

  it("idle micro-compact prefers tokenMeter.measure(session).totalTokens over legacy estimateSession", async () => {
    const big = "z".repeat(4000);
    const now = Date.now();
    const session = makeSession([
      {
        type: "tool/call",
        data: { callId: "c1", name: "read", arguments: { path: "a.ts" }, turn: 1 },
      },
      {
        type: "tool/result",
        data: {
          turn: 1,
          message: {
            role: "tool",
            source: { callId: "c1" },
            content: [{ type: "text", text: big }],
          },
        },
      },
      { type: "assistant/message", time: now - 300_000, data: { turn: 5 } },
    ]);

    let measuredCalls = 0;
    let legacyCalls = 0;
    const listeners: MountedPruner["listeners"] = new Map();
    apply(
      {
        provide: () => {},
        effect: (run) => run() ?? (() => {}),
        on: (ev, fn) => {
          listeners.set(
            ev,
            fn as MountedPruner["listeners"] extends Map<string, infer V> ? V : never,
          );
          return () => {
            listeners.delete(ev);
          };
        },
        tokenMeter: {
          estimateMessage: () => 1000,
          measure() {
            measuredCalls += 1;
            return { totalTokens: 45_000 };
          },
          estimateSession() {
            legacyCalls += 1;
            return 0;
          },
        },
      },
      { idleMicroCompactMs: 60_000, minTokensToMicroCompact: 30_000, keepRecentTurns: 3 },
    );

    const preStep = listeners.get("agent/pre-step");
    const dec = await preStep!({ agent: { session } }, async () => ({
      kind: "enter",
      messages: [],
    }));
    expect(measuredCalls).toBe(1);
    expect(legacyCalls).toBe(0);
    expect(dec.startsRequestSeries).toBe(true);
    expect(session.appended.length).toBe(2);
  });

  it("supports start_line/end_line in read locatorSummary and preserves sessionId/seq anchors when pruning session_recall", () => {
    const big = "x".repeat(4000);
    const readRange = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "read",
      args: { path: "src/server.ts", start_line: 120, end_line: 240 },
    });
    expect(readRange).not.toBeNull();
    expect(readRange![0]?.text).toMatch(/\[pruned read: src\/server\.ts L120-240 \(4000 chars\)/);

    const readFrom = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "read",
      args: { path: "src/server.ts", start_line: 50 },
    });
    expect(readFrom).not.toBeNull();
    expect(readFrom![0]?.text).toMatch(/\[pruned read: src\/server\.ts from L50 \(4000 chars\)/);

    const recallSearch = [
      'recall "cold rpc" · scope=all · 2 hit(s) · truncated=false',
      "1. seq 42 · assistant · 2026-12-10T01:02:03Z · session sess-alpha · cwd /work",
      `   ${"verbose recalled assistant transcript ".repeat(50)}`,
      "2. seq 108 · user · 2026-12-10T02:03:04Z · session sess-beta · cwd /work",
      `   ${"another verbose recalled user transcript ".repeat(50)}`,
      "",
      "Pass session + seq to expand a turn.",
    ].join("\n");
    const prunedSearch = pruneContentByTool([{ type: "text", text: recallSearch }], {
      toolName: "session_recall",
      args: { query: "cold rpc" },
    });
    expect(prunedSearch).not.toBeNull();
    const searchText = prunedSearch![0]?.text ?? "";
    expect(searchText).toContain("sess-alpha");
    expect(searchText).toContain("seq 42");
    expect(searchText).toContain("sess-beta");
    expect(searchText).toContain("seq 108");
    expect(searchText).not.toContain("verbose recalled assistant transcript");

    const recallExpand = [
      "expand turn 4 · session sess-gamma · anchor seq 77 · window 75..80",
      "user · seq 75",
      `   ${"expanded user body ".repeat(80)}`,
      "assistant · seq 77",
      `   ${"expanded assistant body ".repeat(80)}`,
    ].join("\n");
    const prunedExpand = pruneContentByTool([{ type: "text", text: recallExpand }], {
      toolName: "session_recall",
      args: { session: "sess-gamma", seq: 77 },
    });
    expect(prunedExpand).not.toBeNull();
    const expandText = prunedExpand![0]?.text ?? "";
    expect(expandText).toContain("session sess-gamma");
    expect(expandText).toContain("anchor seq 77");
    expect(expandText).toContain("assistant · seq 77");
    expect(expandText).not.toContain("expanded assistant body");
  });

  it("preserves exact obs_recall pointers alongside spill paths when observationPackId is present", () => {
    const big = "x".repeat(4000);
    const spillLine =
      "(Omitted 50000 bytes. Full formatted result stored at: /tmp/s/002-bash.txt. Use read with offset/limit, or grep this path to search within it.)";

    const readPruned = pruneContentByTool([{ type: "text", text: big }], {
      toolName: "read",
      args: { path: "src/engine.ts", offset: 1, limit: 100 },
      observationPackId: "obs_read_001",
    });
    expect(readPruned).not.toBeNull();
    expect(readPruned![0]?.text).toContain(
      '[exact recall: obs_recall({ id: "obs_read_001", offset: 0 })]',
    );

    const bashPruned = pruneContentByTool(
      [{ type: "text", text: `HEAD\n${big}\n${spillLine}\n${big}\nTAIL` }],
      {
        toolName: "bash",
        args: { command: "pnpm test" },
        observationPackId: "obs_bash_002",
      },
    );
    expect(bashPruned).not.toBeNull();
    expect(bashPruned![0]?.text).toContain(spillLine);
    expect(bashPruned![0]?.text).toContain(
      '[exact recall: obs_recall({ id: "obs_bash_002", offset: 0 })]',
    );
  });

  it("never destructively prunes verified evidence receipts (kagari_evidence_receipt_v1 / sol_pi_evidence_receipt_v1)", () => {
    const kagariReceipt = JSON.stringify({
      schema: "kagari_evidence_receipt_v1",
      command: "pnpm test",
      exitCode: 0,
      summary: "All suites passed",
      details: "v".repeat(3000),
    });
    const solPiReceipt = JSON.stringify({
      schema: "sol_pi_evidence_receipt_v1",
      command: "cargo test",
      exitCode: 0,
      details: "w".repeat(3000),
    });

    expect(
      pruneContentByTool([{ type: "text", text: kagariReceipt }], {
        toolName: "bash",
        observationPackId: "obs_receipt_1",
      }),
    ).toBeNull();
    expect(
      pruneContentByTool([{ type: "text", text: solPiReceipt }], {
        toolName: "bash",
      }),
    ).toBeNull();

    const session = makeSession([
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: "c-receipt",
                name: "bash",
                arguments: JSON.stringify({ command: "pnpm test" }),
              },
            ],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "c-receipt",
            source: { kind: "tool", callId: "c-receipt" },
            content: [{ type: "text", text: kagariReceipt }],
          },
        },
      },
      { type: "assistant/message", data: { turn: 5, step: 10, message: { content: [] } } },
    ]);

    let archiveCalls = 0;
    const provided = new Map<string, unknown>();
    apply(
      {
        provide: (serviceName, value) => {
          provided.set(serviceName, value);
        },
        get: (serviceName) =>
          serviceName === "kagariObservationPack"
            ? {
                archiveText() {
                  archiveCalls += 1;
                  return "obs_should_not_archive";
                },
              }
            : undefined,
        tokenMeter: {
          estimateMessage: () => 500,
        },
      },
      { keepRecentTurns: 2 },
    );

    const pruner = provided.get("toolResultPruner") as MountedPruner["pruner"];
    const res = pruner.pruneSession(session);
    expect(res.pruned).toEqual([]);
    expect(session.appended).toEqual([]);
    expect(archiveCalls).toBe(0);
  });

  it("extracts observationPackId from event data.meta and falls back to kagariObservationPack.archiveText", () => {
    const big = "m".repeat(3500);
    const session = makeSession([
      {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: "c-tagged",
                name: "bash",
                arguments: JSON.stringify({ command: "pytest" }),
              },
              {
                type: "tool-call",
                id: "c-untagged",
                name: "read",
                arguments: JSON.stringify({ path: "src/large.ts" }),
              },
            ],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          meta: { observationPackId: "obs_tagged_42" },
          message: {
            role: "tool",
            toolCallId: "c-tagged",
            source: { kind: "tool", callId: "c-tagged" },
            content: [{ type: "text", text: big }],
          },
        },
      },
      {
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            toolCallId: "c-untagged",
            source: { kind: "tool", callId: "c-untagged" },
            content: [{ type: "text", text: big }],
          },
        },
      },
      { type: "assistant/message", data: { turn: 6, step: 12, message: { content: [] } } },
    ]);

    const archivedCalls: Array<{ toolName: string; len: number }> = [];
    const provided = new Map<string, unknown>();
    apply(
      {
        provide: (serviceName, value) => {
          provided.set(serviceName, value);
        },
        get: (serviceName) =>
          serviceName === "kagariObservationPack"
            ? {
                archiveText(toolName: string, rawText: string) {
                  archivedCalls.push({ toolName, len: rawText.length });
                  return { id: "obs_archived_99" };
                },
              }
            : undefined,
        tokenMeter: {
          estimateMessage(msg) {
            const text = (msg?.content ?? []).map((b) => b.text ?? "").join("");
            return Math.ceil(text.length / 4);
          },
        },
      },
      { keepRecentTurns: 2 },
    );

    const pruner = provided.get("toolResultPruner") as MountedPruner["pruner"];
    const res = pruner.pruneSession(session);
    expect(res.pruned.map((entry) => entry.callId)).toEqual(["c-tagged", "c-untagged"]);
    expect(archivedCalls).toEqual([{ toolName: "read", len: 3500 }]);

    const replaced = session.appended.filter((ev) => ev.type === "tool/result");
    expect(replaced.length).toBe(2);
    const taggedMsg = replaced[0]?.data.message as { content: { text: string }[] } | undefined;
    const archivedMsg = replaced[1]?.data.message as { content: { text: string }[] } | undefined;
    const taggedText = taggedMsg?.content[0]?.text;
    const archivedText = archivedMsg?.content[0]?.text;
    expect(taggedText).toContain('[exact recall: obs_recall({ id: "obs_tagged_42", offset: 0 })]');
    expect(archivedText).toContain(
      '[exact recall: obs_recall({ id: "obs_archived_99", offset: 0 })]',
    );
    expect((replaced[1]?.data.meta as { observationPackId?: string })?.observationPackId).toBe(
      "obs_archived_99",
    );
  });
});
