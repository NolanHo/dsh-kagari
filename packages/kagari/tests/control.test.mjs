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
        if (options.descendants !== undefined) return options.descendants;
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
    agents: options.agents ?? {
      get: (id) => (id === "child-1" ? { status: "running" } : undefined),
    },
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

test("a follow-up on an idle child starts a fresh watch epoch", async () => {
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "child-1", startedAt: 1, since: 0 });
  const record = watches.get("child-1");
  record.phase = "idle";
  record.wakeOffset = 12;
  watches.save();

  const h = harness();
  await h.tools.get("send_message").execute({ agent_id: "child-1", message: "continue" }, exec());

  const after = sharedWatches().get("child-1");
  assert.notEqual(after, record, "an idle child needs a new observation epoch");
  assert.equal(after.wakeOffset, 0, "the new epoch starts at the inherited prefix");
});

test("a resident child messaging its parent opens no reverse watch", async () => {
  const before = sharedWatches().all().length;
  const h = harness({ parents: { "parent-1": "child-1" } });
  await h.tools.get("send_message").execute({ agent_id: "parent-1", message: "status?" }, exec());
  assert.equal(sharedWatches().all().length, before, "only a direct child is watched");
});

test("list hides one-shot children and reports running status", async () => {
  const h = harness();
  const out = await h.tools.get("list_agents").execute({}, exec());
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
  assert.match(h.tools.get("list_agents").output.render({}, out)[0].text, /child-1 \[running\]/);
});

test("list carries a durable name beside the label", async () => {
  const h = harness({ names: { "child-1": "worker-a" } });
  const out = await h.tools.get("list_agents").execute({}, exec());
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
  assert.match(h.tools.get("list_agents").output.render({}, out)[0].text, /worker-a \(worker\)/);
  const card = h.tools.get("list_agents").presentResult({}, out);
  assert.equal(card.card, "generic");
  assert.equal(card.title, "Sessions");
  assert.match(card.content[0].text, /worker-a \(worker\)/);
});

