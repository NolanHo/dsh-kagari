import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  normalizeRefs,
  resolveTimeout,
  apply,
} from "../lib/plugins/agent-wait/index.js";

const parent = { id: "parent-1" };
const exec = () => ({ agent: parent, signal: new AbortController().signal });

const childEntry = (id, parentId = parent.id, depth = 1) => ({ id, parentId, depth });

/**
 * Context stub: one durable log per child id, a name table, and an optional
 * live-Agent status per child.
 */
function harness({
  children = [],
  names = {},
  logs = {},
  running = new Set(),
  teamTasks = [],
} = {}) {
  const tools = new Map();
  const listeners = new Map();
  let openCalls = 0;
  const ctx = {
    get(key) {
      if (key === "agentTeams" && teamTasks.length > 0) {
        return {
          isEnabled: () => true,
          listTasks: () => teamTasks,
        };
      }
      return undefined;
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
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
      async resolveName(_caller, ref) {
        return names[ref];
      },
    },
    agents: {
      get(id) {
        return running.has(id) ? { status: "running" } : undefined;
      },
    },
    sessionPersistence: {
      async open(id) {
        openCalls += 1;
        const events = logs[id];
        if (events === undefined) throw new Error(`no session ${id}`);
        return {
          inheritedEventCount: 0,
          read: async () => ({ events }),
          dispose() {},
        };
      },
    },
  };
  apply(ctx);
  return {
    ctx,
    openCalls: () => openCalls,
    tool: tools.get("wait_agent"),
    fire(name, info) {
      if (name === "subagent/start" && info?.id !== undefined) running.add(info.id);
      if (name === "subagent/end" && info?.id !== undefined) running.delete(info.id);
      for (const handler of listeners.get(name) ?? []) handler(info);
    },
  };
}

const endEvent = (turn = 1) => ({
  type: "turn/end",
  seq: turn * 10,
  data: { turn, reason: { kind: "completed" } },
});

test("the blocking window accepts 10s–10m and refuses out-of-range values", () => {
  assert.equal(MIN_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_TIMEOUT_MS, 300_000);
  assert.equal(MAX_TIMEOUT_MS, 600_000);
  assert.equal(resolveTimeout(undefined), DEFAULT_TIMEOUT_MS);
  assert.equal(resolveTimeout(10_000), 10_000);
  assert.equal(resolveTimeout(300_000), 300_000);
  assert.equal(resolveTimeout(600_000), 600_000);
  assert.throws(() => resolveTimeout(1_000), /below the 10000ms floor/);
  assert.throws(() => resolveTimeout(900_000), /exceeds the 600000ms cap/);
  assert.throws(() => resolveTimeout("30000"), /must be an integer/);
});

test("references are deduped in input order and tolerate one string", () => {
  assert.deepEqual(normalizeRefs("a"), ["a"]);
  assert.deepEqual(normalizeRefs(["b", "a", "b", " "]), ["b", "a"]);
  assert.deepEqual(normalizeRefs(undefined), []);
});

test("a settlement reports status only, never the child's text", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  const pending = h.tool.execute({ agent: "child-1" }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  h.fire("subagent/end", { id: "child-1", runId: "r1", stopReason: "completed", local: true });
  const out = await pending;
  assert.equal(out.timedOut, false);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].state, "done");
  assert.equal(out.results[0].stopReason, "completed");
  assert.equal("output" in out.results[0], false);
});

test("the call returns as soon as one of several targets is ready", async () => {
  const h = harness({
    children: [childEntry("child-1"), childEntry("child-2")],
    logs: { "child-1": [endEvent()], "child-2": [endEvent()] },
    running: new Set(["child-1", "child-2"]),
  });
  const pending = h.tool.execute({ agent: ["child-1", "child-2"] }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  h.fire("subagent/end", { id: "child-2", runId: "r1", stopReason: "max-tokens", local: true });
  const out = await pending;
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].id, "child-2");
  assert.equal(out.results[0].state, "done");
  assert.equal(out.results[0].stopReason, "max-tokens");
});

test("a child that already finished reports ended_earlier", async () => {
  const h = harness({ children: [childEntry("child-1")], logs: { "child-1": [endEvent()] } });
  const out = await h.tool.execute({ agent: ["child-1"] }, exec());
  assert.equal(out.timedOut, false);
  assert.equal(out.results[0].state, "ended_earlier");
});

