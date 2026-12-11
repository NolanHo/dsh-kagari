import assert from "node:assert/strict";
import test from "node:test";

import { apply, parseReview } from "../lib/plugins/goal-review/index.js";
import {
  clearReviewChild,
  isReviewChild,
  markReviewChild,
} from "../lib/plugins/lib/review-children.js";

const parentEvents = [
  { type: "turn/end", seq: 0 },
  {
    type: "assistant/message",
    data: { message: { content: [{ type: "text", text: "parent evidence" }] } },
  },
];

const agent = {
  id: "session-1",
  options: { provider: "pai-ds", model: "deepseek-flash" },
  ctx: {
    get(name) {
      return name === "agentPresets" ? { composedPreset: () => "kagari" } : undefined;
    },
  },
  session: {
    header: { id: "session-1", cwd: "/workspace", delegationDepth: 0 },
    snapshotEvents: () => parentEvents,
  },
};

function harness({
  action = "pause",
  allow = false,
  reason = "independent work remains",
  result,
} = {}) {
  let handler;
  let created;
  let disposed = 0;
  let mounted;
  const ctx = {
    on(name, callback) {
      if (name === "tools/pre-execute") handler = callback;
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    get(name) {
      return name === "goals" ? { get: () => ({ objective: "finish D1" }) } : undefined;
    },
    agents: {
      async create(options) {
        created = options;
        const childEvents = [...(options.seed ?? [])];
        const child = {
          id: "review-child",
          options: options.agentOptions,
          session: {
            header: {
              id: "review-child",
              origin: "subagent",
              parentSession: "session-1",
            },
            snapshotEvents: () => childEvents,
          },
          status: "idle",
          followup() {
            const text = result?.output?.[0]?.text ?? JSON.stringify({ allow, reason });
            childEvents.push({
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text }] } },
            });
          },
          whenIdle: async () => {},
          cancel() {},
        };
        await options.setup?.(
          {
            get(name) {
              return name === "agentPresets"
                ? {
                    composeFrom: () => {},
                    mount: async (_childCtx, preset) => {
                      mounted = preset;
                    },
                  }
                : undefined;
            },
          },
          child,
        );
        return {
          agent: child,
          dispose: async () => {
            disposed += 1;
          },
        };
      },
    },
    subagents: {
      async startActivation() {
        throw new Error("goal review must not create a cataloged subagent");
      },
    },
  };
  apply(ctx);
  return {
    handler,
    created: () => created,
    disposed: () => disposed,
    mounted: () => mounted,
    exec: {
      name: "goal",
      arguments: { action },
      agent,
      signal: new AbortController().signal,
    },
    next: async () => ({ kind: "accept" }),
  };
}

test("rejects an unjustified goal pause with the reviewer reason", async () => {
  const h = harness();
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /independent work remains/);
});

test("pause review prompt explicitly rejects pausing to ask permission for reversible setup", async () => {
  let promptText = "";
  const ctxHarness = harness({ action: "pause", allow: false, reason: "reversible install" });
  // Capture prompt via a minimal direct harness check.
  let handler;
  apply({
    on(name, cb) {
      if (name === "tools/pre-execute") handler = cb;
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    get(name) {
      return name === "goals" ? { get: () => ({ objective: "build cuda kernel" }) } : undefined;
    },
    agents: {
      async create(opts) {
        const events = [...(opts.seed ?? [])];
        return {
          agent: {
            id: "rev-prompt-check",
            options: opts.agentOptions,
            session: {
              header: { id: "rev-prompt-check", origin: "subagent", parentSession: "session-1" },
              snapshotEvents: () => events,
            },
            followup(msg) {
              promptText = msg.content[0].text;
              events.push({
                type: "assistant/message",
                data: {
                  message: {
                    content: [{ type: "text", text: '{"allow":false,"reason":"reversible"}' }],
                  },
                },
              });
            },
            whenIdle: async () => {},
            cancel() {},
          },
          dispose: async () => {},
        };
      },
    },
  });
  const decision = await handler(ctxHarness.exec, ctxHarness.next);
  assert.equal(decision.kind, "deny");
  assert.match(promptText, /REJECT when the parent is asking permission for reversible work/i);
  assert.match(promptText, /pre-authorized/i);
  assert.match(
    promptText,
    /claiming a missing secret\/input without first searching local env\/secret files, memory, and session recall/i,
  );
});

test("runs the review as an ephemeral seeded agent, not a cataloged subagent", async () => {
  const h = harness({ allow: true, reason: "missing owner decision" });
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "accept");
  const created = h.created();
  assert.equal(created.meta.origin, "subagent");
  assert.equal(created.meta.parentSession, "session-1");
  assert.equal(created.meta.isSeeded, true);
  assert.equal(created.inheritedEventCount, 1);
  assert.equal(created.seed.length, 1);
  assert.equal(created.agentOptions.provider, "pai-ds");
  assert.equal(created.agentOptions.subagentDepth, 1);
  assert.equal(h.disposed(), 1);
  assert.equal(h.mounted(), "kagari");
  assert.equal(isReviewChild("review-child"), false);
});