test("list includes external AgentPort rows with their label", async () => {
  const h = harness({
    children: [{ id: "ext-1", mode: "external", source: "external", label: "ext-name" }],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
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
  assert.match(h.tools.get("list_agents").output.render({}, out)[0].text, /ext-name/);
});

test("list projects a host-cataloged external row with its name, adapter, and live status", async () => {
  // The host catalogs a parent-delivered external execution itself: mode
  // "external", no `source` field, and a live Agent while the child is resident.
  const h = harness({
    children: [
      {
        id: "agentport-reviewer",
        mode: "external",
        name: "agentport-reviewer",
        label: "agentport-reviewer",
        activity: "running",
        adapter: "codex",
      },
    ],
    agents: { get: (id) => (id === "agentport-reviewer" ? { status: "running" } : undefined) },
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.deepEqual(
    out,
    [
      {
        kind: "child",
        id: "agentport-reviewer",
        label: "agentport-reviewer",
        name: "agentport-reviewer",
        status: "running",
        settled: false,
        pendingSettlements: 0,
        adapter: "codex",
      },
    ],
    "a host-cataloged external row belongs in list with its name, adapter, and live status",
  );
  assert.match(
    h.tools.get("list_agents").output.render({}, out)[0].text,
    /agentport-reviewer \[running\] adapter=codex — agentport-reviewer/,
  );
});

test("list projects a host-cataloged external row whose activity is inactive", async () => {
  // No live Agent: the durable activity is the only status fact, and it must
  // render the row instead of dropping it.
  const h = harness({
    children: [
      {
        id: "ext-idle",
        mode: "external",
        name: "agentport-reviewer",
        label: "agentport-reviewer",
        activity: "inactive",
      },
    ],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.deepEqual(
    out,
    [
      {
        kind: "child",
        id: "ext-idle",
        label: "agentport-reviewer",
        name: "agentport-reviewer",
        status: "inactive",
        settled: true,
        pendingSettlements: 0,
      },
    ],
    "an external row with inactive activity is listed, not dropped",
  );
});

test("list keeps a host-cataloged external row whose status is unknown", async () => {
  // Neither `activity` nor a live Agent, and no durable name: the row still
  // belongs in the list, falls back to its label, and never reads the child's
  // session log to recover a name.
  const h = harness({
    names: { "ext-unknown": "logged-title" },
    children: [{ id: "ext-unknown", mode: "external", label: "agentport-worker" }],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.deepEqual(
    out,
    [
      {
        kind: "child",
        id: "ext-unknown",
        label: "agentport-worker",
        name: "agentport-worker",
        status: "inactive",
        settled: true,
        pendingSettlements: 0,
      },
    ],
    "an external row with no status fact is listed and named from its label",
  );
});

test("list accepts an external row whatever `source` the bridge stamped", async () => {
  // Three shapes reach this projection: a bare host row, today's bridge row
  // (which stamps `source: "native"` on every host row), and the post-fix
  // bridge row. The bridge label is a fact about the adapter, never about
  // whether the child is external: `mode` is the host's durable statement.
  const shapes = [
    {
      description: "no source field",
      entry: { id: "ext-raw", mode: "external", label: "agentport-reviewer" },
    },
    {
      description: 'source "native"',
      entry: {
        id: "ext-mislabelled",
        mode: "external",
        source: "native",
        label: "agentport-reviewer",
      },
    },
    {
      description: 'source "external"',
      entry: {
        id: "ext-enriched",
        mode: "external",
        source: "external",
        label: "agentport-reviewer",
        adapter: "codex",
      },
    },
  ];
  for (const shape of shapes) {
    const h = harness({ children: [shape.entry] });
    const out = await h.tools.get("list_agents").execute({}, exec());
    assert.deepEqual(
      out.map((row) => row.id),
      [shape.entry.id],
      `an external row with ${shape.description} must be listed`,
    );
    assert.equal(
      out[0].adapter,
      shape.entry.adapter,
      `an external row with ${shape.description} reports the adapter it carries`,
    );
  }
});

test("a live agent decides an external row's status over the durable activity", async () => {
  // The host's activity means "a resident Session exists", so a child between
  // turns still reads running; only the live Agent knows it is idle.
  const h = harness({
    children: [
      { id: "ext-between-turns", mode: "external", label: "between", activity: "running" },
      { id: "ext-in-turn", mode: "external", label: "open-turn", activity: "inactive" },
    ],
    agents: {
      get: (id) => {
        if (id === "ext-between-turns") return { status: "idle" };
        if (id === "ext-in-turn") return { status: "running" };
        return undefined;
      },
    },
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  const byId = new Map(out.map((row) => [row.id, row]));
  assert.equal(
    byId.get("ext-between-turns")?.status,
    "inactive",
    "a resident external child between turns is inactive, not running",
  );
  assert.equal(
    byId.get("ext-in-turn")?.status,
    "running",
    "a live running agent outranks an inactive durable activity",
  );
});

test("a native row keeps the baseline status rule when no live Agent backs it", async () => {
  // The durable `activity` is a fallback for external rows only: a native row
  // with a resident Session but no live Agent is still inactive.
  const h = harness({
    children: [{ id: "native-1", mode: "continuable", label: "worker", activity: "running" }],
    agents: { get: () => undefined },
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.equal(out.length, 1);
  assert.equal(out[0].status, "inactive", "a native row with no live Agent stays inactive");
  assert.equal(out[0].settled, true);
});

test("list does not fail when the agent service is absent", async () => {
  const h = harness({
    agents: {},
    children: [
      { id: "ext-noservice", mode: "external", label: "agentport-reviewer", activity: "running" },
    ],
  });
  const out = await h.tools
    .get("list_agents")
    .execute({}, exec())
    .catch((error) => error);
  assert.ok(Array.isArray(out), "a missing agent service must not fail or empty the list");
  assert.equal(out[0]?.status, "running", "the durable activity is the fallback status");
});

test("list renders the adapter and the AgentPort activity kind", async () => {
  const now = Date.now();
  const activityAt = now - 4_000;
  const h = harness({
    children: [
      {
        id: "agentport-reviewer",
        mode: "external",
        name: "agentport-reviewer",
        label: "agentport-reviewer",
        activity: "running",
        adapter: "codex",
      },
    ],
    agents: { get: (id) => (id === "agentport-reviewer" ? { status: "running" } : undefined) },
    events: [
      { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
      // Mid-turn liveness: the child's transcript lands only at turn end.
      {
        type: "plugin:agentport/activity",
        time: activityAt,
        data: { at: activityAt, kind: "thinking" },
      },
    ],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.equal(out.length, 1, "a host-cataloged external row must be listed");
  assert.equal(out[0].lastActivityAt, activityAt);
  assert.equal(out[0].lastActivityKind, "thinking", "list must report the AgentPort activity kind");
  // The rendered seconds are a wall-clock difference, so only its shape is
  // stable; the exact instant is asserted on the JSON above.
  assert.match(
    h.tools.get("list_agents").output.render({}, out)[0].text,
    /agentport-reviewer \[running\] adapter=codex — agentport-reviewer · active \d+s ago \(thinking\)$/,
  );
});

test("the list item schema carries the adapter and the activity kind", () => {
  const schema = harness().tools.get("list_agents").output.schema;
  assert.equal(
    schema.items.properties.adapter?.type,
    "string",
    "the item schema must accept an adapter",
  );
  assert.equal(
    schema.items.properties.lastActivityKind?.type,
    "string",
    "the item schema must accept an activity kind",
  );
});

test("list prefers the row's live activity over an older log fold", async () => {
  const logAt = 12_000;
  const rowAt = 900_000;
  const h = harness({
    children: [
      {
        id: "agentport-reviewer",
        mode: "external",
        name: "agentport-reviewer",
        label: "agentport-reviewer",
        activity: "running",
        adapter: "codex",
        // The row knows the turn in flight; the child log is flushed only at
        // settlement, so here it deliberately disagrees: an older time and
        // another kind.
        lastActivityAt: rowAt,
        lastActivityKind: "tool",
      },
    ],
    agents: { get: (id) => (id === "agentport-reviewer" ? { status: "running" } : undefined) },
    events: [
      { type: "turn/start", time: 10_000, data: { turn: 1 } },
      {
        type: "plugin:agentport/activity",
        time: logAt,
        data: { at: logAt, kind: "thinking" },
      },
    ],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.equal(out.length, 1);
  assert.equal(out[0].lastActivityAt, rowAt, "the row's live timestamp must win over the log");
  assert.equal(out[0].lastActivityKind, "tool", "the row's live kind must win over the log");
  assert.match(
    h.tools.get("list_agents").output.render({}, out)[0].text,
    /agentport-reviewer \[running\] adapter=codex — agentport-reviewer · active \d+s ago \(tool\)$/,
  );
});

test("a row without live activity facts keeps the log-derived values", async () => {
  const logAt = 1_234;
  const h = harness({
    children: [{ id: "child-1", mode: "continuable", label: "worker" }],
    agents: { get: () => ({ status: "running" }) },
    events: [
      { type: "turn/start", time: 1_000, data: { turn: 1 } },
      {
        type: "plugin:agentport/activity",
        time: logAt,
        data: { at: logAt, kind: "text" },
      },
    ],
  });
  const out = await h.tools.get("list_agents").execute({}, exec());
  assert.equal(out.length, 1);
  assert.equal(
    out[0].lastActivityAt,
    logAt,
    "without row facts the session-log fold is still the activity baseline",
  );
  assert.equal(
    out[0].lastActivityKind,
    "text",
    "without row facts the log's activity record is still the reported kind",
  );
});

test("list descendants carries parent and depth", async () => {
  const h = harness();
  const out = await h.tools.get("list_agents").execute({ scope: "descendants" }, exec());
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

test("list descendants carries an external row at depth 2 with its parent and depth", async () => {
  const h = harness({
    descendants: [
      { id: "child-1", mode: "continuable", label: "worker", parentId: "parent-1", depth: 1 },
      {
        id: "agentport-reviewer",
        mode: "external",
        name: "agentport-reviewer",
        label: "agentport-reviewer",
        activity: "running",
        adapter: "codex",
        parentId: "child-1",
        depth: 2,
      },
    ],
  });
  const out = await h.tools.get("list_agents").execute({ scope: "descendants" }, exec());
  assert.deepEqual(
    out,
    [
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
        id: "agentport-reviewer",
        label: "agentport-reviewer",
        name: "agentport-reviewer",
        status: "running",
        settled: false,
        pendingSettlements: 0,
        adapter: "codex",
        parent: "child-1",
        depth: 2,
      },
    ],
    "a depth-2 external row keeps its parent and depth",
  );
});

test("native rows render exactly as before", async () => {
  const h = harness();
  const out = await h.tools.get("list_agents").execute({}, exec());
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
  assert.equal(
    h.tools.get("list_agents").output.render({}, out)[0].text,
    "child-1 [running] — worker",
    "a native row gains neither an adapter nor an activity kind",
  );
});

test("list filters by status and carries the brief audit", async () => {
  const h = harness({
    children: [
      { id: "child-1", mode: "continuable", label: "worker" },
      { id: "child-2", mode: "continuable", label: "idle-worker" },
    ],
  });
  const list = h.tools.get("list_agents");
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
  const out = await h.tools.get("list_agents").execute({ include: "pending" }, exec());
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
  const list = h.tools.get("list_agents");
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
