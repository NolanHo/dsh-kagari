import assert from "node:assert/strict";
import test from "node:test";
import {
  attachChildProgress,
  inspectLiveChild,
  lastChildCheckedAt,
  liveChildProgress,
  markChildChecked,
} from "../lib/plugins/lib/child-progress.js";

function makeRig() {
  const scopeSym = Symbol("dsh.scope");
  const presetKey = {};
  const hooks = new Map();
  const agentsMap = new Map();
  const agents = {
    list: () => [...agentsMap.values()],
    get: (id) => agentsMap.get(id),
  };

  function addAgent(id, { parentSession, status = "idle", liveProgress } = {}) {
    const agent = {
      id,
      status,
      session: {
        id,
        header: parentSession === undefined ? {} : { parentSession },
      },
      ...(liveProgress === undefined ? {} : { liveProgress }),
    };
    agentsMap.set(id, agent);
    return agent;
  }

  function makePluginCtx(scope = presetKey) {
    const disposers = [];
    const ctx = {
      [scopeSym]: scope,
      agents,
      effect(fn) {
        const off = fn();
        if (typeof off === "function") disposers.push(off);
      },
      on(event, listener) {
        if (!hooks.has(event)) hooks.set(event, []);
        hooks.get(event).push(listener);
        return () => {
          const list = hooks.get(event);
          if (list === undefined) return;
          const idx = list.indexOf(listener);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      dispose() {
        while (disposers.length > 0) disposers.pop()();
      },
    };
    return ctx;
  }

  function fire(event, ...args) {
    for (const fn of Array.from(hooks.get(event) ?? [])) fn(...args);
  }

  function listenerCount(event) {
    return hooks.get(event)?.length ?? 0;
  }

  return { addAgent, makePluginCtx, fire, listenerCount };
}

test("deduplicates sibling plugin listeners per Cordis scope and avoids 3x counter inflation", () => {
  const rig = makeRig();
  const child = rig.addAgent("child-1", { parentSession: "root-1", status: "running" });

  // Simulate control + turn-guard + watchdog:stalled inside the same preset scope.
  const c1 = rig.makePluginCtx();
  const c2 = rig.makePluginCtx();
  const c3 = rig.makePluginCtx();
  attachChildProgress(c1);
  attachChildProgress(c2);
  attachChildProgress(c3);

  assert.equal(rig.listenerCount("agent/status"), 1);
  assert.equal(rig.listenerCount("session/event"), 1);
  assert.equal(rig.listenerCount("agent/assistant-stream"), 1);

  rig.fire("agent/assistant-stream", {
    agent: child,
    frame: { sessionId: child.id, chunk: { type: "text-delta", text: "hello " } },
  });
  rig.fire("agent/assistant-stream", {
    agent: child,
    frame: { sessionId: child.id, chunk: { type: "text-delta", text: "world" } },
  });

  const snap = liveChildProgress(c1, child.id);
  assert.equal(snap.textChars, 11, "textChars must be counted exactly once, not 3x");
  assert.equal(snap.eventCount, 2);
  assert.equal(snap.textTail, "hello world");

  // Disposing first owner hands off seamlessly to surviving sibling without losing events.
  c1.dispose();
  assert.equal(rig.listenerCount("agent/assistant-stream"), 1);
  rig.fire("agent/assistant-stream", {
    agent: child,
    frame: { sessionId: child.id, chunk: { type: "text-delta", text: "!" } },
  });
  assert.equal(liveChildProgress(c2, child.id).textTail, "hello world!");

  // Disposing all siblings tears down every listener cleanly.
  c2.dispose();
  c3.dispose();
  assert.equal(rig.listenerCount("agent/status"), 0);
  assert.equal(rig.listenerCount("session/event"), 0);
  assert.equal(rig.listenerCount("agent/assistant-stream"), 0);
});

test("attaches agent/assistant-stream lazily only while native children run and skips AgentPort children", () => {
  const rig = makeRig();
  const ctx = rig.makePluginCtx();
  attachChildProgress(ctx);

  // Zero stream listeners when no native children are active.
  assert.equal(rig.listenerCount("agent/assistant-stream"), 0);

  // Root agent running does not attach stream listener.
  const root = rig.addAgent("root-1", { status: "running" });
  rig.fire("agent/status", { agent: root, status: "running" });
  assert.equal(rig.listenerCount("agent/assistant-stream"), 0);

  // AgentPort child (with own liveProgress) does not attach stream listener.
  const extChild = rig.addAgent("codex-1", {
    parentSession: "root-1",
    status: "running",
    liveProgress: () => ({
      turnStartedAt: 1,
      phase: "llm-stream",
      phaseStartedAt: 1,
      lastActivityAt: 2,
      textChars: 5,
      reasoningChars: 0,
      toolCallCount: 0,
      toolErrorCount: 0,
      eventCount: 1,
      recentTools: [],
      textTail: "codex",
      reasoningTail: "",
    }),
  });
  rig.fire("agent/status", { agent: extChild, status: "running" });
  assert.equal(rig.listenerCount("agent/assistant-stream"), 0);

  // Native child running attaches exactly 1 stream listener; going idle detaches it.
  const nativeChild = rig.addAgent("native-1", { parentSession: "root-1", status: "running" });
  rig.fire("agent/status", { agent: nativeChild, status: "running" });
  assert.equal(rig.listenerCount("agent/assistant-stream"), 1);

  nativeChild.status = "idle";
  rig.fire("agent/status", { agent: nativeChild, status: "idle" });
  assert.equal(rig.listenerCount("agent/assistant-stream"), 0);
});

test("zero-copy TailBuffer preserves exact tail and incremental deltas under 21-child concurrent streaming", () => {
  const rig = makeRig();
  const children = [];
  for (let i = 0; i < 21; i += 1) {
    children.push(rig.addAgent(`u${i}-report`, { parentSession: "root-docs", status: "running" }));
  }
  const c1 = rig.makePluginCtx();
  const c2 = rig.makePluginCtx();
  const c3 = rig.makePluginCtx();
  attachChildProgress(c1);
  attachChildProgress(c2);
  attachChildProgress(c3);

  assert.equal(rig.listenerCount("agent/assistant-stream"), 1);

  const chunksPerChild = 1_500;
  let expectedLastChild0 = "";
  for (let step = 0; step < chunksPerChild; step += 1) {
    for (let i = 0; i < children.length; i += 1) {
      const piece = `[${i}:${step}] `;
      if (i === 0) expectedLastChild0 += piece;
      rig.fire("agent/assistant-stream", {
        agent: children[i],
        frame: { sessionId: children[i].id, chunk: { type: "text-delta", text: piece } },
      });
    }
  }

  const snap0 = liveChildProgress(c1, "u0-report");
  assert.equal(snap0.textChars, expectedLastChild0.length);
  assert.equal(snap0.textTail, expectedLastChild0.slice(-4_000));
  assert.equal(snap0.eventCount, chunksPerChild);

  const first = inspectLiveChild(c1, "root-docs", "u0-report");
  assert.equal(first.delta.textChars, expectedLastChild0.length);

  // Follow-up chunk after watermark reports exact incremental delta.
  rig.fire("agent/assistant-stream", {
    agent: children[0],
    frame: { sessionId: "u0-report", chunk: { type: "text-delta", text: "FINAL_LINE" } },
  });
  const second = inspectLiveChild(c1, "root-docs", "u0-report");
  assert.equal(second.delta.textChars, 10);
  assert.equal(second.newText, "FINAL_LINE");
});

test("unwraps Cordis traceable ctx.agents proxies so store, listeners, and check timestamps persist", () => {
  const origSym = Symbol.for("cordis.original");
  const scopeSym = Symbol("dsh.scope");
  const presetKey = {};
  const hooks = new Map();
  const agentsMap = new Map();
  const rawAgents = {
    list: () => [...agentsMap.values()],
    get: (id) => agentsMap.get(id),
  };
  const wrapAgents = () =>
    new Proxy(rawAgents, {
      get(target, prop, receiver) {
        if (prop === origSym) return target;
        return Reflect.get(target, prop, receiver);
      },
    });
  const makeCtx = () => ({
    [scopeSym]: presetKey,
    get agents() {
      return wrapAgents();
    },
    on(event, fn) {
      let set = hooks.get(event);
      if (set === undefined) {
        set = new Set();
        hooks.set(event, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    effect(run) {
      run();
      return () => {};
    },
  });

  const c1 = makeCtx();
  const c2 = makeCtx();
  assert.notEqual(c1.agents, c1.agents, "each Cordis service read yields a new Proxy");

  attachChildProgress(c1);
  attachChildProgress(c2);
  assert.equal(hooks.get("agent/status")?.size ?? 0, 1);

  const child = {
    id: "proxy-child",
    status: "running",
    session: { id: "proxy-child", header: { parentSession: "root" } },
  };
  agentsMap.set(child.id, child);
  for (const fn of Array.from(hooks.get("agent/status") ?? [])) {
    fn({ agent: child, status: "running" });
  }
  assert.equal(hooks.get("agent/assistant-stream")?.size ?? 0, 1);

  for (const fn of Array.from(hooks.get("agent/assistant-stream") ?? [])) {
    fn({
      agent: child,
      frame: { sessionId: "proxy-child", chunk: { type: "text-delta", text: "hello" } },
    });
  }

  const snap = liveChildProgress(c2, "proxy-child");
  assert.ok(snap);
  assert.equal(snap.phase, "llm-stream");
  assert.equal(snap.textChars, 5);
  assert.equal(snap.textTail, "hello");

  markChildChecked(c1, "root", "proxy-child", 123_456);
  assert.equal(lastChildCheckedAt(c2, "root", "proxy-child"), 123_456);
});

test("tool/result resolves DSH msg.toolCallId and msg.source.callId to transition phase back to llm-wait", () => {
  const rig = makeRig();
  const child = rig.addAgent("native-tools", { parentSession: "root-1", status: "running" });
  const ctx = rig.makePluginCtx();
  attachChildProgress(ctx);

  // 1. DSH ToolMessage with `toolCallId`.
  rig.fire("session/event", child.session, {
    type: "tool/call",
    data: { callId: "call-1", name: "bash" },
  });
  assert.equal(liveChildProgress(ctx, child.id).phase, "tool:bash");

  rig.fire("session/event", child.session, {
    type: "tool/result",
    data: {
      message: {
        role: "tool",
        toolCallId: "call-1",
        isError: false,
        content: [{ type: "text", text: "ok" }],
      },
    },
  });
  let snap = liveChildProgress(ctx, child.id);
  assert.equal(snap.phase, "llm-wait");
  assert.equal(snap.recentTools[0].status, "ok");

  // 2. DSH ToolMessage with `source.callId` and `isError: true`.
  rig.fire("session/event", child.session, {
    type: "tool/call",
    data: { callId: "call-2", name: "edit" },
  });
  assert.equal(liveChildProgress(ctx, child.id).phase, "tool:edit");

  rig.fire("session/event", child.session, {
    type: "tool/result",
    data: {
      message: {
        role: "tool",
        source: { kind: "tool", callId: "call-2" },
        isError: true,
        content: [{ type: "text", text: "failed" }],
      },
    },
  });
  snap = liveChildProgress(ctx, child.id);
  assert.equal(snap.phase, "llm-wait");
  assert.equal(snap.recentTools[1].status, "error");
  assert.equal(snap.toolErrorCount, 1);
});
