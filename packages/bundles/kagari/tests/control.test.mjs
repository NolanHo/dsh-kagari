import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/control/index.js";
import { WakeLedger, __setSharedLedger } from "../presets/kagari/plugins/lib/wake-ledger.js";
import {
  ChildWatchStore,
  __setSharedWatches,
  sharedWatches,
} from "../presets/kagari/plugins/lib/watch.js";
import { tempPath } from "./tmp-path.mjs";

__setSharedWatches(new ChildWatchStore(tempPath("kagari-watches-control.json")));
__setSharedLedger(new WakeLedger(tempPath("kagari-ledger-control.json")));

const parent = { id: "parent-1" };
const exec = () => ({ agent: parent, signal: new AbortController().signal });

function harness(options = {}) {
  const tools = new Map();
  const handlers = new Map();
  let sent;
  const children = options.children ?? [
    { id: "child-1", mode: "continuable", label: "worker" },
    { id: "one-shot-1", mode: "one-shot" },
  ];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    effect(run) {
      run();
      return () => {};
    },
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    subagents: {
      async sendMessage(sender, id, content, options) {
        sent = { sender, id, content, options };
        return "message-1";
      },
      async listChildren() {
        return children;
      },
      async listDescendants() {
        return [
          ...children.map((child) => ({ ...child, parentId: "parent-1", depth: 1 })),
          ...(options.children === undefined
            ? [
                {
                  id: "grand-1",
                  mode: "continuable",
                  label: "grand",
                  parentId: "child-1",
                  depth: 2,
                },
              ]
            : []),
        ];
      },
    },
    agents: { get: (id) => (id === "child-1" ? { status: "running" } : undefined) },
    sessionPersistence: {
      async open(id) {
        const name = options.names?.[id];
        return {
          header: {
            parentSession: options.parents?.[id] ?? (id === "child-1" ? "parent-1" : "child-1"),
          },
          read: async () => ({
            events:
              options.events ??
              (name === undefined ? [] : [{ type: "session/title", data: { title: name } }]),
          }),
          close: async () => {},
        };
      },
    },
  };
  apply(ctx);
  return { tools, handlers, getSent: () => sent };
}

test("send_message delegates to the continuation manager", async () => {
  const before = sharedWatches().all().length;
  const h = harness();
  const out = await h.tools
    .get("send_message")
    .execute({ agent_id: "child-1", message: "continue" }, exec());
  assert.deepEqual(out, { messageId: "message-1" });
  assert.deepEqual(h.getSent().content, [{ type: "text", text: "continue" }]);
  assert.equal(h.getSent().id, "child-1");
  // A continuable child emits no lifecycle edge for a follow-up turn, so the
  // delivery itself must open observation.
  const watches = sharedWatches().all();
  assert.equal(watches.length, before + 1, "send_message watches the child");
  assert.equal(watches.at(-1).childId, "child-1");
  assert.equal(watches.at(-1).parentId, "parent-1");
});

test("send_message carries the marker dsh needs to inject parent guidance", () => {
  const h = harness();
  // Without this symbol dsh skips withContinuableReturnGuidance, so a child
  // never learns its parent's id and has to reconstruct it from the catalog.
  const marker = Symbol.for("dsh.subagent.adjacentAgentSendMessageTool");
  assert.equal(h.tools.get("send_message")[marker], true);
});

test('a child addresses its parent with the "parent" symbol', async () => {
  const h = harness();
  // A running child sees its parent's id in its own prompt, but not necessarily
  // in the exact form send_message accepts; the symbol removes the guesswork.
  const child = { id: "child-1", session: { header: { parentSession: "parent-1" } } };
  const out = await h.tools
    .get("send_message")
    .execute(
      { agent_id: "parent", message: "need input" },
      { agent: child, signal: new AbortController().signal },
    );
  assert.deepEqual(out, { messageId: "message-1" });
  assert.equal(h.getSent().id, "parent-1", "the symbol resolved to the parent session id");
  assert.equal(h.getSent().sender, child);
});

test('the "parent" symbol fails loud when the session has no parent', async () => {
  const h = harness();
  const orphan = { id: "orphan-1", session: { header: {} } };
  await assert.rejects(
    () =>
      h.tools
        .get("send_message")
        .execute(
          { agent_id: "parent", message: "x" },
          { agent: orphan, signal: new AbortController().signal },
        ),
    /has no parent to address/,
  );
});

test("a follow-up on a settled child starts a fresh observation epoch", async () => {
  const ledger = new WakeLedger(tempPath("control-epoch.json"));
  __setSharedLedger(ledger);
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "child-epoch", startedAt: 1, since: 0 });
  const settled = watches.get("child-epoch");
  settled.settledAt = 5;
  settled.beats = 3;
  watches.save();

  const h = harness({
    parents: { "child-epoch": "parent-1" },
    events: [{ type: "turn/end", time: 100, data: { turn: 1, reason: { kind: "completed" } } }],
  });
  await h.tools
    .get("send_message")
    .execute({ agent_id: "child-epoch", message: "continue" }, exec());

  const record = sharedWatches().get("child-epoch");
  assert.equal(record.settledAt, undefined, "the new turn is not already settled");
  assert.equal(record.beats, 0, "the wake budget restarts with the turn");
  assert.equal(record.since, 5, "only a settlement newer than the previous turn counts");
  const preserved = ledger.all().find((entry) => entry.childId === "child-epoch");
  assert.equal(preserved?.status, "pending", "the observed settlement survives the epoch change");
});

