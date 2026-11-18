import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addComment,
  attachReport,
  createOrder,
  renderCard,
  scopeViolations,
  summarize,
  transition,
  validateOrderInput,
  validateReport,
} from "../presets/kagari/plugins/orders/lib/order.js";
import { createOrderStore } from "../presets/kagari/plugins/orders/lib/store.js";

const validInput = () => ({
  goal: "Ship the order store",
  acceptance: [
    { claim: "tests pass", verify: { kind: "command", spec: "node --test tests/orders.test.mjs" } },
  ],
  writeSet: ["packages/kagari/presets/kagari/plugins/orders/"],
  risk: "low",
});

test("accepts a complete order payload", () => {
  assert.deepEqual(validateOrderInput(validInput()), { ok: true, errors: [] });
});

test("rejects a missing goal, acceptance, write set, or risk", () => {
  for (const field of ["goal", "acceptance", "writeSet", "risk"]) {
    const input = validInput();
    delete input[field];
    const result = validateOrderInput(input);
    assert.equal(result.ok, false, field);
    assert.ok(
      result.errors.some((error) => error.includes(field)),
      `${field}: ${result.errors}`,
    );
  }
});

test("rejects an acceptance item without an executable verify", () => {
  const input = validInput();
  input.acceptance = [{ claim: "looks right" }];
  const result = validateOrderInput(input);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("verify")));
});

test("rejects an unknown verify kind", () => {
  const input = validInput();
  input.acceptance[0].verify.kind = "vibes";
  assert.equal(validateOrderInput(input).ok, false);
});

test("treats an empty write set as read-only rather than invalid", () => {
  const input = validInput();
  input.writeSet = [];
  assert.equal(validateOrderInput(input).ok, true);
});

test("complete reports must carry verification; blocked reports may not", () => {
  assert.equal(validateReport({ status: "complete", verification: [] }).ok, false);
  assert.equal(validateReport({ status: "blocked", verification: [] }).ok, true);
  assert.equal(
    validateReport({ status: "complete", verification: ["node --test → pass"] }).ok,
    true,
  );
});

test("the state machine allows only declared transitions", () => {
  const order = createOrder(validInput(), { id: "W-1", parent: "s-1", now: 1 });
  const working = transition(order, "working", { now: 2 });
  assert.equal(working.state, "working");
  assert.equal(working.revision, order.revision + 1);
  assert.throws(() => transition(order, "done"), /cannot move from open to done/);
  const done = transition(working, "done", { now: 3 });
  assert.throws(() => transition(done, "working"), /cannot move from done/);
});

test("comments append with monotonic ids and reject unknown kinds", () => {
  const order = createOrder(validInput(), { id: "W-1", parent: "s-1" });
  const first = addComment(order, { author: "dispatcher", kind: "note", body: "start" });
  const second = addComment(first, { author: "s-2", kind: "question", body: "which branch?" });
  assert.deepEqual(
    second.comments.map((comment) => comment.id),
    [1, 2],
  );
  assert.throws(
    () => addComment(order, { author: "x", kind: "shout", body: "hi" }),
    /unknown comment kind/,
  );
});

test("attaching an invalid report is refused", () => {
  const order = createOrder(validInput(), { id: "W-1", parent: "s-1" });
  assert.throws(
    () => attachReport(order, { status: "complete", verification: [] }),
    /verification/,
  );
});

test("the identity card carries the contract the child needs", () => {
  const order = createOrder(validInput(), {
    id: "W-7",
    parent: "s-1",
    role: "implementer",
    model: "deepseek-flash",
  });
  const card = renderCard(order, { cwd: "/tmp/work", unread: 2 });
  for (const fragment of [
    "ORDER W-7",
    "implementer",
    "deepseek-flash",
    "Ship the order store",
    "verify: command",
    "You may write",
    "unread",
    "verification",
  ]) {
    assert.ok(card.includes(fragment), fragment);
  }
});

test("a read-only order says so instead of listing nothing", () => {
  const input = validInput();
  input.writeSet = [];
  const card = renderCard(createOrder(input, { id: "W-8", parent: "s-1" }), {});
  assert.match(card, /read-only/);
});

test("summaries name the state, the risk, and the last comment", () => {
  const order = addComment(createOrder(validInput(), { id: "W-1", parent: "s-1" }), {
    author: "dispatcher",
    kind: "note",
    body: "kicking off",
  });
  const line = summarize(order);
  assert.match(line, /W-1 open risk=low/);
  assert.match(line, /kicking off/);
});

