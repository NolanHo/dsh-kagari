import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/plugins/control/index.js";
import { childStatus } from "../lib/plugins/lib/subagents.js";
import { isRunning } from "../lib/plugins/turn-guard/index.js";
import { assertToolOutputContract } from "./tool-output-contract.mjs";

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
      async sendMessage(sender, id, content, sendOptions) {
        sent = { sender, id, content, options: sendOptions };
        return "message-1";
      },
      ...(options.resolveName === undefined ? {} : { resolveName: options.resolveName }),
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
  const h = harness();
  const out = await h.tools
    .get("send_message")
    .execute({ agent: "child-1", message: "continue" }, exec());
  assert.deepEqual(out, { messageId: "message-1" });
  assert.deepEqual(h.getSent().content, [{ type: "text", text: "continue" }]);
  assert.equal(h.getSent().id, "child-1");
});

test("send_message resolves a direct child by catalog name", async () => {
  const h = harness({
    children: [{ id: "child-1", name: "worker-a", mode: "continuable", label: "worker" }],
  });
  const out = await h.tools
    .get("send_message")
    .execute({ agent: "worker-a", message: "ping" }, exec());
  assert.deepEqual(out, { messageId: "message-1" });
  assert.equal(h.getSent().id, "child-1");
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
      { agent: "parent", message: "need input" },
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
          { agent: "parent", message: "x" },
          { agent: orphan, signal: new AbortController().signal },
        ),
    /has no parent to address/,
  );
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
    },
  ]);
  const rendered = h.tools.get("list_agents").output.render({}, out);
  assert.match(rendered[0].text, /worker-a \(worker\)/);
  const card = h.tools.get("list_agents").presentResult({}, { content: rendered, isError: false });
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

