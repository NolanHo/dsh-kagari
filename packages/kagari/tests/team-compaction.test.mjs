import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  inject,
  name,
  teamContextText,
  withTeamContext,
} from "../lib/plugins/team-compaction/index.js";

const agent = { id: "root-1" };
const input = {
  messages: [{ role: "user", content: [{ type: "text", text: "conversation" }] }],
};

function harness({ enabled = true, tasks = [] } = {}) {
  const calls = [];
  const original = async (value) => {
    calls.push(value);
    return { summary: [] };
  };
  const engine = { summarize: original };
  let cleanup;
  const ctx = {
    compaction: engine,
    effect(run) {
      cleanup = run();
      return cleanup;
    },
    get(service) {
      if (service !== "agentTeams") return undefined;
      return {
        isEnabled() {
          return enabled;
        },
        listTasks() {
          return tasks;
        },
      };
    },
  };
  apply(ctx);
  return { engine, original, calls, cleanup };
}

test("wraps the compaction engine and appends active Team tasks", async () => {
  const h = harness({
    tasks: [
      {
        id: "task-1",
        revision: 3,
        status: "in_progress",
        ownerName: "worker",
        subject: "implement\ncheckpoint export",
        blockedBy: [],
        writeScopes: ["src/checkpoint"],
        ready: true,
      },
      {
        id: "task-2",
        revision: 1,
        status: "completed",
        subject: "already done",
        ready: true,
      },
    ],
  });
  assert.equal(name, "kagari-team-compaction");
  assert.deepEqual(inject, ["compaction"]);
  const result = await h.engine.summarize(input, agent);
  assert.deepEqual(result, { summary: [] });
  const augmented = h.calls[0];
  assert.equal(augmented.messages.length, 2);
  const text = augmented.messages[1].content[0].text;
  assert.match(text, /## KAGARI Team task board at compaction time/);
  assert.match(text, /task-1 \[in_progress\] owner=worker revision=3 ready=true/);
  assert.match(text, /implement checkpoint export/);
  assert.match(text, /writeScopes: src\/checkpoint/);
  assert.doesNotMatch(text, /task-2/);
  assert.equal(input.messages.length, 1, "the caller input is not mutated");
});

test("leaves the request untouched without active tasks or with Team disabled", async () => {
  const empty = harness({ tasks: [] });
  await empty.engine.summarize(input, agent);
  assert.equal(empty.calls[0], input);

  const disabled = harness({
    enabled: false,
    tasks: [{ id: "task-1", status: "in_progress", ready: true }],
  });
  await disabled.engine.summarize(input, agent);
  assert.equal(disabled.calls[0], input);
});

test("caps the rendered active task list", () => {
  const tasks = Array.from({ length: 26 }, (_, index) => ({
    id: `task-${index + 1}`,
    status: "pending",
    revision: 1,
    ready: false,
    subject: `task ${index + 1}`,
  }));
  const text = teamContextText(tasks);
  assert.match(text, /task-24/);
  assert.doesNotMatch(text, /task-25/);
  assert.match(text, /2 more active task\(s\) omitted/);
});

test("withTeamContext keeps a disabled or empty board out of the summary", () => {
  assert.equal(withTeamContext({ get: () => undefined, effect() {} }, input, agent), input);
  const ctx = {
    get(service) {
      if (service !== "agentTeams") return undefined;
      return { isEnabled: () => true, listTasks: () => [] };
    },
  };
  assert.equal(withTeamContext(ctx, input, agent), input);
});

test("restores the engine hook when disposed", () => {
  const h = harness();
  assert.notEqual(h.engine.summarize, h.original);
  h.cleanup();
  assert.equal(h.engine.summarize, h.original);
});

test("unwraps Cordis shadow-function Proxy so disposal cleanly restores summarize without wrapper stacking on reload", async () => {
  const CORDIS_ORIGINAL = Symbol.for("cordis.original");
  let callCount = 0;
  class BaseCompactionEngine {
    async summarize(value) {
      callCount += 1;
      return { summary: [], seenMessages: value.messages.length };
    }
  }
  const rawEngine = new BaseCompactionEngine();
  const protoSummarize = BaseCompactionEngine.prototype.summarize;

  // Simulate Cordis createTraceable Proxy: exposes Symbol.for("cordis.original")
  // and returns a fresh shadow wrapper function on every method property access.
  const makeCordisProxy = (target) =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        if (prop === CORDIS_ORIGINAL) return obj;
        const value = Reflect.get(obj, prop, receiver);
        if (typeof value === "function") {
          return function shadow(...args) {
            return value.apply(obj, args);
          };
        }
        return value;
      },
    });

  const proxy = makeCordisProxy(rawEngine);
  assert.notEqual(proxy.summarize, proxy.summarize, "Cordis proxy returns fresh shadow functions");

  const makeCtx = () => {
    let cleanup;
    const ctx = {
      compaction: proxy,
      effect(run) {
        cleanup = run();
        return cleanup;
      },
      get(service) {
        if (service !== "agentTeams") return undefined;
        return {
          isEnabled: () => true,
          listTasks: () => [
            { id: "t1", status: "in_progress", revision: 1, ready: true, subject: "work" },
          ],
        };
      },
    };
    return { ctx, dispose: () => cleanup?.() };
  };

  // Mount #1 -> wraps rawEngine.summarize; dispose -> restores cleanly back to prototype method.
  const mount1 = makeCtx();
  apply(mount1.ctx);
  assert.equal(Object.prototype.hasOwnProperty.call(rawEngine, "summarize"), true);
  const res1 = await proxy.summarize(input, agent);
  assert.equal(res1.seenMessages, 2);
  mount1.dispose();
  assert.equal(Object.prototype.hasOwnProperty.call(rawEngine, "summarize"), false);
  assert.equal(rawEngine.summarize, protoSummarize);

  // Mount #2 (reload) -> must NOT stack wrappers (still appends exactly 1 team message, not 2!).
  const mount2 = makeCtx();
  apply(mount2.ctx);
  const res2 = await proxy.summarize(input, agent);
  assert.equal(res2.seenMessages, 2);
  assert.equal(callCount, 2);
  mount2.dispose();
  assert.equal(rawEngine.summarize, protoSummarize);
});