test("queued input after the last turn end keeps the wait open", async () => {
  const splice = {
    type: "agent/inbox/spliced",
    seq: 20,
    data: { target: "next-turn", inserted: [{}], removedCount: 0 },
  };
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent(), splice] },
    running: new Set(["child-1"]),
  });
  const controller = new AbortController();
  const pending = h.tool.execute(
    { agent: ["child-1"] },
    { agent: parent, signal: controller.signal },
  );
  pending.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  h.fire("subagent/end", { id: "child-1", runId: "r1", stopReason: "completed", local: true });
  // A settlement whose log still shows queued input owes another turn, so the
  // wait stays open instead of returning a done line.
  const early = await Promise.race([
    pending.then(() => "settled"),
    new Promise((resolve) => setTimeout(() => resolve("still-waiting"), 120)),
  ]);
  assert.equal(early, "still-waiting");
  controller.abort(new Error("test finished"));
  await assert.rejects(pending);
});

test("an unreadable child reports unconfirmed instead of success", async () => {
  const h = harness({ children: [childEntry("child-1")] });
  const out = await h.tool.execute({ agent: ["child-1"] }, exec());
  assert.equal(out.results[0].state, "unconfirmed");
});

test("an unknown reference fails before waiting and lists live direct children and stringified-array diagnostics", async () => {
  const h = harness({
    children: [{ ...childEntry("child-1"), name: "reviewer" }, childEntry("child-2")],
  });
  await assert.rejects(
    () => h.tool.execute({ agent: ["child-9"] }, exec()),
    /not a direct child of this agent \(direct children: reviewer \(child-1\), child-2/,
  );
  await assert.rejects(
    () => h.tool.execute({ agent: '["child-1", "child-2"]' }, exec()),
    /JSON-stringified array.*direct children: reviewer \(child-1\), child-2|direct children: reviewer \(child-1\), child-2.*JSON-stringified array/,
  );
});

test("a name resolves to the durable id and the result echoes the reference", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    names: { reviewer: "child-1" },
    logs: { "child-1": [endEvent()] },
  });
  const out = await h.tool.execute({ agent: "reviewer" }, exec());
  assert.equal(out.results[0].id, "child-1");
  assert.equal(out.results[0].ref, "reviewer");
  assert.equal(out.results[0].state, "ended_earlier");
});

test("an end from an older activation does not satisfy a newer start", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  h.fire("subagent/end", { id: "child-1", runId: "r1", stopReason: "completed", local: true });
  h.fire("subagent/start", { id: "child-1", runId: "r2" });
  const pending = h.tool.execute({ agent: ["child-1"] }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  h.fire("subagent/end", { id: "child-1", runId: "r2", stopReason: "completed", local: true });
  const out = await pending;
  assert.equal(out.results[0].state, "done");
});

test("a parent with no calling agent is rejected", async () => {
  const h = harness({ children: [childEntry("child-1")] });
  await assert.rejects(
    () => h.tool.execute({ agent: ["child-1"] }, { agent: undefined, signal: undefined }),
    /requires a calling agent/,
  );
});

test("the call card lists refs instead of dumping the raw arguments", async () => {
  const h = harness();
  const card = h.tool.presentCall({ agent: ["id-1", "id-2"], timeout_ms: 600_000 });
  assert.equal(card.card, "generic");
  assert.equal(card.title, "Wait for 2 children (10m cap)");
  assert.equal(card.content[0].text, "id-1\nid-2");

  const single = h.tool.presentCall({ agent: "agent-4" });
  assert.equal(single.title, "Wait for agent-4 (5m cap)", "below the floor reports the floor");
});

test("a failed child reports why, not just that it failed", async () => {
  // The settlement notice says only "failed before it finished"; the reason
  // lives in the child's own log. Without it the parent can only guess whether
  // to retry, escalate, or fix something.
  const failure = {
    type: "turn/end",
    seq: 10,
    data: {
      turn: 1,
      reason: {
        kind: "error",
        error: { message: "agentport: mint-alpha: Upstream access forbidden (502)", code: "X" },
      },
    },
  };
  const h = harness({ children: [childEntry("child-1")], logs: { "child-1": [failure] } });
  h.fire("subagent/start", { id: "child-1", runId: "run-1" });
  h.fire("subagent/end", { id: "child-1", runId: "run-1", stopReason: "error", local: false });
  const out = await h.tool.execute({ agent: "child-1" }, exec());
  assert.equal(out.results[0].state, "done");
  assert.equal(out.results[0].stopReason, "error");
  assert.match(out.results[0].detail, /mint-alpha: Upstream access forbidden/);
  const rendered = h.tool.output.render({}, out)[0].text;
  assert.match(rendered, /\(error\) — .*mint-alpha/);
});

test("a completed child carries no reason line", async () => {
  const h = harness({ children: [childEntry("child-1")], logs: { "child-1": [endEvent()] } });
  h.fire("subagent/start", { id: "child-1", runId: "run-1" });
  h.fire("subagent/end", { id: "child-1", runId: "run-1", stopReason: "completed", local: false });
  const out = await h.tool.execute({ agent: "child-1" }, exec());
  assert.equal(out.results[0].detail, undefined);
});