test("a follow-up on a running child keeps the current watch", async () => {
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "child-1", startedAt: 1, since: 0 });
  const record = watches.get("child-1");
  record.beatOffset = 7;
  watches.save();

  const h = harness();
  await h.tools.get("send_message").execute({ agent_id: "child-1", message: "continue" }, exec());

  const after = sharedWatches().get("child-1");
  assert.equal(after, record, "a mid-turn child keeps its observation epoch");
  assert.equal(after.beatOffset, 7, "offsets survive the delivery");
});

test("a resident child messaging its parent opens no reverse watch", async () => {
  const before = sharedWatches().all().length;
  const h = harness({ parents: { "parent-1": "child-1" } });
  await h.tools.get("send_message").execute({ agent_id: "parent-1", message: "status?" }, exec());
  assert.equal(sharedWatches().all().length, before, "only a direct child is watched");
});

test("list hides one-shot children and reports running status", async () => {
  const h = harness();
  const out = await h.tools.get("list").execute({}, exec());
  assert.deepEqual(out, [
    {
      kind: "child",
      id: "child-1",
      label: "worker",
      status: "running",
      settled: false,
      pendingSettlements: 0,
    },
  ]);
  assert.match(h.tools.get("list").output.render({}, out)[0].text, /child-1 \[running\]/);
});

test("list carries a durable name beside the label", async () => {
  const h = harness({ names: { "child-1": "worker-a" } });
  const out = await h.tools.get("list").execute({}, exec());
  assert.deepEqual(out, [
    {
      kind: "child",
      id: "child-1",
      label: "worker",
      name: "worker-a",
      status: "running",
      settled: false,
      pendingSettlements: 0,
    },
  ]);
  assert.match(h.tools.get("list").output.render({}, out)[0].text, /worker-a \(worker\)/);
  const card = h.tools.get("list").presentResult({}, out);
  assert.equal(card.card, "generic");
  assert.equal(card.title, "Sessions");
  assert.match(card.content[0].text, /worker-a \(worker\)/);
});

test("list includes external AgentPort rows with their label", async () => {
  const h = harness({
    children: [{ id: "ext-1", mode: "external", source: "external", label: "ext-name" }],
  });
  const out = await h.tools.get("list").execute({}, exec());
  assert.deepEqual(out, [
    {
      kind: "child",
      id: "ext-1",
      label: "ext-name",
      name: "ext-name",
      status: "inactive",
      settled: true,
      pendingSettlements: 0,
    },
  ]);
  assert.match(h.tools.get("list").output.render({}, out)[0].text, /ext-name/);
});

test("list descendants carries parent and depth", async () => {
  const h = harness();
  const out = await h.tools.get("list").execute({ scope: "descendants" }, exec());
  assert.deepEqual(out, [
    {
      kind: "child",
      id: "child-1",
      label: "worker",
      status: "running",
      settled: false,
      pendingSettlements: 0,
      parent: "parent-1",
      depth: 1,
    },
    {
      kind: "child",
      id: "grand-1",
      label: "grand",
      status: "inactive",
      settled: true,
      pendingSettlements: 0,
      parent: "child-1",
      depth: 2,
    },
  ]);
});

test("list filters by status and carries the brief audit", async () => {
  const h = harness({
    children: [
      { id: "child-1", mode: "continuable", label: "worker" },
      { id: "child-2", mode: "continuable", label: "idle-worker" },
    ],
  });
  const list = h.tools.get("list");
  const sleeping = await list.execute({ status: "inactive" }, exec());
  assert.deepEqual(
    sleeping.map((entry) => entry.id),
    ["child-2"],
  );
  const dormant = await list.execute({ status: "dormant" }, exec());
  assert.deepEqual(
    dormant.map((entry) => entry.id),
    ["child-2"],
  );
  assert.equal(dormant[0].settled, true);
  const running = await list.execute({ status: "running" }, exec());
  assert.deepEqual(
    running.map((entry) => entry.id),
    ["child-1"],
  );
});

test("list include=pending returns uncollected settlements", async () => {
  const ledger = new WakeLedger(tempPath("control-wake.json"));
  __setSharedLedger(ledger);
  ledger.recordPending({
    parentId: "parent-1",
    childId: "child-9",
    settledAt: 123,
    outcome: "success",
    stopReason: "completed",
  });
  const h = harness();
  const out = await h.tools.get("list").execute({ include: "pending" }, exec());
  assert.deepEqual(out, [
    {
      kind: "pending",
      id: "child-9",
      childId: "child-9",
      settledAt: 123,
      status: "pending",
      attempts: 0,
    },
  ]);
});

test("pending render shows status and attempts", () => {
  const h = harness();
  const list = h.tools.get("list");
  const text = list.output.render({}, [
    {
      kind: "pending",
      childId: "child-9",
      status: "escalated",
      settledAt: 0,
      attempts: 3,
    },
  ])[0].text;
  assert.match(text, /child-9 \[escalated\]/);
  assert.match(text, /attempts=3/);
});
