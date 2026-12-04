import assert from "node:assert/strict";
import test from "node:test";
import { apply, buildGuardNotice, isRunning } from "../presets/kagari/plugins/turn-guard/index.js";
import {
  recordChildStarted,
  recordJobStarted,
  recordJobWaitTimedOut,
  recordWaitTimedOut,
} from "../presets/kagari/plugins/lib/turn-wait-state.js";

const parent = { id: "parent-1" };

/**
 * Context stub with event listeners, a child catalog, and an optional
 * live-Agent table. Defaults `graceMs` to 0 so unit tests stay instant unless
 * they explicitly exercise the grace wait.
 */
function harness({ children = [], live = {}, config = {} } = {}) {
  const listeners = new Map();
  const steered = [];
  const warnings = [];
  const agent = {
    id: parent.id,
    steer(message) {
      steered.push(message);
    },
  };
  const ctx = {
    on(name, handler) {
      const set = listeners.get(name) ?? new Set();
      set.add(handler);
      listeners.set(name, set);
      return () => set.delete(handler);
    },
    effect(run) {
      run();
      return () => {};
    },
    subagents: {
      async listDescendants() {
        return children;
      },
    },
    agents: {
      get(id) {
        return live[id];
      },
    },
    logger: { warn: (message) => warnings.push(message) },
  };
  apply(ctx, { graceMs: 0, ...config });
  return {
    ctx,
    agent,
    steered,
    warnings,
    fire(name, payload) {
      for (const handler of listeners.get(name) ?? []) handler(payload);
    },
    async stop(turn = 1, signal = new AbortController().signal) {
      for (const handler of listeners.get("agent/turn-stopping") ?? []) {
        await handler({ agent, turn, signal });
      }
    },
  };
}

const child = (id, extra = {}) => ({ id, parentId: parent.id, depth: 1, ...extra });

test("a running direct child turns the notice on without contradictory wording", async () => {
  const h = harness({
    children: [child("child-1", { name: "reviewer", label: "code review" })],
    live: { "child-1": { status: "running" } },
  });
  recordChildStarted(h.ctx.agents, parent.id, "child-1", Date.now() - 42_000);
  await h.stop(3);
  assert.equal(h.steered.length, 1);
  const text = h.steered[0].content[0].text;
  assert.match(text, /kagari turn guard: 1 direct subagent\(s\) are still running/);
  assert.match(text, /- reviewer \(child-1\) code review · running 4[23]s/);
  assert.match(text, /wait_agent\(\{ agent: \["reviewer"\] \}\)/);
  assert.match(text, /interrupt_agent/);
  assert.doesNotMatch(text, /End the turn:/);
  assert.doesNotMatch(text, /Ending the turn again/);
  assert.equal(h.steered[0].source.form, "notice");
});

test("an external child with no live Agent is running when its activity says so", async () => {
  const h = harness({
    children: [child("child-2", { activity: "running", mode: "external" })],
    live: {},
  });
  await h.stop(1);
  assert.equal(h.steered.length, 1);
});

test("an idle child does not hold the turn", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "idle" } },
  });
  await h.stop(1);
  assert.equal(h.steered.length, 0);
});

test("the guard nudges once per turn and then lets the turn end", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
  });
  await h.stop(7);
  await h.stop(7);
  assert.equal(h.steered.length, 1);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /allowing turn 7 to end/);
  await h.stop(8);
  assert.equal(h.steered.length, 2);
});

test("bypasses when the parent already timed out on wait_agent in this turn", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
  });
  recordWaitTimedOut(h.ctx.agents, parent.id);
  await h.stop(2);
  assert.equal(h.steered.length, 0);
  assert.match(h.warnings[0], /timed-out wait_agent/);
  // Leaving running clears the timeout marker for the next turn.
  h.fire("agent/status", { agent: h.agent, status: "idle" });
  await h.stop(3);
  assert.equal(h.steered.length, 1);
});

test("bypasses when every running child has crossed longRunningMs", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
    config: { longRunningMs: 60_000 },
  });
  recordChildStarted(h.ctx.agents, parent.id, "child-1", Date.now() - 120_000);
  await h.stop(1);
  assert.equal(h.steered.length, 0);
  assert.match(h.warnings[0], /long-running/);
});