test("an abort says who stopped it", async () => {
  const aborted = {
    type: "turn/end",
    seq: 10,
    data: { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } },
  };
  const h = harness({ children: [childEntry("child-1")], logs: { "child-1": [aborted] } });
  h.fire("subagent/start", { id: "child-1", runId: "run-1" });
  h.fire("subagent/end", { id: "child-1", runId: "run-1", stopReason: "aborted", local: false });
  const out = await h.tool.execute({ agent: "child-1" }, exec());
  assert.equal(out.results[0].detail, "aborted: user");
});

test("returns every target that is already ready in a single call", async () => {
  const h = harness({
    children: [childEntry("child-1"), childEntry("child-2"), childEntry("child-3")],
    logs: { "child-1": [endEvent()], "child-2": [endEvent()], "child-3": [endEvent()] },
    running: new Set(["child-3"]),
  });
  const out = await h.tool.execute({ agent: ["child-1", "child-2", "child-3"] }, exec());
  assert.equal(out.timedOut, false);
  assert.deepEqual(
    out.results.map((entry) => entry.id),
    ["child-1", "child-2"],
  );
});

test("wakes immediately when a next-step message arrives in the parent's inbox", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  const pending = h.tool.execute({ agent: ["child-1"] }, exec());
  await new Promise((resolve) => setImmediate(resolve));
  // next-turn input must not wake an active wait.
  h.fire("agent/inbox/inserted", { agent: parent, target: "next-turn" });
  const stillWaiting = await Promise.race([
    pending.then(() => "woke"),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 30)),
  ]);
  assert.equal(stillWaiting, "waiting");
  // next-step input (for example a child's QUESTION: via send_message) wakes immediately.
  h.fire("agent/inbox/inserted", { agent: parent, target: "next-step" });
  const out = await pending;
  assert.equal(out.timedOut, false);
  assert.equal(out.inboxArrived, true);
  assert.match(h.tool.output.render({}, out)[0].text, /new inbox message arrived/);
});

test("wait_agent converts structured non-Error abort reasons into readable AbortError", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  const ac = new AbortController();
  const pending = h.tool.execute({ agent: "child-1" }, { ...exec(), signal: ac.signal });
  await new Promise((resolve) => setImmediate(resolve));
  ac.abort({ kind: "user-abort" });
  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, "AbortError");
    assert.match(err.message, /user-abort/);
    assert.doesNotMatch(err.message, /\[object Object\]/);
    return true;
  });
});

test("does not open session logs while waiting on a live running local child", async () => {
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  const pending = h.tool.execute({ agent: ["child-1"] }, exec());
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.openCalls(), 0, "live running child must short-circuit without disk reads");
  h.fire("subagent/end", { id: "child-1", runId: "r1", stopReason: "completed", local: true });
  await pending;
  assert.equal(h.openCalls(), 1);
});

test("adds an in_progress Team task hint when a bound child fails", async () => {
  const failure = {
    type: "turn/end",
    seq: 10,
    data: { turn: 1, reason: { kind: "error", error: { message: "boom" } } },
  };
  const h = harness({
    children: [childEntry("child-1")],
    logs: { "child-1": [failure] },
    teamTasks: [{ id: "task-7", ownerId: "child-1", status: "in_progress" }],
  });
  h.fire("subagent/start", { id: "child-1", runId: "run-1" });
  h.fire("subagent/end", { id: "child-1", runId: "run-1", stopReason: "error", local: true });
  const out = await h.tool.execute({ agent: "child-1" }, exec());
  assert.match(out.results[0].detail, /boom/);
  assert.match(out.results[0].detail, /Team task task-7 still in_progress — release or retry/);
});

test("agent/inbox/inserted checks recipient.inbox.nextStep without target and ignores watchdog notices", async () => {
  const nextStep = [];
  const nextTurn = [];
  const liveParent = {
    id: "parent-inbox",
    inbox: { nextStep, nextTurn },
  };
  const h = harness({
    children: [childEntry("child-1", liveParent.id)],
    logs: { "child-1": [endEvent()] },
    running: new Set(["child-1"]),
  });
  const pending = h.tool.execute(
    { agent: ["child-1"] },
    { agent: liveParent, signal: new AbortController().signal },
  );
  await new Promise((resolve) => setImmediate(resolve));

  // 1. nextTurn message with real DSH payload (no `target` field) must NOT wake wait_agent.
  const turnMsg = { id: "m-turn", source: { kind: "user" } };
  nextTurn.push(turnMsg);
  h.fire("agent/inbox/inserted", { agent: liveParent, message: turnMsg });

  // 2. Watchdog notices in nextStep must NOT prematurely abort wait_agent.
  const wdJob = { id: "m-wd-job", source: { kind: "plugin:kagari-watchdog:job" } };
  nextStep.push(wdJob);
  h.fire("agent/inbox/inserted", { agent: liveParent, message: wdJob });
  const wdStalled = { id: "m-wd-stalled", source: { kind: "plugin:kagari-watchdog:stalled" } };
  nextStep.push(wdStalled);
  h.fire("agent/inbox/inserted", { agent: liveParent, message: wdStalled });

  const stillWaiting = await Promise.race([
    pending.then(() => "woke"),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), 35)),
  ]);
  assert.equal(stillWaiting, "waiting");

  // 3. Real nextStep message (e.g. child send_message / user steer) wakes wait_agent immediately.
  const steerMsg = { id: "m-steer", source: { kind: "user" } };
  nextStep.push(steerMsg);
  h.fire("agent/inbox/inserted", { agent: liveParent, message: steerMsg });
  const out = await pending;
  assert.equal(out.inboxArrived, true);
  assert.equal(out.timedOut, false);
});

