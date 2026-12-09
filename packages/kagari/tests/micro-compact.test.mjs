import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/micro-compact/index.js";
import { pruneContentByTool } from "../lib/plugins/lib/semantic-prune.js";

function makeSession(events) {
  const log = [...events];
  const nodes = log.map((_, idx) => idx);
  const appended = [];
  return {
    surface: { nodes },
    eventAt: (seq) => log[seq],
    deriveEventMessage: (ev) => ev.data.message,
    append(type, data, opts) {
      const seq = log.length;
      const entry = { seq, type, data, opts };
      log.push(entry);
      appended.push(entry);
      if (opts?.surfaceOp?.op === "replace") {
        const pos = nodes.indexOf(opts.surfaceOp.startSeq);
        if (pos !== -1) nodes[pos] = seq;
      }
      return entry;
    },
    appended,
  };
}

function mount(config = {}) {
  const provided = new Map();
  const listeners = new Map();
  const ctx = {
    provide: (name, value) => provided.set(name, value),
    effect: (run) => {
      const d = run();
      return typeof d === "function" ? d : () => {};
    },
    on: (ev, fn) => {
      listeners.set(ev, fn);
      return () => listeners.delete(ev);
    },
    tokenMeter: {
      estimateMessage(msg) {
        const text = (msg?.content ?? []).map((b) => b.text ?? "").join("");
        return Math.ceil(text.length / 4);
      },
    },
  };
  apply(ctx, config);
  return { pruner: provided.get("toolResultPruner"), listeners };
}

test("semantic-prune collapses read/code_structure to 1-line locator and preserves spill paths", () => {
  const big = "x".repeat(4000);
  const spillLine =
    "(Omitted 50000 bytes. Full formatted result stored at: /tmp/s/001-bash.txt. Use read with offset/limit, or grep this path to search within it.)";

  const readPruned = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "read",
    args: { path: "src/app.ts", offset: 1, limit: 200 },
  });
  assert.ok(readPruned);
  assert.match(readPruned[0].text, /\[pruned read: src\/app\.ts L1-201 \(4000 chars\)/);

  const bashPruned = pruneContentByTool(
    [{ type: "text", text: `HEAD\n${big}\n${spillLine}\n${big}\nTAIL_ERROR` }],
    { toolName: "bash", args: { command: "pnpm test" } },
  );
  assert.ok(bashPruned);
  assert.match(bashPruned[0].text, /HEAD/);
  assert.match(bashPruned[0].text, /TAIL_ERROR/);
  assert.ok(bashPruned[0].text.includes(spillLine), "must preserve spill recovery path verbatim");

  // Under threshold returns null (untouched).
  assert.equal(pruneContentByTool([{ type: "text", text: "short" }], { toolName: "read" }), null);
});