test("grace wait avoids steering when the child settles within graceMs", async () => {
  const live = { "child-1": { status: "running" } };
  const h = harness({
    children: [child("child-1")],
    live,
    config: { graceMs: 200 },
  });
  const pending = h.stop(1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  live["child-1"].status = "idle";
  h.fire("subagent/end", { id: "child-1" });
  await pending;
  assert.equal(h.steered.length, 0, "no guard steer when child settles during grace");
});

test("grace wait avoids steering when next-step input arrives in parent inbox", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
    config: { graceMs: 200 },
  });
  const pending = h.stop(1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  h.fire("agent/inbox/inserted", { agent: h.agent, target: "next-step" });
  await pending;
  assert.equal(h.steered.length, 0, "inbox arrival continues the turn without guard noise");
});

test("a broken child query fails open", async () => {
  const ctx = {
    on(name, handler) {
      if (name === "agent/turn-stopping") {
        ctx.handler = handler;
      }
      return () => {};
    },
    effect(run) {
      run();
      return () => {};
    },
    subagents: {
      async listDescendants() {
        throw new Error("catalog unavailable");
      },
    },
    agents: { get: () => undefined },
    logger: { warn: (message) => ctx.warned.push(message) },
    warned: [],
  };
  apply(ctx, { graceMs: 0 });
  await ctx.handler({
    agent: { id: parent.id, steer: () => assert.fail("must not steer") },
    turn: 1,
  });
  assert.match(ctx.warned[0], /turn guard skipped: catalog unavailable/);
});

test("disabled guard leaves the turn alone", async () => {
  const h = harness({
    children: [child("child-1")],
    live: { "child-1": { status: "running" } },
    config: { enabled: false },
  });
  await h.stop(1);
  assert.equal(h.steered.length, 0);
});

test("isRunning answers exactly what list_agents answers", () => {
  const ctx = { agents: { get: (id) => ({ a: { status: "idle" } })[id] } };
  assert.equal(isRunning(ctx, { id: "a", activity: "running" }), false);
  assert.equal(isRunning(ctx, { id: "b", mode: "external", activity: "running" }), true);
  assert.equal(isRunning(ctx, { id: "c", mode: "external" }), false);
  assert.equal(isRunning(ctx, { id: "d", activity: "running" }), false);
});

test("the notice caps the names it lists but keeps the count", () => {
  const running = Array.from({ length: 3 }, (_, index) => ({ id: `child-${index}` }));
  const notice = buildGuardNotice(running, 2, "notice-1");
  const text = notice.content[0].text;
  assert.match(text, /3 direct subagent\(s\) are still running \(\+1 more\)/);
  assert.match(text, /- child-0/);
  assert.match(text, /- child-1/);
  assert.doesNotMatch(text, /- child-2/);
});

test("guard notice surfaces live phase (Native and AgentPort) and list_agents inspection hint", async () => {
  const now = Date.now();
  const h = harness({
    children: [child("child-ext", { name: "codex-worker", label: "impl" })],
    live: {
      "child-ext": {
        id: "child-ext",
        status: "running",
        options: { provider: "agentport", model: "codex" },
        liveProgress: () => ({
          turnStartedAt: now - 90_000,
          phase: "tool:bash",
          phaseStartedAt: now - 18_000,
          lastActivityAt: now - 5_000,
          textChars: 0,
          reasoningChars: 0,
          toolCallCount: 2,
          toolErrorCount: 0,
          eventCount: 5,
          recentTools: [],
          textTail: "",
          reasoningTail: "",
        }),
      },
    },
  });
  recordChildStarted(h.ctx.agents, parent.id, "child-ext", now - 90_000);
  await h.stop(1);
  assert.equal(h.steered.length, 1);
  const text = h.steered[0].content[0].text;
  assert.match(
    text,
    /- codex-worker \(child-ext\) impl · running 1m30s · phase: tool:bash \(1[89]s\)/,
  );
  assert.match(text, /list_agents\(\{ agent: "codex-worker" \}\)/);
});