test("does not gate unrelated goal actions or reviewer subagents", async () => {
  const h = harness();
  const get = await h.handler({ ...h.exec, arguments: { action: "get" } }, h.next);
  assert.equal(get.kind, "accept");
  const child = {
    ...agent,
    session: {
      ...agent.session,
      header: { id: "child", parentSession: "session-1", origin: "subagent" },
    },
  };
  const childDecision = await h.handler({ ...h.exec, agent: child }, h.next);
  assert.equal(childDecision.kind, "accept");
});

test("gates goal completion with the evidence review", async () => {
  const h = harness({ action: "complete", allow: false, reason: "tests not run" });
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /tests not run/);

  const allowed = harness({ action: "complete", allow: true, reason: "spec and tests verified" });
  assert.equal((await allowed.handler(allowed.exec, allowed.next)).kind, "accept");
});

test("rejects when the reviewer has no valid decision and includes a bounded sanitized excerpt", async () => {
  const h = harness({
    result: { output: [{ type: "text", text: "still checking\n\tmissing evidence\u0007!" }] },
  });
  const decision = await h.handler(h.exec, h.next);
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /no valid decision/);
  assert.match(decision.reason, /reviewer replied: "still checking missing evidence !"/);

  const longReply = harness({
    result: { output: [{ type: "text", text: "x".repeat(400) }] },
  });
  const longDecision = await longReply.handler(longReply.exec, longReply.next);
  assert.equal(longDecision.kind, "deny");
  assert.match(longDecision.reason, /…"/);
  assert.ok(longDecision.reason.length < 400);
});

test("Inspector Sidecar allows bounded fast read-only checks on pause and strict read-only tools on complete", async () => {
  const h = harness();
  const pauseAgent = { id: "rev-pause" };
  const completeAgent = { id: "rev-complete" };
  markReviewChild("rev-pause", "pause");
  markReviewChild("rev-complete", "complete");
  try {
    // Pause allows up to 3 quick read-only checks, then hard-caps at the budget.
    for (let i = 0; i < 3; i += 1) {
      const pauseRead = await h.handler({ name: "read", agent: pauseAgent, arguments: {} }, h.next);
      assert.equal(pauseRead.kind, "accept");
    }
    const pauseOverBudget = await h.handler(
      { name: "grep", agent: pauseAgent, arguments: {} },
      h.next,
    );
    assert.equal(pauseOverBudget.kind, "deny");
    assert.equal(pauseOverBudget.info.code, "KAGARI_GOAL_PAUSE_REVIEW_BUDGET");

    // Mutating tools and bash are strictly denied on both pause and complete.
    const pauseBash = await h.handler({ name: "bash", agent: pauseAgent, arguments: {} }, h.next);
    assert.equal(pauseBash.kind, "deny");
    assert.equal(pauseBash.info.code, "KAGARI_GOAL_PAUSE_REVIEW_READ_ONLY");

    const completeRead = await h.handler(
      { name: "read", agent: completeAgent, arguments: {} },
      h.next,
    );
    assert.equal(completeRead.kind, "accept");

    const completeBash = await h.handler(
      { name: "bash", agent: completeAgent, arguments: {} },
      h.next,
    );
    assert.equal(completeBash.kind, "deny");
    assert.equal(completeBash.info.code, "KAGARI_GOAL_COMPLETE_REVIEW_READ_ONLY");

    const completeEdit = await h.handler(
      { name: "edit", agent: completeAgent, arguments: {} },
      h.next,
    );
    assert.equal(completeEdit.kind, "deny");
    assert.equal(completeEdit.info.code, "KAGARI_GOAL_COMPLETE_REVIEW_READ_ONLY");

    const completeGoal = await h.handler(
      { name: "goal", agent: completeAgent, arguments: { action: "complete" } },
      h.next,
    );
    assert.equal(completeGoal.kind, "deny");
    assert.equal(completeGoal.info.code, "KAGARI_GOAL_REVIEW_REJECTED");
  } finally {
    clearReviewChild("rev-pause");
    clearReviewChild("rev-complete");
  }
});