test("the roster and the turn guard answer the same question the same way", async () => {
  // One rule (`childStatus`) feeds all three surfaces. The recurring report was
  // a parent held in a turn by a child the roster called inactive, so this test
  // pins the agreement rather than either side's wording.
  const fixtures = [
    { id: "native-in-turn", mode: "continuable", activity: "idle" },
    { id: "native-idle-stale-activity", mode: "continuable", activity: "running" },
    { id: "external-between-turns", mode: "external", activity: "running" },
    { id: "external-idle", mode: "external", activity: "idle" },
  ];
  const agents = {
    get: (id) =>
      id === "native-in-turn"
        ? { status: "running" }
        : id === "native-idle-stale-activity"
          ? { status: "idle" }
          : undefined,
  };
  const h = harness({ children: fixtures, agents });
  const out = await h.tools.get("list_agents").execute({}, exec());
  const byId = new Map(out.map((row) => [row.id, row]));
  for (const fixture of fixtures) {
    const running = childStatus({ agents }, fixture) === "running";
    assert.equal(isRunning({ agents }, fixture), running, `guard/${fixture.id}`);
    assert.equal(
      byId.get(fixture.id)?.status,
      running ? "running" : "inactive",
      `roster/${fixture.id}`,
    );
  }
  // The conflict that started this: a live idle Agent outranks a stale catalog row.
  assert.equal(isRunning({ agents }, fixtures[1]), false);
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

test("the list item schema carries the adapter, phase, and activity kind", () => {
  const schema = harness().tools.get("list_agents").output.schema;
  const listVariant = schema.oneOf.find((variant) => variant.type === "array");
  assert.equal(
    listVariant.items.properties.adapter?.type,
    "string",
    "the item schema must accept an adapter",
  );
  assert.equal(
    listVariant.items.properties.lastActivityKind?.type,
    "string",
    "the item schema must accept an activity kind",
  );
  assert.equal(
    listVariant.items.properties.phase?.type,
    "string",
    "the item schema must accept a live phase",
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
      parent: "parent-1",
      depth: 1,
    },
    {
      kind: "child",
      id: "grand-1",
      label: "grand",
      status: "inactive",
      settled: true,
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

test("list_agents({ agent }) returns live incremental progress deltas across checks", async () => {
  const startedAt = Date.now() - 60_000;
  let snap = {
    turn: 1,
    turnStartedAt: startedAt,
    phase: "llm-wait",
    phaseStartedAt: startedAt,
    lastActivityAt: startedAt + 30_000,
    lastActivityKind: "thinking",
    textChars: 120,
    reasoningChars: 400,
    toolCallCount: 2,
    toolErrorCount: 0,
    eventCount: 5,
    recentTools: [
      {
        id: "t1",
        name: "read",
        status: "ok",
        startedAt: startedAt + 1_000,
        finishedAt: startedAt + 2_000,
      },
      {
        id: "t2",
        name: "bash",
        status: "ok",
        startedAt: startedAt + 3_000,
        finishedAt: startedAt + 4_000,
      },
    ],
    textTail: "first chunk of analysis",
    reasoningTail: "checking imports",
    lastNote: { message: "Reconnecting... 1/10", at: startedAt + 25_000 },
  };
  const liveAgent = {
    id: "child-codex",
    status: "running",
    options: { provider: "agentport", model: "gpt-6.1-sol" },
    adapter: { id: "codex" },
    liveProgress: () => snap,
  };
  const h = harness({
    children: [
      {
        id: "child-codex",
        name: "reviewer-1",
        mode: "external",
        source: "external",
        adapter: "codex",
        label: "reviewer",
      },
    ],
    agents: {
      get: (id) => (id === "child-codex" ? liveAgent : undefined),
    },
  });
  const list = h.tools.get("list_agents");

  // First check by child name
  const first = await list.execute({ agent: "reviewer-1" }, exec());
  assert.equal(first.kind, "inspection");
  assert.equal(first.id, "child-codex");
  assert.equal(first.carrier, "agentport:codex");
  assert.equal(first.phase, "llm-wait");
  assert.equal(first.firstCheck, true);
  assert.equal(first.delta.textChars, 120);
  assert.equal(first.delta.toolCalls, 2);
  assert.equal(first.lastNote.message, "Reconnecting... 1/10");
  const rendered1 = list.output.render({ agent: "reviewer-1" }, first)[0].text;
  assert.match(
    rendered1,
    /totals since turn start: \+120 text chars, \+400 reasoning chars, \+2 tool calls/,
  );
  assert.match(rendered1, /Reconnecting\.\.\. 1\/10/);

  // Second check after more work -> exact incremental delta
  snap = {
    ...snap,
    phase: "tool:edit",
    textChars: 145,
    reasoningChars: 450,
    toolCallCount: 3,
    eventCount: 8,
    textTail: "first chunk of analysis\npatched line 42",
    recentTools: [
      ...snap.recentTools,
      { id: "t3", name: "edit", status: "running", startedAt: Date.now() - 1_000 },
    ],
  };
  const second = await list.execute({ agent: "reviewer-1" }, exec());
  assert.equal(second.firstCheck, false);
  assert.equal(second.phase, "tool:edit");
  assert.equal(second.delta.textChars, 25);
  assert.equal(second.delta.reasoningChars, 50);
  assert.equal(second.delta.toolCalls, 1);
  assert.match(second.newText, /patched line 42/);
  const rendered2 = list.output.render({ agent: "reviewer-1" }, second)[0].text;
  assert.match(rendered2, /delta since last check/);
  assert.match(rendered2, /\+25 text chars, \+50 reasoning chars, \+1 tool calls/);

  // Third check with zero new progress -> delta = 0
  const third = await list.execute({ agent: "reviewer-1" }, exec());
  assert.equal(third.delta.textChars, 0);
  assert.equal(third.delta.toolCalls, 0);
});

test("list_agents({ agent }) falls back to durable session tail for settled children", async () => {
  const h = harness({
    children: [{ id: "child-done", mode: "continuable", label: "scout" }],
    agents: { get: () => undefined },
    events: [
      {
        type: "assistant/message",
        data: { message: { content: [{ type: "text", text: "final findings summary" }] } },
      },
    ],
  });
  const list = h.tools.get("list_agents");
  const info = await list.execute({ agent: "child-done" }, exec());
  assert.equal(info.kind, "inspection");
  assert.equal(info.status, "inactive");
  assert.equal(info.settled, true);
  assert.equal(info.textTail, "final findings summary");
  assert.match(list.output.render({ agent: "child-done" }, info)[0].text, /final findings summary/);
});

test("list_agents({ agent }) rejects unknown or non-child refs instead of returning a false settled status", async () => {
  const h = harness({
    children: [{ id: "child-real", mode: "continuable", label: "scout" }],
  });
  const list = h.tools.get("list_agents");
  await assert.rejects(
    list.execute({ agent: "nonexistent-child" }, exec()),
    /not a direct child of this agent/,
  );
});

test("list_agents hides internal mnemon-* background agents in children and descendants scopes", async () => {
  const h = harness({
    children: [
      { id: "child-1", mode: "continuable", label: "worker" },
      { id: "mnemon-run-v1-abc", mode: "continuable", label: "worker" },
    ],
    descendants: [
      { id: "child-1", mode: "continuable", label: "worker", parentId: "parent-1", depth: 1 },
      {
        id: "mnemon-run-v1-abc",
        mode: "continuable",
        label: "worker",
        parentId: "parent-1",
        depth: 1,
      },
      {
        id: "internal-grandchild",
        mode: "continuable",
        label: "worker",
        parentId: "mnemon-run-v1-abc",
        depth: 2,
      },
    ],
    agents: {
      get: (id) =>
        id === "child-1" || id === "mnemon-run-v1-abc" ? { status: "running" } : undefined,
    },
  });
  const list = h.tools.get("list_agents");
  const children = await list.execute({}, exec());
  assert.deepEqual(
    children.map((row) => row.id),
    ["child-1"],
  );
  const descendants = await list.execute({ scope: "descendants" }, exec());
  assert.deepEqual(
    descendants.map((row) => row.id),
    ["child-1"],
  );
  // Label resolution in send_message also ignores mnemon-* so "worker" stays unambiguous.
  await h.tools.get("send_message").execute({ agent: "worker", message: "status?" }, exec());
  assert.equal(h.getSent().id, "child-1");
});

test("send_message and list_agents presentResult consume ToolResult without rendering undefined", async () => {
  const h = harness({ names: { "child-1": "worker-a" } });

  const sendTool = h.tools.get("send_message");
  const sendOut = await sendTool.execute({ agent: "child-1", message: "hi" }, exec());
  const sendMeta = sendTool.output.presentationMeta({ agent: "child-1" }, sendOut);
  const sendContent = sendTool.output.render({ agent: "child-1" }, sendOut);
  const sendCard = sendTool.presentResult(
    { agent: "child-1" },
    { content: sendContent, isError: false, meta: sendMeta },
  );
  assert.equal(sendCard.card, "generic");
  assert.equal(sendCard.title, "Message delivered");
  assert.equal(sendCard.content[0].text, "message-1 → child-1");
  assert.doesNotMatch(sendCard.content[0].text, /undefined/);

  // Content-only ToolResult fallback (no meta) also avoids "undefined".
  const sendContentOnly = sendTool.presentResult(
    { agent: "child-1" },
    { content: sendContent, isError: false },
  );
  assert.match(sendContentOnly.content[0].text, /message message-1 delivered to child-1/);
  assert.doesNotMatch(sendContentOnly.content[0].text, /undefined/);
  assert.equal(
    sendTool.presentResult({ agent: "child-1" }, { content: [], isError: true }),
    undefined,
  );

  const listTool = h.tools.get("list_agents");
  const listOut = await listTool.execute({}, exec());
  const listContent = listTool.output.render({}, listOut);
  const listCard = listTool.presentResult({}, { content: listContent, isError: false });
  assert.equal(listCard.card, "generic");
  assert.equal(listCard.title, "Sessions");
  assert.match(listCard.content[0].text, /child-1 \[running\] — worker-a \(worker\)/);
  assert.doesNotMatch(listCard.content[0].text, /undefined/);

  const inspectContent = [{ type: "text", text: "child-1 (worker) [running · native]" }];
  const inspectCard = listTool.presentResult(
    { agent: "child-1" },
    { content: inspectContent, isError: false },
  );
  assert.equal(inspectCard.title, "Progress: child-1");
  assert.equal(inspectCard.content[0].text, "child-1 (worker) [running · native]");
  assert.doesNotMatch(inspectCard.content[0].text, /undefined/);
  assert.equal(listTool.presentResult({}, { content: [], isError: true }), undefined);
});

test("list_agents reads each child session log at most once in roster and settled inspection", async () => {
  const openCounts = new Map();
  const tools = new Map();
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
    on() {
      return () => {};
    },
    subagents: {
      async listChildren() {
        return [
          { id: "child-a", mode: "continuable", label: "scout" },
          { id: "child-b", mode: "continuable", label: "impl" },
        ];
      },
    },
    agents: { get: () => undefined },
    sessionPersistence: {
      async open(id) {
        openCounts.set(id, (openCounts.get(id) ?? 0) + 1);
        return {
          read: async () => ({
            events: [
              { type: "session/title", data: { title: `name-${id}` } },
              {
                type: "assistant/message",
                time: 5_000,
                data: {
                  usage: { inputTokens: 12_000, outputTokens: 2_000 },
                  message: { content: [{ type: "text", text: `tail-${id}` }] },
                },
              },
            ],
          }),
          close: async () => {},
        };
      },
    },
  };
  apply(ctx);
  const list = tools.get("list_agents");

  const roster = await list.execute({}, exec());
  assert.equal(roster.length, 2);
  assert.equal(roster[0].name, "name-child-a");
  assert.equal(roster[1].name, "name-child-b");
  assert.equal(openCounts.get("child-a"), 1, "roster must open child-a log once");
  assert.equal(openCounts.get("child-b"), 1, "roster must open child-b log once");

  openCounts.clear();
  const detail = await list.execute({ agent: "child-a" }, exec());
  assert.equal(detail.kind, "inspection");
  assert.equal(detail.name, "name-child-a");
  assert.equal(detail.usageBrief, "ctx12k out2k");
  assert.equal(detail.textTail, "tail-child-a");
  assert.equal(openCounts.get("child-a"), 1, "settled inspection must open child-a log once");
});

test("send_message is non-concurrent-safe to prevent send_message + wait_agent races", () => {
  const h = harness();
  assert.equal(h.tools.get("send_message").isConcurrencySafe(), false);
});

test("send_message trims target and resolves lead, sibling, and grandchild paths via resolveName without direct-child filtering", async () => {
  const h = harness({
    children: [{ id: "child-1", mode: "continuable", label: "worker" }],
    resolveName: async (_sender, name) => {
      const table = {
        lead: "root-lead-id",
        sibling: "sibling-session-id",
        "coord/worker": "grandchild-session-id",
      };
      if (table[name] !== undefined) return table[name];
      if (name.includes("/")) throw new Error(`unknown agent ${name}`);
      // Match real DSH resolveName: echo unmatched single tokens unchanged.
      return name;
    },
  });
  const send = h.tools.get("send_message");

  await send.execute({ agent: "  lead  ", message: "status" }, exec());
  assert.equal(h.getSent().id, "root-lead-id");

  await send.execute({ agent: " sibling ", message: "sync" }, exec());
  assert.equal(h.getSent().id, "sibling-session-id");

  await send.execute({ agent: "coord/worker", message: "hello grandchild" }, exec());
  assert.equal(h.getSent().id, "grandchild-session-id");

  // Trimmed " parent " still resolves to parentSession.
  const child = { id: "child-1", session: { header: { parentSession: "parent-1" } } };
  await send.execute(
    { agent: " parent ", message: "question" },
    { agent: child, signal: new AbortController().signal },
  );
  assert.equal(h.getSent().id, "parent-1");
});

test("resolveChildRef matches durable session/title non-slug names and rejects ambiguous titles", async () => {
  const h = harness({
    children: [
      { id: "child-1", mode: "continuable", label: "reviewer-label" },
      { id: "child-2", mode: "continuable", label: "architect-label" },
    ],
    names: {
      "child-1": "代码审查",
      "child-2": "架构设计",
    },
    // Real DSH resolveName echoes unmatched single tokens verbatim as SessionId(name)
    // rather than throwing; send_message must still fall through to direct-child
    // title/label resolution instead of short-circuiting on the echoed token.
    resolveName: async (_sender, name) => {
      if (name.includes("/")) throw new Error(`unknown agent ${name}`);
      return name;
    },
  });

  await h.tools.get("send_message").execute({ agent: "代码审查", message: "check PR" }, exec());
  assert.equal(h.getSent().id, "child-1");

  await h.tools
    .get("send_message")
    .execute({ agent: "architect-label", message: "review design" }, exec());
  assert.equal(h.getSent().id, "child-2");

  // An unknown raw session id echoed by resolveName passes through to sendMessage unchanged.
  await h.tools
    .get("send_message")
    .execute({ agent: "raw-peer-session-id", message: "hello peer" }, exec());
  assert.equal(h.getSent().id, "raw-peer-session-id");

  const inspected = await h.tools.get("list_agents").execute({ agent: "架构设计" }, exec());
  assert.equal(inspected.kind, "inspection");
  assert.equal(inspected.id, "child-2");

  // Duplicate durable titles must fail loud as ambiguous even when resolveName echoes.
  const dup = harness({
    children: [
      { id: "child-1", mode: "continuable", label: "worker" },
      { id: "child-2", mode: "continuable", label: "worker" },
    ],
    names: {
      "child-1": "Same Title",
      "child-2": "Same Title",
    },
    resolveName: async (_sender, name) => name,
  });
  await assert.rejects(
    () => dup.tools.get("send_message").execute({ agent: "Same Title", message: "hi" }, exec()),
    /ambiguous child title/,
  );
});

test("list_agents omits undefined label/position fields for lossless JSON and renders unlabelled external rows cleanly", async () => {
  const h = harness({
    children: [
      { id: "ext-unlabelled", mode: "external", status: "running", activity: "running" },
      {
        id: "ext-named-only",
        mode: "external",
        name: "codex-worker",
        status: "running",
        activity: "running",
      },
    ],
    agents: {
      get: (id) =>
        id === "ext-unlabelled" || id === "ext-named-only" ? { status: "running" } : undefined,
    },
  });
  const listTool = h.tools.get("list_agents");

  const roster = await listTool.execute({}, exec());
  assert.equal(roster.length, 2);
  assert.equal(Object.hasOwn(roster[0], "label"), false);
  assert.equal(Object.hasOwn(roster[1], "label"), false);
  const { content: rosterContent } = assertToolOutputContract(listTool, {}, roster);
  assert.match(rosterContent[0].text, /ext-unlabelled \[running\] — \(unlabelled\)/);
  assert.match(rosterContent[0].text, /ext-named-only \[running\] — codex-worker/);
  assert.doesNotMatch(rosterContent[0].text, /\bundefined\b/);

  // Named-only unlabelled inspection also satisfies closed schema and avoids `undefined` in title.
  const inspection = await listTool.execute({ agent: "codex-worker" }, exec());
  const { content: inspContent } = assertToolOutputContract(
    listTool,
    { agent: "codex-worker" },
    inspection,
  );
  assert.doesNotMatch(inspContent[0].text, /\bundefined\b/);
  assert.match(inspContent[0].text, /^codex-worker \(ext-named-only\)/);

  // Descendants with missing parentId/depth must not emit own `parent: undefined` or `depth: undefined`.
  const hDesc = harness({
    descendants: [
      { id: "ext-unlabelled", mode: "external", status: "running", activity: "running" },
      { id: "diag-no-pos", kind: "diagnostic", reason: "corrupt" },
      { id: "diag-no-reason", kind: "diagnostic" },
    ],
    agents: {
      get: (id) => (id === "ext-unlabelled" ? { status: "running" } : undefined),
    },
  });
  const descTool = hDesc.tools.get("list_agents");
  const desc = await descTool.execute({ scope: "descendants" }, exec());
  assert.equal(desc.length, 3);
  for (const row of desc) {
    assert.equal(Object.hasOwn(row, "parent"), false);
    assert.equal(Object.hasOwn(row, "depth"), false);
    assert.equal(Object.hasOwn(row, "label"), false);
  }
  const { content: descContent } = assertToolOutputContract(
    descTool,
    { scope: "descendants" },
    desc,
  );
  assert.doesNotMatch(descContent[0].text, /\bundefined\b/);
  assert.match(descContent[0].text, /diag-no-reason \[diagnostic: unknown\]/);

  // send_message output also satisfies its closed output contract.
  const sendTool = h.tools.get("send_message");
  const sent = await sendTool.execute({ agent: "ext-unlabelled", message: "hello" }, exec());
  assertToolOutputContract(sendTool, { agent: "ext-unlabelled", message: "hello" }, sent);
});