test("guards in-flight background jobs symmetrically and ignores mnemon-* background subagents", async () => {
  const now = Date.now();
  const listeners = new Map();
  const jobSubscribers = new Set();
  const steered = [];
  const agent = {
    id: "parent-jobs",
    steer(msg) {
      steered.push(msg);
    },
  };
  let jobs = [
    {
      id: "job-1",
      kind: "bash",
      label: "pnpm test",
      status: "running",
      startedAt: now - 20_000,
    },
  ];
  const ctx = {
    on(name, handler) {
      const set = listeners.get(name) ?? new Set();
      set.add(handler);
      listeners.set(name, set);
      return () => set.delete(handler);
    },
    effect(run) {
      run();
      return () => {};
    },
    get(service) {
      return service === "jobs" ? ctx.jobs : undefined;
    },
    jobs: {
      list: () => jobs,
      events: {
        subscribe(_filter, cb) {
          jobSubscribers.add(cb);
          return () => jobSubscribers.delete(cb);
        },
      },
    },
    subagents: {
      async listDescendants() {
        return [
          {
            id: "mnemon-run-v1-00000000-0000-4000-8000-000000000001",
            depth: 1,
            parentId: "parent-jobs",
            label: "Mnemon skill review",
          },
        ];
      },
    },
    agents: {
      get(id) {
        return id.startsWith("mnemon-") ? { id, status: "running" } : undefined;
      },
    },
    logger: { warn() {} },
  };
  apply(ctx, { graceMs: 0, longRunningMs: 600_000 });
  const stop = async (turn) => {
    for (const h of listeners.get("agent/turn-stopping") ?? []) {
      await h({ agent, turn, signal: new AbortController().signal });
    }
  };

  // Running background job triggers guard steer; mnemon-* child is NOT listed.
  recordJobStarted(ctx.agents, "parent-jobs", now - 20_000);
  await stop(1);
  assert.equal(steered.length, 1);
  const notice = steered[0].content[0].text;
  assert.match(notice, /1 background job\(s\) are still running/);
  assert.match(notice, /job-1 \[bash\] pnpm test/);
  assert.match(notice, /job_output\(\{ job_id: "job-1", wait: true \}\)/);
  assert.doesNotMatch(notice, /mnemon-run-v1/);

  // Smart bypass after a timed-out job_output wait allows turn 2 to close cleanly.
  recordJobWaitTimedOut(ctx.agents, "parent-jobs", now);
  await stop(2);
  assert.equal(steered.length, 1);

  // Starting a fresh job invalidates the earlier timeout bypass; long-running job bypasses cleanly.
  jobs = [
    {
      id: "job-long",
      kind: "bash",
      label: "training",
      status: "running",
      startedAt: now - 700_000,
    },
  ];
  recordJobStarted(ctx.agents, "parent-jobs", now - 700_000);
  await stop(3);
  assert.equal(steered.length, 1);
});

test("turn-guard ignores unexecuted held admission jobs (native held flag and fallback registry)", async () => {
  const { markHeldJob, clearHeldJob } = await import("../presets/kagari/plugins/lib/held-jobs.js");
  const listeners = new Map();
  const steered = [];
  const now = Date.now();
  const parent = {
    id: "parent-held",
    steer(message) {
      steered.push(message);
    },
  };
  let jobs = [
    {
      id: "job-native-held",
      kind: "bash",
      label: "rm -r build",
      status: "running",
      held: true,
      startedAt: now,
    },
    { id: "job-fallback-held", kind: "bash", label: "find /", status: "running", startedAt: now },
  ];
  const jobsService = { list: () => jobs };
  markHeldJob(jobsService, "job-fallback-held");
  const ctx = {
    agents: { get: (id) => (id === parent.id ? parent : undefined) },
    subagents: { listChildren: async () => [] },
    get: (service) => (service === "jobs" ? jobsService : undefined),
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
    effect(run) {
      run();
      return () => {};
    },
  };
  apply(ctx, { graceMs: 0 });
  await listeners.get("agent/turn-stopping")({ agent: parent, turn: 1 });
  assert.equal(steered.length, 0, "unexecuted held jobs must not hold the turn open");

  // Once released (clearHeldJob), turn-guard guards it like any other live job.
  clearHeldJob(jobsService, "job-fallback-held");
  await listeners.get("agent/turn-stopping")({ agent: parent, turn: 2 });
  assert.equal(steered.length, 1, "a released job is guarded normally");
  assert.match(steered[0].content[0].text, /job-fallback-held/);
});