test("micro-compact reads tool-call blocks from DSH assistant/message surface nodes and protects recent turns/errors", () => {
  const big = "a".repeat(3000);
  // Real DSH surface layout: `tool/call` is log-only and absent from `surface.nodes`;
  // `ToolMessageSource` carries only `{ kind: "tool", callId }` with no `toolName`.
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
  assert.equal(listeners.has("agent/pre-step"), false);

  const res = pruner.pruneSession(session);
  assert.equal(res.pruned.length, 1);
  assert.equal(res.pruned[0].callId, "c1");
  assert.ok(res.charsRemoved > 2500);

  // Verify adjacent compaction/prune shadow-price event + semantic replacement tool/result.
  assert.equal(session.appended.length, 2);
  assert.equal(session.appended[0].type, "compaction/prune");
  assert.deepEqual(session.appended[0].data.shadowedSeqs, [1]);
  assert.equal(session.appended[0].data.shadowedTokenCount, 750);
  assert.equal(session.appended[1].type, "tool/result");
  assert.match(
    session.appended[1].data.message.content[0].text,
    /\[pruned read: src\/old\.ts L10-90 \(3000 chars\)/,
  );
  assert.deepEqual(session.appended[1].opts.sourceEventSeqs, [1]);
  assert.deepEqual(session.appended[1].opts.surfaceOp, { op: "replace", startSeq: 1, endSeq: 1 });
});

test("opt-in idleMicroCompactMs skips hot sessions and sets startsRequestSeries when cold", async () => {
  const big = "z".repeat(4000);
  const now = Date.now();
  const makeIdleSession = (lastTime) =>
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
  assert.ok(preStep);

  // Hot session (10s ago): never prunes, never breaks KV-Cache.
  const hot = makeIdleSession(now - 10_000);
  const hotDec = await preStep({ agent: { session: hot } }, async () => ({
    kind: "enter",
    messages: [],
  }));
  assert.equal(hotDec.startsRequestSeries, undefined);
  assert.equal(hot.appended.length, 0);

  // Cold session (5m ago): prunes old turn and marks startsRequestSeries: true.
  const cold = makeIdleSession(now - 300_000);
  const coldDec = await preStep({ agent: { session: cold } }, async () => ({
    kind: "enter",
    messages: [],
  }));
  assert.equal(coldDec.startsRequestSeries, true);
  assert.equal(cold.appended.length, 2);
});

test("semantic pruning preserves matched paths/headers for kanon_search and mnemon_recall while dropping verbose snippets", () => {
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
  assert.ok(pruned !== null);
  const text = pruned[0].text;
  assert.match(text, /knowledge\/ops\/service\.md/);
  assert.match(text, /knowledge\/projects\/dsh-kagari\/README\.md/);
  assert.match(text, /memory\/2026\/12\/a1\.md/);
  assert.doesNotMatch(text, /verbose snippet text/);
  assert.ok(text.length < bigKanon.length);
});

test("step-based recency prunes older steps inside a long single-turn session while protecting recent steps and recent errors", () => {
  const big = "x".repeat(3000);
  const events = [];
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
  assert.deepEqual(prunedIds, ["c-1", "c-2", "c-3", "c-4", "c-5", "c-6", "c-7", "c-9"]);
  assert.ok(!prunedIds.includes("c-8"), "recent error step (age 7 < 10) must be protected");
  assert.ok(!prunedIds.includes("c-10"), "recent normal step (age 5 < 6) must be protected");
});

test("minSavingsChars skips pruning when stubbing saves fewer characters than the floor", () => {
  // 2100-char bash output with custom head/tail leaving ~1750 chars -> savings ~350 < 512.
  const text = "b".repeat(2100);
  const skipped = pruneContentByTool(
    [{ type: "text", text }],
    { toolName: "bash" },
    { bashHeadChars: 800, bashTailChars: 900, minSavingsChars: 512 },
  );
  assert.equal(skipped, null);

  // Default tightened bash budget (256/512) saves >1200 chars on the same 2100-char output.
  const pruned = pruneContentByTool([{ type: "text", text }], { toolName: "bash" });
  assert.ok(pruned !== null);
  assert.ok(pruned[0].text.length < 900);
});

test("semantic locators fold web_fetch, web_search, list_agents, and job_list compactly", () => {
  const big = Array.from({ length: 80 }, (_, i) => `line ${i} ${"payload ".repeat(5)}`).join("\n");

  const wf = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "web_fetch",
    args: { url: "https://example.com/docs" },
  });
  assert.ok(wf);
  assert.match(wf[0].text, /\[pruned web_fetch: https:\/\/example\.com\/docs/);
  assert.ok(wf[0].text.length < 160);

  const ws = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "web_search",
    args: { query: "cordis waterfall" },
  });
  assert.ok(ws);
  assert.match(ws[0].text, /\[pruned web_search: "cordis waterfall"/);
  assert.ok(ws[0].text.length < 160);

  const wsMulti = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "web_search",
    args: { queries: ["  cordis lifecycle  ", "", 42, "dsh session format"], channels: ["brave"] },
  });
  assert.ok(wsMulti);
  assert.match(wsMulti[0].text, /\[pruned web_search: "cordis lifecycle; dsh session format"/);

  const wsLong = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "web_search",
    args: { queries: ["alpha ".repeat(15), "beta ".repeat(15)] },
  });
  assert.ok(wsLong);
  assert.match(wsLong[0].text, /…"/);
  assert.ok(wsLong[0].text.length < 220);

  const la = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "list_agents",
    args: { agent: "worker-1" },
  });
  assert.ok(la);
  assert.match(la[0].text, /\[pruned list_agents\(worker-1\)/);

  const jl = pruneContentByTool([{ type: "text", text: big }], {
    toolName: "job_list",
    args: { status: "active" },
  });
  assert.ok(jl);
  assert.match(jl[0].text, /\[pruned job_list status=active/);
});

test("idle micro-compact prefers tokenMeter.measure(session).totalTokens over legacy estimateSession", async () => {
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
        message: { role: "tool", source: { callId: "c1" }, content: [{ type: "text", text: big }] },
      },
    },
    { type: "assistant/message", time: now - 300_000, data: { turn: 5 } },
  ]);

  let measuredCalls = 0;
  let legacyCalls = 0;
  const listeners = new Map();
  apply(
    {
      provide: () => {},
      effect: (run) => run() ?? (() => {}),
      on: (ev, fn) => {
        listeners.set(ev, fn);
        return () => listeners.delete(ev);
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
  const dec = await preStep({ agent: { session } }, async () => ({ kind: "enter", messages: [] }));
  assert.equal(measuredCalls, 1);
  assert.equal(legacyCalls, 0);
  assert.equal(dec.startsRequestSeries, true);
  assert.equal(session.appended.length, 2);
});