test("Inspector Sidecar registers with prepend: true, allows read-only tool_search, and slices prefix by array index", async () => {
  let preExecOptions;
  let capturedSeed;
  const sparseSeqEvents = [
    { type: "user/message", seq: 10 },
    { type: "turn/end", seq: 11 },
    {
      type: "assistant/message",
      seq: 12,
      data: { message: { content: [{ type: "text", text: "latest" }] } },
    },
  ];
  let handler;
  apply({
    on(name, cb, options) {
      if (name === "tools/pre-execute") {
        handler = cb;
        preExecOptions = options;
      }
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    get(name) {
      return name === "goals" ? { get: () => ({ objective: "check sparse seq" }) } : undefined;
    },
    agents: {
      async create(opts) {
        capturedSeed = opts.seed;
        const evs = [...(opts.seed ?? [])];
        return {
          agent: {
            id: "rev-sparse",
            options: opts.agentOptions,
            session: {
              header: { id: "rev-sparse", origin: "subagent", parentSession: "session-1" },
              snapshotEvents: () => evs,
            },
            status: "idle",
            followup() {
              evs.push({
                type: "assistant/message",
                data: {
                  message: {
                    content: [{ type: "text", text: '{"allow":true,"reason":"verified"}' }],
                  },
                },
              });
            },
            whenIdle: async () => {},
            cancel() {},
          },
          dispose: async () => {},
        };
      },
    },
  });

  assert.deepEqual(preExecOptions, { prepend: true });
  await handler(
    {
      name: "goal",
      arguments: { action: "pause" },
      agent: {
        ...agent,
        session: {
          header: { id: "session-1", cwd: "/workspace", delegationDepth: 0 },
          snapshotEvents: () => sparseSeqEvents,
        },
      },
      signal: new AbortController().signal,
    },
    async () => ({ kind: "accept" }),
  );
  // Array index 1 is `turn/end`, so prefix must include only indices 0..1 (length 2), not seq+1=12.
  assert.equal(capturedSeed.length, 2);
  assert.equal(capturedSeed[1].type, "turn/end");

  markReviewChild("rev-tool-search", "pause");
  try {
    const decision = await handler(
      { name: "tool_search", agent: { id: "rev-tool-search" }, arguments: { query: "recall" } },
      async () => ({ kind: "accept" }),
    );
    assert.equal(decision.kind, "accept");
  } finally {
    clearReviewChild("rev-tool-search");
  }
});

test("parseReview accepts fenced JSON verdicts (single-line, pretty-printed, and after brief prose)", async () => {
  assert.deepEqual(
    parseReview({
      output: [{ type: "text", text: '```json\n{"allow":true,"reason":"all checks passed"}\n```' }],
    }),
    { allow: true, reason: "all checks passed" },
  );
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: 'Verified evidence:\n```json\n{\n  "allow": false,\n  "reason": "missing unit test"\n}\n```',
        },
      ],
    }),
    { allow: false, reason: "missing unit test" },
  );
  assert.equal(
    parseReview({ output: [{ type: "text", text: "```json\nnot valid json\n```" }] }),
    undefined,
  );

  const fencedAllow = harness({
    action: "complete",
    result: {
      output: [{ type: "text", text: '```json\n{"allow":true,"reason":"verified"}\n```' }],
    },
  });
  assert.equal((await fencedAllow.handler(fencedAllow.exec, fencedAllow.next)).kind, "accept");

  // Earlier quoted fenced snippet must not swallow a trailing multi-line ```json verdict.
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: [
            "Checked test output:",
            "```bash",
            "pnpm test",
            "```",
            "Final verdict:",
            "```json",
            "{",
            '  "allow": true,',
            '  "reason": "earlier snippet ignored"',
            "}",
            "```",
          ].join("\n"),
        },
      ],
    }),
    { allow: true, reason: "earlier snippet ignored" },
  );
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: [
            "```diff",
            "+const ok = true;",
            "```",
            "```json",
            "{",
            '  "allow": false,',
            '  "reason": "starts with another fence"',
            "}",
            "```",
          ].join("\n"),
        },
      ],
    }),
    { allow: false, reason: "starts with another fence" },
  );

  // Trailing prose/punctuation after fenced or bare JSON verdict.
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: '```json\n{"allow":true,"reason":"fenced with trailing prose"}\n```\nDone.',
        },
      ],
    }),
    { allow: true, reason: "fenced with trailing prose" },
  );
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: 'Checked tests.\n{"allow": false, "reason": "bare with trailing period"}.',
        },
      ],
    }),
    { allow: false, reason: "bare with trailing period" },
  );
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: 'Quoted example {"allow":true,"reason":"example"}\nActual verdict:\n{\n  "allow": false,\n  "reason": "last valid verdict wins"\n}\nHope that helps!',
        },
      ],
    }),
    { allow: false, reason: "last valid verdict wins" },
  );
  // Unmatched prose quote before JSON must not blind the scanner.
  assert.deepEqual(
    parseReview({
      output: [
        {
          type: "text",
          text: 'Note: missing closing " in prose\n{"allow":true,"reason":"survived unmatched quote"}',
        },
      ],
    }),
    { allow: true, reason: "survived unmatched quote" },
  );
});