test("the store persists orders atomically and survives a reload", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-orders-"));
  try {
    const store = createOrderStore({ sessionId: "session-1", base, now: () => 1000 });
    const created = await store.create(validInput(), { parent: "session-1", role: "implementer" });
    assert.match(created.id, /^W-19700101-[0-9a-f]{6}$/);
    assert.equal(created.state, "open");

    await store.transition(created.id, "working");
    await store.comment(created.id, { author: "dispatcher", kind: "note", body: "go" });

    const reopened = createOrderStore({ sessionId: "session-1", base });
    const loaded = await reopened.get(created.id);
    assert.equal(loaded.state, "working");
    assert.equal(loaded.comments.length, 1);
    assert.equal((await reopened.list()).length, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("two sessions keep separate order directories", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-orders-"));
  try {
    const a = createOrderStore({ sessionId: "session-a", base });
    const b = createOrderStore({ sessionId: "session-b", base });
    await a.create(validInput(), { parent: "session-a" });
    assert.equal((await a.list()).length, 1);
    assert.equal((await b.list()).length, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Delivery gate: a settlement is evidence only when it carries a report ---

import {
  deliver,
  extractReport,
  recordScopeCheck,
} from "../presets/kagari/plugins/orders/lib/gate.js";

/** Finish one review order for `orderId`, satisfying the low-risk requirement. */
async function reviewOnce(store, orderId) {
  const review = await store.create({ ...validInput(), reviews: orderId }, { parent: "s-1" });
  const working = await store.transition(review.id, "working");
  await store.report(review.id, {
    status: "complete",
    verification: ["read the diff"],
    verdict: "APPROVED",
  });
  await store.update(review.id, (current) => transition(current, "done"));
  return working;
}

const settledReport = (overrides = {}) => ({
  status: "complete",
  verification: ["node --test → pass"],
  ...overrides,
});

test("extracts the report from a fenced block", () => {
  const text = [
    "Done. Here is the report:",
    "```json",
    JSON.stringify(settledReport()),
    "```",
  ].join("\n");
  assert.deepEqual(extractReport(text), settledReport());
});

test("extracts a bare trailing object and ignores prose braces", () => {
  const text = `Changed {two} files.\n${JSON.stringify(settledReport({ commit: "abc" }))}`;
  assert.equal(extractReport(text).commit, "abc");
});

test("returns undefined when the closing text carries no report", () => {
  assert.equal(extractReport("shipped it"), undefined);
  assert.equal(extractReport(""), undefined);
  assert.equal(extractReport(undefined), undefined);
});

test("a complete report with evidence moves the order to done", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-gate-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create(validInput(), { parent: "s-1" });
    const working = await store.transition(order.id, "working", { childId: "child-9" });
    const review = await store.create({ ...validInput(), reviews: working.id }, { parent: "s-1" });
    await store.transition(review.id, "working");
    await store.report(review.id, {
      status: "complete",
      verification: ["read the diff"],
      verdict: "APPROVED",
    });
    await store.update(review.id, (current) => transition(current, "done"));
    const result = await deliver(store, working.id, JSON.stringify(settledReport()));
    assert.equal(result.outcome, "done");
    assert.equal(result.order.state, "done");
    assert.equal(result.order.report.verification.length, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a settlement without a report leaves the order working and records why", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-gate-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create(validInput(), { parent: "s-1" });
    await store.transition(order.id, "working");
    const result = await deliver(store, order.id, "all good, trust me");
    assert.equal(result.outcome, "missing-report");
    assert.equal(result.order.state, "working");
    assert.match(result.order.comments.at(-1).body, /without a report/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a complete report without verification is rejected", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-gate-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create(validInput(), { parent: "s-1" });
    await store.transition(order.id, "working");
    const result = await deliver(
      store,
      order.id,
      JSON.stringify(settledReport({ verification: [] })),
    );
    assert.equal(result.outcome, "invalid-report");
    assert.equal(result.order.state, "working");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a blocked report is recorded but does not finish the order", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-gate-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create(validInput(), { parent: "s-1" });
    await store.transition(order.id, "working");
    const result = await deliver(
      store,
      order.id,
      JSON.stringify({ status: "blocked", verification: [] }),
    );
    assert.equal(result.outcome, "blocked");
    assert.equal(result.order.state, "working");
    assert.equal(result.order.report.status, "blocked");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the plugin watches settlement and finishes the matching order", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-gate-"));
  try {
    let handler;
    const ctx = {
      effect: (factory) => {
        factory();
        return () => {};
      },
      on: (event, listener) => {
        if (event === "subagent/end") handler = listener;
        return () => {};
      },
      tools: { register: () => {} },
      logger: { warn: () => {} },
    };
    const { apply } = await import("../presets/kagari/plugins/orders/index.js");
    apply(ctx, { base });
    const store = createOrderStore({ sessionId: "session-x", base });
    const order = await store.create(validInput(), { parent: "session-x" });
    await store.transition(order.id, "working", { childId: "child-7" });
    const review = await store.create(
      { ...validInput(), reviews: order.id },
      { parent: "session-x" },
    );
    await store.transition(review.id, "working");
    await store.report(review.id, {
      status: "complete",
      verification: ["read the diff"],
      verdict: "APPROVED",
    });
    await store.update(review.id, (current) => transition(current, "done"));
    handler({
      parentSessionId: "session-x",
      id: "child-7",
      lastAssistantMessage: [{ type: "text", text: JSON.stringify(settledReport()) }],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const settled = await createOrderStore({ sessionId: "session-x", base }).get(order.id);
    assert.equal(settled.state, "done");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Thread tools: list, comment, and state changes across the two roles ---

async function toolHarness(base) {
  const tools = new Map();
  const ctx = {
    effect: (factory) => {
      factory();
      return () => {};
    },
    on: () => () => {},
    tools: { register: (tool) => tools.set(tool.name, tool) },
    logger: { warn: () => {} },
  };
  const { apply } = await import("../presets/kagari/plugins/orders/index.js");
  apply(ctx, { base });
  const call = (name, args, sessionId) =>
    tools.get(name).execute(args, { agent: { id: sessionId } });
  return { call, tools };
}

test("the dispatcher lists orders with unread counts", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-tools-"));
  try {
    const h = await toolHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create(validInput(), { parent: "boss" });
    await store.comment(order.id, { author: "kid", kind: "note", body: "hello" });
    const result = await h.call("order_list", {}, "boss");
    assert.equal(result.orders.length, 1);
    assert.equal(result.orders[0].id, order.id);
    assert.equal(result.orders[0].unread, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a child posts through the order file path and cannot post a verdict", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-tools-"));
  try {
    const h = await toolHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create(validInput(), { parent: "boss" });
    const file = join(store.dir, `${order.id}.json`);
    const posted = await h.call(
      "order_comment",
      { order_file: file, order_id: order.id, kind: "note", body: "working on it" },
      "kid",
    );
    assert.equal(posted.orderId, order.id);
    await assert.rejects(
      h.call(
        "order_comment",
        { order_file: file, order_id: order.id, kind: "verdict", body: "pass" },
        "kid",
      ),
      /note, question, answer/,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a child question blocks the order and the dispatcher's answer resumes it", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-tools-"));
  try {
    const h = await toolHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create(validInput(), { parent: "boss" });
    await store.transition(order.id, "working", { childId: "kid" });
    const file = join(store.dir, `${order.id}.json`);
    const asked = await h.call(
      "order_comment",
      { order_file: file, kind: "question", body: "which branch?" },
      "kid",
    );
    assert.equal(asked.state, "blocked");
    const answered = await h.call(
      "order_comment",
      { order_id: order.id, kind: "answer", body: "main" },
      "boss",
    );
    assert.equal(answered.state, "working");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("only the dispatcher may abort an order", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-tools-"));
  try {
    const h = await toolHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create(validInput(), { parent: "boss" });
    await store.transition(order.id, "working");
    const file = join(store.dir, `${order.id}.json`);
    await assert.rejects(
      h.call("order_state", { order_file: file, order_id: order.id, action: "abort" }, "kid"),
      /only the dispatcher/,
    );
    const aborted = await h.call(
      "order_state",
      { order_id: order.id, action: "abort", reason: "superseded" },
      "boss",
    );
    assert.equal(aborted.state, "aborted");
    const reloaded = await createOrderStore({ sessionId: "boss", base }).get(order.id);
    assert.match(reloaded.comments.at(-1).body, /superseded/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Team board writeback: the order finishes the plan row, never the reverse ---

async function writebackHarness(base, options = {}) {
  const tools = new Map();
  const updates = [];
  let settleHandler;
  const ctx = {
    effect: (factory) => {
      factory();
      return () => {};
    },
    on: (event, listener) => {
      if (event === "subagent/end") settleHandler = listener;
      return () => {};
    },
    tools: { register: (tool) => tools.set(tool.name, tool) },
    agents: { get: (id) => (id === "boss" ? { id } : undefined) },
    ...(options.teams === false
      ? {}
      : {
          agentTeams: {
            getTask: () => ({
              id: "task-1",
              revision: 3,
              status: options.taskStatus ?? "in_progress",
            }),
            updateTask: async (_agent, request) => {
              updates.push(request);
              return request;
            },
          },
        }),
    logger: { warn: () => {} },
  };
  const { apply } = await import("../presets/kagari/plugins/orders/index.js");
  apply(ctx, { base });
  return {
    updates,
    call: (name, args, sessionId) => tools.get(name).execute(args, { agent: { id: sessionId } }),
    settle: (info) => settleHandler(info),
  };
}

test("finishing an order completes its team task", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-task-"));
  try {
    const h = await writebackHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create({ ...validInput(), taskId: "task-1" }, { parent: "boss" });
    await store.transition(order.id, "working", { childId: "kid" });
    const review = await store.create({ ...validInput(), reviews: order.id }, { parent: "boss" });
    await store.transition(review.id, "working");
    await store.report(review.id, {
      status: "complete",
      verification: ["read the diff"],
      verdict: "APPROVED",
    });
    await store.update(review.id, (current) => transition(current, "done"));
    await h.call("order_list", {}, "boss");
    h.settle({
      parentSessionId: "boss",
      id: "kid",
      lastAssistantMessage: [
        {
          type: "text",
          text: JSON.stringify({ status: "complete", verification: ["node --test → pass"] }),
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const settled = await createOrderStore({ sessionId: "boss", base }).get(order.id);
    assert.equal(settled.state, "done");
    assert.equal(h.updates.length, 1);
    assert.equal(h.updates[0].action, "complete");
    assert.equal(h.updates[0].taskId, "task-1");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a revision conflict on the team task is recorded, not fatal", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-task-"));
  try {
    const h = await writebackHarness(base);
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create({ ...validInput(), taskId: "task-1" }, { parent: "boss" });
    await store.transition(order.id, "working");
    const aborted = await h.call(
      "order_state",
      { order_id: order.id, action: "abort", reason: "superseded" },
      "boss",
    );
    assert.equal(aborted.state, "aborted");
    assert.equal(h.updates.length, 1);
    assert.equal(h.updates[0].action, "release");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Risk grades the review requirement ---

test("a normal order waits for two independent reviews", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-reviews-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create({ ...validInput(), risk: "normal" }, { parent: "s-1" });
    await store.transition(order.id, "working");
    const pending = await deliver(store, order.id, JSON.stringify(settledReport()));
    assert.equal(pending.outcome, "awaiting-reviews");
    assert.equal(pending.missing, 2);
    assert.equal(pending.order.state, "working");

    for (const axis of ["contract", "quality"]) {
      const review = await store.create({ ...validInput(), reviews: order.id }, { parent: "s-1" });
      await store.transition(review.id, "working");
      await deliver(store, review.id, JSON.stringify({ ...settledReport(), verdict: "APPROVED" }));
    }
    const finished = await deliver(store, order.id, JSON.stringify(settledReport()));
    assert.equal(finished.outcome, "done");
    assert.equal(finished.order.state, "done");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a high-risk order needs a third falsifier", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-reviews-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create({ ...validInput(), risk: "high" }, { parent: "s-1" });
    await store.transition(order.id, "working");
    const pending = await deliver(store, order.id, JSON.stringify(settledReport()));
    assert.equal(pending.missing, 3);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a blocked report never waits on reviews", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-reviews-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create({ ...validInput(), risk: "high" }, { parent: "s-1" });
    await store.transition(order.id, "working");
    const result = await deliver(
      store,
      order.id,
      JSON.stringify({ status: "blocked", verification: [] }),
    );
    assert.equal(result.outcome, "blocked");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the last review finishes the reviewed order without a second dispatch", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-reviews-"));
  try {
    const h = await writebackHarness(base, { teams: false });
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create({ ...validInput(), risk: "normal" }, { parent: "boss" });
    await store.transition(order.id, "working", { childId: "kid" });
    await deliver(store, order.id, JSON.stringify(settledReport()));
    for (const axis of ["contract", "quality"]) {
      const review = await store.create({ ...validInput(), reviews: order.id }, { parent: "boss" });
      await store.transition(review.id, "working", { childId: `rev-${axis}` });
      h.settle({
        parentSessionId: "boss",
        id: `rev-${axis}`,
        lastAssistantMessage: [
          { type: "text", text: JSON.stringify({ ...settledReport(), verdict: "APPROVED" }) },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const settled = await createOrderStore({ sessionId: "boss", base }).get(order.id);
    assert.equal(settled.state, "done");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Regressions: the store must not serve state another writer already moved ---

test("a comment reaches an order another store instance just created", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-regress-"));
  try {
    const h = await toolHarness(base);
    // Simulate the dispatcher: the plugin's store is created first, then spawn's
    // own store instance creates an order behind it.
    await h.call("order_list", {}, "boss");
    const dispatcherStore = createOrderStore({ sessionId: "boss", base });
    const order = await dispatcherStore.create(validInput(), { parent: "boss" });
    const posted = await h.call(
      "order_comment",
      { order_id: order.id, kind: "note", body: "late" },
      "boss",
    );
    assert.equal(posted.orderId, order.id);
    assert.equal(posted.comments, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a child's comment survives the dispatcher's next write", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-regress-"));
  try {
    const h = await toolHarness(base);
    const dispatcherStore = createOrderStore({ sessionId: "boss", base });
    const order = await dispatcherStore.create(validInput(), { parent: "boss" });
    await dispatcherStore.transition(order.id, "working", { childId: "kid" });
    const file = join(dispatcherStore.dir, `${order.id}.json`);
    await h.call(
      "order_comment",
      { order_file: file, kind: "question", body: "which branch?" },
      "kid",
    );
    await h.call("order_comment", { order_id: order.id, kind: "answer", body: "main" }, "boss");
    const reloaded = await createOrderStore({ sessionId: "boss", base }).get(order.id);
    assert.deepEqual(
      reloaded.comments.map((comment) => `${comment.id}:${comment.kind}`),
      ["1:question", "2:answer"],
    );
    assert.equal(reloaded.state, "working");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a team task failure is written to the thread and does not roll the order back", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-regress-"));
  try {
    const warnings = [];
    const tools = new Map();
    const ctx = {
      effect: (factory) => {
        factory();
        return () => {};
      },
      on: () => () => {},
      tools: { register: (tool) => tools.set(tool.name, tool) },
      agents: { get: (id) => ({ id }) },
      get: (name) =>
        name === "agentTeams"
          ? {
              getTask: () => ({ id: "task-1", revision: 2, status: "in_progress" }),
              updateTask: async () => {
                throw new Error("revision conflict");
              },
            }
          : undefined,
      logger: { warn: (...args) => warnings.push(args) },
    };
    const { apply } = await import("../presets/kagari/plugins/orders/index.js");
    apply(ctx, { base });
    const store = createOrderStore({ sessionId: "boss", base });
    const order = await store.create({ ...validInput(), taskId: "task-1" }, { parent: "boss" });
    await store.transition(order.id, "working");
    const result = await tools
      .get("order_state")
      .execute(
        { order_id: order.id, action: "abort", reason: "superseded" },
        { agent: { id: "boss" } },
      );
    assert.equal(result.state, "aborted");
    const reloaded = await createOrderStore({ sessionId: "boss", base }).get(order.id);
    assert.match(reloaded.comments.at(-1).body, /not updated/);
    assert.match(reloaded.comments.at(-1).body, /revision conflict/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// --- Write-set check: a fact on the thread, never a refused delivery ---

test("paths outside the write set are reported, paths inside are not", () => {
  assert.deepEqual(scopeViolations(["a/b.ts", "a/c/d.ts", "lib/x.js"], ["a"]), ["lib/x.js"]);
  assert.deepEqual(
    scopeViolations(["a/b.ts"], []),
    ["a/b.ts"],
    "an empty write set means read-only",
  );
  assert.deepEqual(scopeViolations(["a"], ["a"]), [], "the prefix itself is in scope");
});

test("a settled child with out-of-scope changes leaves an event and still finishes", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-scope-"));
  try {
    const store = createOrderStore({ sessionId: "s-1", base });
    const order = await store.create(validInput(), { parent: "s-1", cwd: "/tmp", base: "abc123" });
    await store.transition(order.id, "working", { childId: "kid" });
    const review = await store.create({ ...validInput(), reviews: order.id }, { parent: "s-1" });
    await store.transition(review.id, "working");
    await store.report(review.id, {
      status: "complete",
      verification: ["read the diff"],
      verdict: "APPROVED",
    });
    await store.update(review.id, (current) => transition(current, "done"));
    const result = await deliver(store, order.id, JSON.stringify(settledReport()));
    assert.equal(result.outcome, "done");
    const violations = await recordScopeCheck(store, result.order, [
      "packages/kagari/presets/kagari/plugins/orders/lib/order.js",
      "elsewhere/y.js",
    ]);
    assert.deepEqual(violations, ["elsewhere/y.js"]);
    const reloaded = await store.get(order.id);
    assert.equal(reloaded.state, "done", "the check never refuses delivery");
    assert.match(reloaded.comments.at(-1).body, /write-set check/);
    assert.match(reloaded.comments.at(-1).body, /elsewhere\/y\.js/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
