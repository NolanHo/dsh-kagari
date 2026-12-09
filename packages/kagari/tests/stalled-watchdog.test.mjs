/**
 * `kagari-watchdog:stalled` — unified 3-phase turn monitor for Native DSH and
 * AgentPort children.
 *
 * - `llm-wait` and `tool:<name>`: never time-killed; emits non-lethal 10m
 *   parent check-in reminders with progress deltas and resets after parent
 *   inspection (`list_agents({ agent })` / `wait_agent`).
 * - `llm-stream`: auto-cancels after 3m of mid-stream freeze (for BOTH Native
 *   and AgentPort), appends a durable record, notifies parent, and escalates
 *   once after 1m if the turn failed to unwind.
 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { markChildChecked } from "../lib/plugins/lib/child-progress.js";
import { apply, inject, name } from "../lib/plugins/watchdog/stalled.js";

const NOW = 1_000_000_000;
const REMIND_MS = 600_000;
const STREAM_STALL_MS = 180_000;
const ESCALATE_MS = 60_000;
const RECORD = "plugin:kagari/turn-watchdog";
const SOURCE = "plugin:kagari-watchdog:stalled";
const CHILD_ID = "child-1";
const PARENT_ID = "parent";

function enableClock(t) {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  t.after(() => mock.timers.reset());
}

function textOf(message) {
  return message.content.map((block) => block.text).join("");
}

function harness(config, options = {}) {
  const handlers = new Map();
  const records = [];
  const cancels = [];
  const delivered = [];
  const rootRecords = [];
  const rootCancels = [];
  const parent = {
    id: PARENT_ID,
    status: "idle",
    followup(message) {
      delivered.push(["followup", message]);
    },
    inject(message) {
      delivered.push(["inject", message]);
    },
  };
  const fault = { cancel: false, append: false };
  const childId = options.childId ?? CHILD_ID;
  const child = {
    id: childId,
    status: options.started === true ? "running" : "idle",
    options: options.agentport === true ? { provider: "agentport", model: "gpt-6.1-sol" } : {},
    adapter: options.agentport === true ? { id: "codex" } : undefined,
    liveProgress: options.liveProgress,
    cancel(cause, cancelOptions) {
      cancels.push({ cause, options: cancelOptions });
      if (fault.cancel) throw new Error("cancel rejected by the host");
    },
    session: {
      id: childId,
      header: { id: childId, parentSession: PARENT_ID },
      append(type, data) {
        if (fault.append) throw new Error("session is closing");
        records.push({ type, data });
      },
    },
  };
  const root =
    options.rootId === undefined
      ? undefined
      : {
          id: options.rootId,
          status: "running",
          cancel(cause, cancelOptions) {
            rootCancels.push({ cause, options: cancelOptions });
          },
          session: {
            id: options.rootId,
            header: { id: options.rootId },
            append(type, data) {
              rootRecords.push({ type, data });
            },
          },
        };
  const agents = new Map([
    [PARENT_ID, parent],
    [childId, child],
    ...(root === undefined ? [] : [[root.id, root]]),
  ]);
  const ctx = {
    on(eventName, handler) {
      const list = handlers.get(eventName) ?? [];
      list.push(handler);
      handlers.set(eventName, list);
      return () =>
        handlers.set(
          eventName,
          list.filter((entry) => entry !== handler),
        );
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: {
      get(id) {
        return agents.get(id);
      },
      list() {
        return [...agents.values()];
      },
    },
  };
  const api = apply(ctx, { managedTimer: false, ...config });
  const fire = (eventName, ...args) => {
    for (const handler of handlers.get(eventName) ?? []) handler(...args);
  };
  const edge = (agent, status) => {
    agent.status = status;
    fire("agent/status", { agent, status });
  };
  return {
    ctx,
    api,
    parent,
    child,
    root,
    agents,
    records,
    cancels,
    delivered,
    rootRecords,
    rootCancels,
    fault,
    fire,
    edge,
  };
}

test("registers with expected name and agents injection", () => {
  assert.equal(name, "kagari-watchdog:stalled");
  assert.deepEqual(inject, ["agents"]);
});

test("llm-wait never time-kills Native or AgentPort children and sends a 10m parent check-in", async (t) => {
  enableClock(t);
  const liveSnap = {
    turn: 1,
    turnStartedAt: NOW,
    phase: "llm-wait",
    phaseStartedAt: NOW,
    lastActivityAt: NOW,
    textChars: 0,
    reasoningChars: 0,
    toolCallCount: 0,
    toolErrorCount: 0,
    eventCount: 0,
    recentTools: [],
    textTail: "",
    reasoningTail: "",
    lastNote: { message: "Reconnecting... 2/10", at: NOW + 120_000 },
  };
  const h = harness({}, { agentport: true, liveProgress: () => liveSnap });
  h.edge(h.child, "running");

  // Past 3m stream stall window: still in llm-wait -> MUST NOT cancel or remind.
  mock.timers.tick(STREAM_STALL_MS + 60_000);
  await h.api.check();
  assert.equal(h.cancels.length, 0);
  assert.equal(h.delivered.length, 0);

  // At 10m: sends non-lethal parent check-in notice, still zero cancels.
  mock.timers.tick(REMIND_MS - (STREAM_STALL_MS + 60_000));
  await h.api.check();
  assert.equal(h.cancels.length, 0, "llm-wait must never be time-killed");
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0][0], "followup");
  assert.equal(h.delivered[0][1].source.kind, SOURCE);
  const body = textOf(h.delivered[0][1]);
  assert.match(body, /not cancelled/);
  assert.match(body, /phase: llm-wait/);
  assert.match(body, /Reconnecting\.\.\. 2\/10/);
  assert.match(body, /list_agents\(\{ agent: "child-1" \}\)/);

  // Checking/inspecting resets the 10m clock.
  markChildChecked(h.ctx, PARENT_ID, CHILD_ID, Date.now());
  mock.timers.tick(REMIND_MS - 1_000);
  await h.api.check();
  assert.equal(h.delivered.length, 1);

  // Another full 10m later: repeats check-in reminder.
  mock.timers.tick(1_000);
  await h.api.check();
  assert.equal(h.delivered.length, 2);
  assert.equal(h.cancels.length, 0);
});

test("tool:<name> phase never time-kills and reminds parent at 10m", async (t) => {
  enableClock(t);
  const h = harness();
  h.edge(h.child, "running");
  h.fire("session/event", h.child.session, {
    type: "tool/call",
    data: { callId: "c1", name: "bash" },
  });

  mock.timers.tick(STREAM_STALL_MS + 30_000);
  await h.api.check();
  assert.equal(h.cancels.length, 0);
  assert.equal(h.delivered.length, 0);

  mock.timers.tick(REMIND_MS - (STREAM_STALL_MS + 30_000));
  await h.api.check();
  assert.equal(h.cancels.length, 0);
  assert.equal(h.delivered.length, 1);
  assert.match(textOf(h.delivered[0][1]), /phase: tool:bash/);
  assert.match(textOf(h.delivered[0][1]), /\+1 tool calls/);
});

test("llm-stream freeze past 3m cancels a Native child, records durable entry, and escalates if still open", async (t) => {
  enableClock(t);
  const h = harness();
  h.edge(h.child, "running");
  h.fire("agent/assistant-stream", {
    agent: h.child,
    frame: { sessionId: CHILD_ID, chunk: { type: "text-delta", text: "partial answer" } },
  });

  // Still under 3m: no cancel.
  mock.timers.tick(STREAM_STALL_MS - 1_000);
  await h.api.check();
  assert.equal(h.cancels.length, 0);

  // Reaches 3m with 0 chunks: cancels with keepInbox: true.
  mock.timers.tick(1_000);
  await h.api.check();
  assert.equal(h.cancels.length, 1);
  assert.deepEqual(h.cancels[0], { cause: { kind: "user" }, options: { keepInbox: true } });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].type, RECORD);
  assert.equal(h.records[0].data.action, "cancel-requested");
  assert.equal(h.records[0].data.phase, "llm-stream");
  assert.equal(h.delivered.length, 1);
  assert.match(textOf(h.delivered[0][1]), /froze mid-stream/);

  // 1m later with turn still open: escalates once.
  mock.timers.tick(ESCALATE_MS);
  await h.api.check();
  assert.equal(h.records.length, 2);
  assert.equal(h.records[1].data.action, "cancel-ineffective");
  assert.equal(h.delivered.length, 2);
  assert.match(textOf(h.delivered[1][1]), /Treat the child as lost/);

  // Does not repeat escalation.
  mock.timers.tick(ESCALATE_MS * 5);
  await h.api.check();
  assert.equal(h.delivered.length, 2);
});

test("llm-stream freeze past 3m also cancels an AgentPort child", async (t) => {
  enableClock(t);
  const streamStart = NOW + 5_000;
  const h = harness(
    {},
    {
      agentport: true,
      liveProgress: () => ({
        turn: 1,
        turnStartedAt: NOW,
        phase: "llm-stream",
        phaseStartedAt: streamStart,
        lastActivityAt: streamStart,
        lastActivityKind: "text",
        textChars: 42,
        reasoningChars: 0,
        toolCallCount: 0,
        toolErrorCount: 0,
        eventCount: 2,
        recentTools: [],
        textTail: "streaming...",
        reasoningTail: "",
      }),
    },
  );
  h.edge(h.child, "running");
  mock.timers.tick(5_000 + STREAM_STALL_MS);
  await h.api.check();
  assert.equal(h.cancels.length, 1);
  assert.equal(h.records[0].data.phase, "llm-stream");
});

test("never touches a parentless root turn and respects stallMs: 0 off-switch", async (t) => {
  enableClock(t);
  const h = harness({}, { rootId: "root-1" });
  h.fire("agent/assistant-stream", {
    agent: h.root,
    frame: { sessionId: "root-1", chunk: { type: "text-delta", text: "hi" } },
  });
  mock.timers.tick(REMIND_MS * 2);
  await h.api.check();
  assert.equal(h.rootCancels.length, 0);
  assert.equal(h.rootRecords.length, 0);

  const off = harness({ stallMs: 0 }, { started: true });
  mock.timers.tick(REMIND_MS * 2);
  await off.api.check();
  assert.equal(off.cancels.length, 0);
  assert.equal(off.delivered.length, 0);
});

test("survives cancel and session.append failures and delivers inject when parent is busy", async (t) => {
  enableClock(t);
  const h = harness();
  h.parent.status = "running";
  h.fault.cancel = true;
  h.fault.append = true;
  h.edge(h.child, "running");
  h.fire("agent/assistant-stream", {
    agent: h.child,
    frame: { sessionId: CHILD_ID, chunk: { type: "text-delta", text: "hi" } },
  });
  mock.timers.tick(STREAM_STALL_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0][0], "inject");
});

test("ignores mnemon-* background children so internal memory reviews never alert the parent", async (t) => {
  enableClock(t);
  const h = harness({}, { childId: "mnemon-run-v1-00000000-0000-4000-8000-000000000009" });
  h.edge(h.child, "running");
  mock.timers.tick(REMIND_MS * 2);
  await h.api.check();
  assert.equal(h.delivered.length, 0);
  assert.equal(h.cancels.length, 0);
});

test("W13 suppresses duplicate reminders while previous notice is unclaimed and grants a fresh window on claim", async (t) => {
  enableClock(t);
  const h = harness();
  h.parent.status = "running";
  h.edge(h.child, "running");

  // First 10m reminder injected while parent is busy.
  mock.timers.tick(REMIND_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0][0], "inject");
  const firstMsg = h.delivered[0][1];

  // Simulate 100 minutes (10 reminder windows) with parent never claiming inbox:
  // MUST stay at 1 notice total (never stack 10+ duplicates).
  for (let i = 0; i < 10; i += 1) {
    mock.timers.tick(REMIND_MS);
    await h.api.check();
  }
  assert.equal(h.delivered.length, 1);

  // Parent finally claims the notice -> unlocks suppression AND refreshes cooldown.
  h.fire("agent/inbox/claimed", { agent: h.parent, message: firstMsg, turn: 2 });

  // 15s later: must NOT immediately bounce back a second notice.
  mock.timers.tick(15_000);
  await h.api.check();
  assert.equal(h.delivered.length, 1);

  // Full 10m after claim -> sends 2nd reminder cleanly.
  mock.timers.tick(REMIND_MS - 15_000);
  await h.api.check();
  assert.equal(h.delivered.length, 2);
  const secondMsg = h.delivered[1][1];

  // Discarding a pending notice from inbox also unlocks suppression.
  h.fire("agent/inbox/discarded", { agent: h.parent, message: secondMsg });
  mock.timers.tick(REMIND_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 3);
});

test("coalesces many due children for one parent into a single bounded summary and caps per-parent cadence", async (t) => {
  enableClock(t);
  const h = harness();
  const children = [];
  for (let i = 1; i <= 15; i += 1) {
    const id = `worker-${String(i).padStart(2, "0")}`;
    const c = {
      id,
      status: "idle",
      options: {},
      session: { id, header: { id, parentSession: PARENT_ID }, append() {} },
    };
    h.agents.set(id, c);
    children.push(c);
    h.edge(c, "running");
  }

  // Spawn a 16th child 30s later so it crosses 10m shortly after the first batch.
  mock.timers.tick(30_000);
  const late = {
    id: "worker-16",
    status: "idle",
    options: {},
    session: {
      id: "worker-16",
      header: { id: "worker-16", parentSession: PARENT_ID },
      append() {},
    },
  };
  h.agents.set(late.id, late);
  h.edge(late, "running");

  mock.timers.tick(REMIND_MS - 30_000);
  await h.api.check();
  assert.equal(h.delivered.length, 1, "15 due children must coalesce into 1 notice");
  const first = h.delivered[0][1];
  assert.equal(first.source.summary, "kagari monitor: 15 children still running");
  const body = textOf(first);
  assert.match(body, /15 children are still running — not cancelled/);
  assert.match(body, /\.\.\. and 3 more running children/);

  // Parent claims the notice; 30s later worker-16 crosses 10m, but per-parent
  // cadence cap suppresses an immediate back-to-back wakeup storm.
  h.fire("agent/inbox/claimed", { agent: h.parent, message: first, turn: 1 });
  mock.timers.tick(30_000);
  await h.api.check();
  assert.equal(h.delivered.length, 1);

  // After a full 10m window from claim, all 16 children coalesce into 1 fresh notice.
  mock.timers.tick(REMIND_MS - 30_000);
  await h.api.check();
  assert.equal(h.delivered.length, 2);
  assert.equal(h.delivered[1][1].source.summary, "kagari monitor: 16 children still running");
});

test("deduplicates multi-preset mounts across Cordis traceable proxies and hands off leadership on dispose", async (t) => {
  enableClock(t);
  const origSym = Symbol.for("cordis.original");
  const scopeSym = Symbol("dsh.scope");
  const delivered = [];
  const parent = {
    id: PARENT_ID,
    status: "running",
    followup(m) {
      delivered.push(["followup", m]);
    },
    inject(m) {
      delivered.push(["inject", m]);
    },
  };
  const child = {
    id: "ptc-child-1",
    status: "idle",
    options: {},
    session: {
      id: "ptc-child-1",
      header: { id: "ptc-child-1", parentSession: PARENT_ID },
      append() {},
    },
  };
  const agentsMap = new Map([
    [PARENT_ID, parent],
    [child.id, child],
  ]);
  const rawAgents = {
    get: (id) => agentsMap.get(id),
    list: () => [...agentsMap.values()],
  };
  // Mimic real Cordis: every `.agents` getter read returns a fresh Proxy with `[cordis.original]`.
  const wrapAgents = () =>
    new Proxy(rawAgents, {
      get(target, prop, receiver) {
        if (prop === origSym) return target;
        return Reflect.get(target, prop, receiver);
      },
    });

  const makeScopedCtx = () => {
    const scopeKey = {};
    const handlers = new Map();
    const cleanups = [];
    const ctx = {
      [scopeSym]: scopeKey,
      get agents() {
        return wrapAgents();
      },
      on(eventName, fn) {
        const list = handlers.get(eventName) ?? [];
        list.push(fn);
        handlers.set(eventName, list);
        return () =>
          handlers.set(
            eventName,
            (handlers.get(eventName) ?? []).filter((entry) => entry !== fn),
          );
      },
      effect(run) {
        const off = run();
        if (typeof off === "function") cleanups.push(off);
        return () => {};
      },
    };
    return {
      ctx,
      fire(eventName, ...args) {
        for (const fn of Array.from(handlers.get(eventName) ?? [])) fn(...args);
      },
      dispose() {
        for (const fn of cleanups.splice(0)) fn();
      },
    };
  };

  const preset1 = makeScopedCtx();
  const preset2 = makeScopedCtx();
  assert.notEqual(preset1.ctx.agents, preset1.ctx.agents, "proxy must allocate fresh identity");

  const api1 = apply(preset1.ctx, { managedTimer: false });
  const api2 = apply(preset2.ctx, { managedTimer: false });

  // Child runs in preset2's scope (`kagari-ptc`).
  child.status = "running";
  preset2.fire("agent/status", { agent: child, status: "running" });

  mock.timers.tick(REMIND_MS);
  await api1.check();
  await api2.check();
  assert.equal(delivered.length, 1, "only the host leader must emit the notice");

  // Parent claims the notice in preset2's scope; preset1 then disposes and hands leadership to preset2.
  preset2.fire("agent/inbox/claimed", { agent: parent, message: delivered[0][1], turn: 1 });
  preset1.dispose();

  mock.timers.tick(REMIND_MS);
  await api2.check();
  assert.equal(delivered.length, 2, "second mount must take over leadership after leader disposes");
  preset2.dispose();
});

test("never reports running 0s when liveChildProgress synthesizes a fresh empty snapshot", async (t) => {
  enableClock(t);
  const h = harness(
    {},
    {
      agentport: true,
      liveProgress: () => ({
        turn: 1,
        turnStartedAt: Date.now(),
        phase: "llm-wait",
        phaseStartedAt: Date.now(),
        lastActivityAt: Date.now(),
        textChars: 0,
        reasoningChars: 0,
        toolCallCount: 0,
        toolErrorCount: 0,
        eventCount: 0,
        recentTools: [],
        textTail: "",
        reasoningTail: "",
      }),
    },
  );
  h.edge(h.child, "running");

  mock.timers.tick(REMIND_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 1);
  assert.equal(
    h.delivered[0][1].source.summary,
    "kagari monitor: child-1 running 10m 0s (llm-wait)",
  );
  assert.match(textOf(h.delivered[0][1]), /still running after 10m 0s/);
  assert.match(textOf(h.delivered[0][1]), /last activity 10m 0s ago/);
});

test("active-child awareness suppresses routine 10m reminders while child has recent activity", async (t) => {
  enableClock(t);
  const h = harness();
  h.parent.status = "idle";
  h.edge(h.child, "running");

  // Child emits tool activity every 2m for 24m while parent is idle:
  // must NEVER wake an idle parent for an actively progressing child.
  for (let i = 0; i < 12; i += 1) {
    mock.timers.tick(120_000);
    h.fire("session/event", h.child.session, {
      type: "tool/call",
      data: { callId: `c-${i}`, name: "bash" },
    });
    await h.api.check();
  }
  assert.equal(h.delivered.length, 0, "idle parent must not be woken for an active child");

  // While parent is running, active child is still suppressed at < 3x remindEveryMs,
  // and gets a 3x check-in at 30m.
  h.parent.status = "running";
  for (let i = 0; i < 3; i += 1) {
    mock.timers.tick(120_000);
    h.fire("session/event", h.child.session, {
      type: "tool/call",
      data: { callId: `r-${i}`, name: "bash" },
    });
    await h.api.check();
  }
  assert.equal(h.delivered.length, 1, "running parent receives a 3x active-child check-in");
  assert.equal(h.delivered[0][0], "inject");
});

test("agent/disposed cleans up parent pendingReminderByParent and lastRemindedAtByParent", async (t) => {
  enableClock(t);
  const h = harness();
  h.parent.status = "running";
  h.edge(h.child, "running");

  mock.timers.tick(REMIND_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 1);

  // Dispose parent via DSH `agent/disposed` event (not `agent/status`).
  h.fire("agent/disposed", { agent: h.parent });

  // A new child turn under the same parent id is not blocked by leaked W13 state or cooldown.
  const child2 = {
    id: "child-2",
    status: "idle",
    options: {},
    session: { id: "child-2", header: { id: "child-2", parentSession: PARENT_ID }, append() {} },
  };
  h.agents.set("child-2", child2);
  h.edge(child2, "running");
  mock.timers.tick(REMIND_MS);
  await h.api.check();
  assert.equal(h.delivered.length, 2, "disposal must clear leaked parent reminder state");
});
