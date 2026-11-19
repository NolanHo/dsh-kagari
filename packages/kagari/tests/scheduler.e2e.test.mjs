import assert from "node:assert/strict";
import test from "node:test";
import { ChildWatchStore, __setSharedWatches } from "../presets/kagari/plugins/lib/watch.js";
import { WakeLedger, __setSharedLedger } from "../presets/kagari/plugins/lib/wake-ledger.js";
import { tempPath } from "./tmp-path.mjs";
import { apply as applyRead } from "../presets/kagari/plugins/read/index.js";
import { apply as applySpawn } from "../presets/kagari/plugins/spawn/index.js";

__setSharedWatches(new ChildWatchStore(tempPath("kagari-watches-e2e.json")));
__setSharedLedger(new WakeLedger(tempPath("kagari-ledger-e2e.json")));

const parent = { id: "parent-1" };
const childId = "child-1";
const exec = () => ({ agent: parent, signal: new AbortController().signal });

function harness() {
  const tools = new Map();
  let listener;
  let status = "running";
  let events = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    on(_name, handler) {
      listener = handler;
      return () => {
        if (listener === handler) listener = undefined;
      };
    },
    effect(run) {
      run();
      return () => {};
    },
    get() {
      return undefined;
    },
    subagents: {
      getProvider(name) {
        return name === "spawn"
          ? { capabilities: { systemPrompt: true, appendSystemPrompt: true } }
          : undefined;
      },
      async startActivation() {
        return {
          childId,
          messageId: "message-1",
          result: Promise.resolve({ stopReason: "completed", output: [] }),
          dispose: async () => {},
        };
      },
      async listChildren() {
        return [{ id: childId }];
      },
    },
    agents: {
      get(id) {
        if (id !== childId) return undefined;
        return {
          get status() {
            return status;
          },
          cancel() {
            status = "idle";
          },
          session: { append() {} },
        };
      },
    },
    sessionPersistence: {
      async open() {
        return { read: async () => ({ events: [...events] }), close: async () => {} };
      },
    },
  };
  applySpawn(ctx, {
    maxDepth: 3,
    // Dispatch mechanics here predate the work-order gate, which has its own
    // tests in spawn.test.mjs.
    orders: { required: false },
    defaultModel: "deepseek-flash",
    models: [{ alias: "deepseek-flash", provider: "p", model: "m" }],
  });
  applyRead(ctx);
  return {
    spawn: (args) => tools.get("subagent").execute(args, exec()),
    read: (args) => tools.get("subagent_read").execute(args, exec()),
    fire: (info) => listener?.(info),
    send: () => {
      status = "running";
    },
    setEvents: (value) => {
      events = value;
    },
  };
}

const text = (value) => ({
  type: "assistant/message",
  data: { message: { content: [{ type: "text", text: value }] } },
});
const end = { type: "turn/end", data: { reason: { kind: "completed" } } };
const info = (value) => ({
  id: childId,
  stopReason: "completed",
  lastAssistantMessage: [{ type: "text", text: value }],
});

test("spawn-read-send-read never returns a stale settlement", async () => {
  const h = harness();
  const spawned = await h.spawn({ prompt: "one" });
  assert.equal(spawned.external, false);

  h.setEvents([text("one"), end]);
  const first = h.read({ subagent_ids: [childId], timeout_ms: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  h.fire(info("one"));
  const firstOut = await first;
  assert.equal(firstOut.results[0].output, "one");

  h.send();
  h.setEvents([text("one"), end, text("two"), end]);
  h.fire(info("one"));
  const second = h.read({ subagent_ids: [childId], timeout_ms: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  h.fire(info("two"));
  const secondOut = await second;
  assert.equal(secondOut.results[0].output, "two");
});
