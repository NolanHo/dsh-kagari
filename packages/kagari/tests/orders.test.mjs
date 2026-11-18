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
  risk: "normal",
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
  assert.match(line, /W-1 open risk=normal/);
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

import { deliver, extractReport } from "../presets/kagari/plugins/orders/lib/gate.js";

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
    };
    const { apply } = await import("../presets/kagari/plugins/orders/index.js");
    apply(ctx, { base });
    const store = createOrderStore({ sessionId: "session-x", base });
    const order = await store.create(validInput(), { parent: "session-x" });
    await store.transition(order.id, "working", { childId: "child-7" });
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