test("subagent/start records parentSessionId and wait_agent resolves durable session/title names", async () => {
  const { getChildStartedAt, getLastSpawnAt } =
    await import("../lib/plugins/lib/turn-wait-state.js");
  const h = harness({
    children: [childEntry("child-titled")],
    logs: {
      "child-titled": [{ type: "session/title", data: { title: "审查助手" } }, endEvent()],
    },
  });
  h.fire("subagent/start", { id: "child-titled", parentSessionId: parent.id, runId: "r-ps" });
  assert.equal(typeof getChildStartedAt(h.ctx.agents, "child-titled"), "number");
  assert.equal(typeof getLastSpawnAt(h.ctx.agents, parent.id), "number");

  h.fire("subagent/end", {
    id: "child-titled",
    runId: "r-ps",
    stopReason: "completed",
    local: true,
  });
  const out = await h.tool.execute({ agent: "审查助手" }, exec());
  assert.equal(out.results[0].id, "child-titled");
  assert.equal(out.results[0].ref, "审查助手");
  assert.equal(out.results[0].state, "done");
});

test("registers wait_agent with betterPtc synchronously via ctx.get and disposes on unload", () => {
  const registered = [];
  let disposed = 0;
  const cleanups = [];
  apply({
    get(key) {
      if (key === "betterPtc") {
        return {
          register(toolName) {
            registered.push(toolName);
            return () => {
              disposed += 1;
            };
          },
        };
      }
      return undefined;
    },
    tools: { register() {} },
    on: () => () => {},
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => {};
    },
    subagents: { listDescendants: async () => [], resolveName: async () => undefined },
    agents: { get: () => undefined },
    sessionPersistence: {
      open: async () => {
        throw new Error("unused");
      },
    },
  });
  assert.deepEqual(registered, ["wait_agent"]);
  assert.equal(disposed, 0);
  for (const fn of cleanups) fn();
  assert.equal(disposed, 1);
});

test("registers wait_agent reactively via ctx.inject when betterPtc mounts later and disposes on unload", () => {
  const registered = [];
  let disposed = 0;
  const pendingInjects = [];
  const scopeCleanups = [];
  apply({
    get: () => undefined,
    inject(deps, callback) {
      pendingInjects.push({ deps, callback });
    },
    tools: { register() {} },
    on: () => () => {},
    effect(run) {
      run();
      return () => {};
    },
    subagents: { listDescendants: async () => [], resolveName: async () => undefined },
    agents: { get: () => undefined },
    sessionPersistence: {
      open: async () => {
        throw new Error("unused");
      },
    },
  });

  // Plugin mounted cleanly before betterPtc became available.
  assert.equal(registered.length, 0);
  assert.equal(pendingInjects.length, 1);
  assert.deepEqual(pendingInjects[0].deps, ["betterPtc"]);

  // Simulate dsh-better-ptc mounting later.
  pendingInjects[0].callback({
    betterPtc: {
      register(toolName) {
        registered.push(toolName);
        return () => {
          disposed += 1;
        };
      },
    },
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") scopeCleanups.push(cleanup);
      return () => {};
    },
  });
  assert.deepEqual(registered, ["wait_agent"]);
  assert.equal(disposed, 0);

  for (const fn of scopeCleanups) fn();
  assert.equal(disposed, 1);
});

test("mounts cleanly without errors when betterPtc is absent", () => {
  const tools = new Map();
  apply({
    get: () => undefined,
    inject() {
      // Never invokes callback when betterPtc is absent.
    },
    tools: { register: (def) => tools.set(def.name, def) },
    on: () => () => {},
    effect(run) {
      run();
      return () => {};
    },
    subagents: { listDescendants: async () => [], resolveName: async () => undefined },
    agents: { get: () => undefined },
    sessionPersistence: {
      open: async () => {
        throw new Error("unused");
      },
    },
  });
  assert.ok(tools.has("wait_agent"));
});
