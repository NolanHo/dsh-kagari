import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import {
  WakeLedger,
  __setSharedLedger,
  wakeMessageId,
} from "../presets/kagari/plugins/lib/wake-ledger.js";
import {
  ChildWatchStore,
  __setSharedWatches,
  sharedWatches,
} from "../presets/kagari/plugins/lib/watch.js";
import {
  ScanIndex,
  __setSharedScanIndex,
  sharedScanIndex,
} from "../presets/kagari/plugins/lib/scan-index.js";
import { apply, wakeTick } from "../presets/kagari/plugins/wake/index.js";
import { apply as applyWakeSupervisor } from "../src/wake-supervisor.js";
import { tempPath } from "./tmp-path.mjs";

__setSharedWatches(new ChildWatchStore(tempPath("kagari-watches-wake.json")));

function ledgerFor(name) {
  const ledger = new WakeLedger(tempPath(`wake-${name}.json`));
  __setSharedLedger(ledger);
  return ledger;
}

let storeSeq = 0;

function harness({ failDelivery = false, events = [] } = {}) {
  storeSeq += 1;
  __setSharedWatches(new ChildWatchStore(tempPath(`kagari-watches-wake-${storeSeq}.json`)));
  __setSharedScanIndex(new ScanIndex(tempPath(`kagari-scan-${storeSeq}.json`)));
  const handlers = new Map();
  const delivered = [];
  const removed = [];
  let enqueueCalls = 0;
  const parent = {
    id: "parent-1",
    status: "idle",
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(messageId) {
        removed.push(messageId);
        return true;
      },
    },
    followup(message) {
      enqueueCalls += 1;
      if (failDelivery) throw new Error("inbox rejected");
      delivered.push(message);
    },
  };
  const child = { id: "child-1", session: { header: { parentSession: "parent-1" } } };
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name);
        const index = current === undefined ? -1 : current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: { get: (id) => (id === "parent-1" ? parent : id === "child-1" ? child : undefined) },
    sessionPersistence: {
      open: async () => ({
        header: { parentSession: "parent-1" },
        inheritedEventCount: 0,
        read: async (offset = 0) => ({ events: events.slice(offset) }),
        close: async () => {},
      }),
      list: async () => [],
    },
  };
  const api = apply(ctx, { tickMs: 1e9, graceMs: 0 });
  // The host row records every settlement notice; the preset keeps only the
  // read-harvest queue. Mount both, as the shipped composition does.
  applyWakeSupervisor(ctx, { tickMs: 1e9, graceMs: 0 });
  return {
    ctx,
    api,
    handlers,
    delivered,
    removed,
    parent,
    enqueueCalls: () => enqueueCalls,
    fire: (name, ...args) => {
      let result;
      for (const handler of handlers.get(name) ?? []) result = handler(...args);
      return result;
    },
  };
}

async function settle(h, ledger) {
  h.fire("subagent/start", { id: "child-1" });
  h.fire("subagent/end", { id: "child-1", stopReason: "completed" });
  await new Promise((resolve) => setImmediate(resolve));
  return ledger.all()[0];
}

test("records an AgentPort child settlement from its own session log", async () => {
  // An external child emits no per-turn `subagent/end`: its watch, plus the
  // `turn/end` in its own log, is the only durable settlement statement.
  const ledger = ledgerFor("watch-external");
  // Real clock values: the ledger escalates settlements older than 24h, and a
  // synthetic epoch would look ancient.
  const now = Date.now();
  const events = [
    { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
    { type: "turn/end", time: now - 1_000, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const h = harness({ events });
  const watches = sharedWatches();
  watches.open({
    parentId: "parent-1",
    childId: "external-1",
    startedAt: now - 120_000,
    provider: "agentport:omp",
  });

  await h.api.observeWatches();

  const entries = ledger.all().filter((entry) => entry.childId === "external-1");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "pending");
  assert.equal(entries[0].turn, 1);
  assert.equal(entries[0].outcome, "success");
  const record = watches.get("external-1");
  assert.notEqual(record, undefined, "the record survives for a later turn");
  assert.equal(record.since, entries[0].settledAt, "the next epoch starts after this settlement");
  assert.equal(record.settledAt, undefined, "the epoch advanced");

  // A second pass over the same log must not record the settlement twice.
  await h.api.observeWatches();
  assert.equal(ledger.all().filter((entry) => entry.childId === "external-1").length, 1);

  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.deepEqual(delivered, ["external-1"]);
});

test("keeps watching a child whose log carries no settlement yet", async () => {
  const ledger = ledgerFor("watch-running");
  const events = [
    { type: "turn/start", time: 100, data: { turn: 1 } },
    { type: "tool/call", time: 150, data: { name: "bash" } },
  ];
  const h = harness({ events });
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "running-1", startedAt: 0 });

  await h.api.observeWatches();

  assert.deepEqual(
    ledger.all().filter((entry) => entry.childId === "running-1"),
    [],
  );
  assert.notEqual(watches.get("running-1"), undefined, "an unsettled child stays watched");
  assert.equal(watches.get("running-1").wakeOffset, 2, "the next pass reads only the new suffix");
});

test("records pending and delivers one deterministic wake", async () => {
  const ledger = ledgerFor("deliver");
  const h = harness();
  const entry = await settle(h, ledger);
  assert.equal(ledger.pendingCount("parent-1"), 1);
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.deepEqual(delivered, ["child-1"]);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].id, wakeMessageId(entry));
  assert.equal(entry.status, "delivered");
  await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.equal(h.delivered.length, 1, "a delivered settlement never wakes twice");
});

test("failed deliveries back off and escalate after max attempts", async () => {
  const ledger = ledgerFor("fail");
  const h = harness({ failDelivery: true });
  const entry = await settle(h, ledger);
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 });
  assert.equal(entry.attempts, 1);
  assert.ok(entry.nextAttemptAt > Date.now(), "failure schedules backoff");
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 });
  assert.equal(entry.attempts, 1, "immediate retry is blocked by backoff");
  entry.nextAttemptAt = 0;
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 });
  assert.equal(entry.attempts, 2);
  entry.nextAttemptAt = 0;
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 });
  assert.equal(entry.status, "escalated");
  assert.equal(ledger.pendingCount("parent-1"), 1, "escalated stays visible");
  entry.nextAttemptAt = 0;
  await wakeTick(h.ctx, ledger, { graceMs: 0, maxAttempts: 3 });
  assert.equal(entry.attempts, 3, "escalated entries stop waking");
});

test("collected settlements stop waking", async () => {
  const ledger = ledgerFor("collected");
  const h = harness();
  await settle(h, ledger);
  ledger.markCollected("parent-1", "child-1");
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.deepEqual(delivered, []);
  assert.equal(h.delivered.length, 0);
});

test("stale pending entries escalate when the parent never returns", async () => {
  const ledger = ledgerFor("stale");
  await settle(harness(), ledger);
  ledger.escalateStale(Date.now() + 25 * 60 * 60 * 1000, 24 * 60 * 60 * 1000);
  const entry = ledger.all()[0];
  assert.equal(entry.status, "escalated");
  assert.equal(ledger.pendingCount("parent-1"), 1);
});

test("startup scan seeds settlements persisted while the listener was absent", async () => {
  const ledger = ledgerFor("scan");
  const settledAt = Date.now() - 1_000;
  const snapshots = [
    {
      header: { id: "orphan-1", parentSession: "parent-1", createdAt: Date.now() },
      revision: "r2",
    },
  ];
  const h = harness();
  await h.api.ready;
  sharedScanIndex().set("orphan-1", "r1");
  h.ctx.sessionPersistence.list = async () => snapshots;
  h.ctx.sessionPersistence.open = async (id) => {
    if (id !== "orphan-1")
      return { header: {}, read: async () => ({ events: [] }), close: async () => {} };
    return {
      header: { parentSession: "parent-1" },
      read: async () => ({
        events: [{ type: "turn/start" }, { type: "turn/end", time: settledAt }],
      }),
      close: async () => {},
    };
  };
  ledger.floor = 0;
  const seeded = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(seeded, 1);
  const entry = ledger.all().find((candidate) => candidate.childId === "orphan-1");
  assert.equal(entry.settledAt, settledAt);
  assert.equal(entry.status, "pending");
});

test("a late listener cannot reopen a settlement already collected by turn", async () => {
  const ledger = ledgerFor("tombstone");
  const h = harness();
  ledger.markCollected("parent-1", "child-1", 7);
  await settle(h, ledger);
  const entry = ledger.all().find((candidate) => candidate.childId === "child-1");
  assert.equal(entry.status, "collected");
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.deepEqual(delivered, []);
});

test("a delivered-but-unsaved wake is not counted as an enqueue failure", async () => {
  const ledger = ledgerFor("delivered-unsaved");
  const h = harness();
  const entry = await settle(h, ledger);
  const realSave = ledger.save.bind(ledger);
  ledger.save = () => {
    throw new Error("disk full");
  };
  await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.equal(h.delivered.length, 1);
  assert.equal(entry.attempts, 0, "persistence failure is not an enqueue failure");
  assert.equal(entry.status, "delivered");
  assert.equal(ledger.dirty, true);
  ledger.save = realSave;
  ledger.flush();
  assert.equal(ledger.dirty, false);
});

test("startup scan ignores inherited turn/end history", async () => {
  const ledger = ledgerFor("scan-inherited");
  const h = harness();
  h.ctx.sessionPersistence.list = async () => [
    { header: { id: "orphan-2", parentSession: "parent-1", createdAt: Date.now() } },
  ];
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    inheritedEventCount: 2,
    read: async () => ({
      events: [
        { type: "turn/end", time: Date.now() - 1000, data: { turn: 0 } },
        { type: "turn/start", data: { turn: 1 } },
      ],
    }),
    close: async () => {},
  });
  ledger.floor = 0;
  const seeded = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(seeded, 0);
});

test("turn-less end after a read is suppressed by the collection watermark", async () => {
  const ledger = ledgerFor("watermark");
  const h = harness();
  ledger.markCollected("parent-1", "child-1", 5);
  await settle(h, ledger); // end event without turn, right after the read
  const entry = ledger
    .all()
    .find((candidate) => candidate.childId === "child-1" && candidate.turn === undefined);
  assert.ok(entry === undefined || entry.status === "collected");
  const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.deepEqual(delivered, []);
});

test("a read with a turn also collects an existing turn-less entry", async () => {
  const ledger = ledgerFor("merge-turnless");
  ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: 10 });
  ledger.markCollected("parent-1", "child-1", 9);
  assert.equal(ledger.pendingCount("parent-1"), 0);
});

test("a delivered settlement never absorbs the next turn", () => {
  const ledger = ledgerFor("next-turn");
  const now = Date.now();
  const first = ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: now });
  ledger.markDelivered(first);
  const second = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now + 3_000,
    turn: 2,
  });
  assert.notEqual(second, first, "a later turn wakes the parent again");
  assert.equal(second.status, "pending");
  assert.equal(second.turn, 2);
});

test("the same turn never wakes twice", () => {
  const ledger = ledgerFor("dupe");
  const now = Date.now();
  const first = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now,
    turn: 1,
  });
  const second = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now + 500,
    turn: 1,
  });
  assert.equal(second, first);
  assert.equal(ledger.all().length, 1);
  const other = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now + 60_000,
    turn: 2,
  });
  assert.notEqual(other, first, "a later turn is a new settlement");
});

test("a turn-less edge never absorbs a different turn by proximity", () => {
  // A turn-less entry can only come from an unreadable log; guessing that a
  // turn that lands moments later is the same settlement could swallow it, so
  // the two stay separate and the parent may see a second wake instead.
  const ledger = ledgerFor("edge-turn");
  const now = Date.now();
  const edge = ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: now });
  const keyed = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now + 200,
    turn: 3,
  });
  assert.notEqual(keyed, edge);
  assert.equal(ledger.all().length, 2);
});

test("a delivered settlement never absorbs the next turn", () => {
  const ledger = ledgerFor("next-turn");
  const now = Date.now();
  const first = ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: now });
  ledger.markDelivered(first);
  const second = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: now + 3_000,
    turn: 2,
  });
  assert.notEqual(second, first, "a later turn wakes the parent again");
  assert.equal(second.status, "pending");
  assert.equal(second.turn, 2);
});

test("turn-less collection removes only the newest pending settlement", () => {
  const ledger = ledgerFor("newest");
  ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: 10 });
  ledger.recordPending({ parentId: "parent-1", childId: "child-1", settledAt: 20 });
  ledger.markCollected("parent-1", "child-1");
  const remaining = ledger.all().filter((entry) => entry.status !== "collected");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].settledAt, 10);
});

test("a dirty ledger stops further wakes in the same tick", async () => {
  const ledger = ledgerFor("barrier");
  const h = harness();
  const first = await settle(h, ledger);
  ledger.recordPending({ parentId: "parent-1", childId: "child-2", settledAt: Date.now() });
  void first;
  const realSave = ledger.save.bind(ledger);
  ledger.save = () => {
    throw new Error("disk full");
  };
  await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.equal(h.delivered.length, 1, "only the first delivery happens before the barrier");
  ledger.save = realSave;
});

test("mkdir failure marks the ledger dirty instead of silently succeeding", () => {
  const path = tempPath("wake-blocked-dir");
  writeFileSync(path, "not a directory");
  const ledger = new WakeLedger(`${path}/ledger.json`);
  assert.throws(() => ledger.recordPending({ parentId: "p", childId: "c", settledAt: 1 }));
  assert.equal(ledger.dirty, true);
});

test("startup scan seeds a new turn even when an older entry exists", async () => {
  const ledger = ledgerFor("scan-newturn");
  ledger.recordPending({ parentId: "parent-1", childId: "orphan-3", settledAt: 1, turn: 1 });
  ledger.markCollected("parent-1", "orphan-3", 1);
  const h = harness();
  await h.api.ready;
  sharedScanIndex().set("orphan-3", "r1");
  h.ctx.sessionPersistence.list = async () => [
    {
      header: { id: "orphan-3", parentSession: "parent-1", createdAt: Date.now() },
      revision: "r2",
    },
  ];
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    read: async () => ({
      events: [{ type: "turn/end", time: Date.now() - 1000, data: { turn: 2 } }],
    }),
    close: async () => {},
  });
  ledger.floor = 0;
  const seeded = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(seeded, 1);
});

test("a turn-keyed settlement is not suppressed by the watermark", () => {
  const ledger = ledgerFor("turn-watermark");
  ledger.markCollected("parent-1", "child-1", 1);
  const entry = ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt: Date.now(),
    turn: 2,
  });
  assert.equal(entry.status, "pending");
  assert.ok(
    ledger.all().some((candidate) => candidate.turn === 2 && candidate.status === "pending"),
  );
});

test("a settlement whose record failed keeps its scan token stale", async () => {
  const ledger = ledgerFor("scan-fail");
  const h = harness();
  await h.api.ready;
  sharedScanIndex().set("orphan-9", "r1");
  h.ctx.sessionPersistence.list = async () => [
    { header: { id: "orphan-9", parentSession: "parent-1" }, revision: "r2" },
  ];
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    inheritedEventCount: 0,
    read: async () => ({
      events: [{ type: "turn/end", time: Date.now() - 1_000, data: { turn: 1 } }],
    }),
    close: async () => {},
  });
  ledger.floor = 0;
  const save = ledger.save.bind(ledger);
  ledger.save = () => {
    throw new Error("disk full");
  };
  const seeded = await h.api.scan(24 * 60 * 60 * 1000);
  ledger.save = save;
  assert.equal(seeded, 0);
  assert.equal(
    sharedScanIndex().get("orphan-9"),
    "r1",
    "an unpersisted settlement stays visible to the next pass",
  );
});

test("the scan rotates its start so a failing child cannot starve the rest", async () => {
  const ledger = ledgerFor("scan-rotate");
  const h = harness();
  await h.api.ready;
  const ids = ["a-1", "b-1", "c-1"];
  for (const id of ids) sharedScanIndex().set(id, "r1");
  h.ctx.sessionPersistence.list = async () =>
    ids.map((id) => ({
      header: { id, parentSession: "parent-1" },
      revision: "r2",
    }));
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    inheritedEventCount: 0,
    read: async () => ({ events: [] }),
    close: async () => {},
  });
  ledger.floor = 0;
  const scanned = [];
  for (let pass = 0; pass < 3; pass += 1) {
    const before = ids.filter((id) => sharedScanIndex().get(id) === "r2");
    await h.api.scan(24 * 60 * 60 * 1000, 1);
    const after = ids.filter((id) => sharedScanIndex().get(id) === "r2");
    scanned.push(after.length - before.length);
  }
  assert.deepEqual(scanned, [1, 1, 1], "each pass covers one child and moves on");
});

test("the steady-state scan reads watched children without listing the corpus", async () => {
  const ledger = ledgerFor("scan-watched");
  const h = harness();
  await h.api.ready;

  const opens = [];
  let listCalls = 0;
  h.ctx.sessionPersistence.list = async () => {
    listCalls += 1;
    return [];
  };
  h.ctx.sessionPersistence.open = async (id) => {
    opens.push(id);
    return {
      header: { parentSession: "parent-1" },
      inheritedEventCount: 0,
      read: async () => ({ events: [] }),
      close: async () => {},
    };
  };

  const watched = sharedWatches().open({
    parentId: "parent-1",
    childId: "watched-1",
    startedAt: Date.now(),
  });
  assert.equal(await h.api.scanWatched(24 * 60 * 60 * 1000), 0);
  assert.equal(listCalls, 0, "the steady-state path never walks the whole corpus");
  assert.deepEqual(opens, ["watched-1"]);

  opens.length = 0;
  watched.phase = "idle";
  assert.equal(await h.api.scanWatched(24 * 60 * 60 * 1000), 0);
  assert.deepEqual(opens, [], "a settled idle watch is not decoded again");
});

test("a complete scan persists the floor it covered", async () => {
  const ledger = ledgerFor("floor-persist");
  const h = harness();
  await h.api.ready;
  h.ctx.sessionPersistence.list = async () => [];
  ledger.floor = undefined;
  await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(typeof ledger.floor, "number", "the covered window is recorded");
  const persisted = JSON.parse((await import("node:fs")).readFileSync(ledger.path, "utf8"));
  assert.equal(typeof persisted.scanFloor, "number");
});

test("a settlement at or before the epoch baseline does not re-settle", async () => {
  const ledger = ledgerFor("epoch-baseline");
  const now = Date.now();
  const h = harness({ events: [{ type: "turn/end", time: now - 5_000, data: { turn: 1 } }] });
  const watches = sharedWatches();
  watches.open({ parentId: "parent-1", childId: "resumed-1", startedAt: now, since: now - 5_000 });
  await h.api.observeWatches();
  assert.deepEqual(
    ledger.all().filter((entry) => entry.childId === "resumed-1"),
    [],
  );
  assert.notEqual(watches.get("resumed-1"), undefined, "the new epoch keeps watching");
});

test("the reconcile scan never replays settlements older than its floor", async () => {
  const ledger = ledgerFor("floor");
  const h = harness();
  await h.api.ready;
  const historical = Date.now() - 3 * 60 * 60 * 1000;
  sharedScanIndex().set("historical-1", "r1");
  h.ctx.sessionPersistence.list = async () => [
    { header: { id: "historical-1", parentSession: "parent-1" }, revision: "r2" },
  ];
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    inheritedEventCount: 0,
    read: async () => ({ events: [{ type: "turn/end", time: historical, data: { turn: 1 } }] }),
    close: async () => {},
  });
  ledger.floor = Date.now() - 60_000;
  const seeded = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(seeded, 0, "a settlement collected days ago is not replayed as a wake");
});

test("scan seeds a new turn and does not over-report skipped entries", async () => {
  const ledger = ledgerFor("scan-count");
  ledger.recordPending({ parentId: "parent-1", childId: "orphan-4", settledAt: 1, turn: 1 });
  ledger.markCollected("parent-1", "orphan-4", 1);
  const h = harness();
  await h.api.ready;
  sharedScanIndex().set("orphan-4", "r1");
  h.ctx.sessionPersistence.list = async () => [
    {
      header: { id: "orphan-4", parentSession: "parent-1", createdAt: Date.now() },
      revision: "r2",
    },
  ];
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    read: async () => ({
      events: [{ type: "turn/end", time: Date.now() - 1000, data: { turn: 2 } }],
    }),
    close: async () => {},
  });
  ledger.floor = 0;
  const first = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(first, 1);
  assert.equal(
    ledger.all().filter((entry) => entry.turn === 2 && entry.status === "pending").length,
    1,
  );
  const second = await h.api.scan(24 * 60 * 60 * 1000);
  assert.equal(second, 0);
});

test("a failed enqueue stops the rest of the tick even when backoff saves", async () => {
  const ledger = ledgerFor("fail-barrier-ok");
  const h = harness({ failDelivery: true });
  await settle(h, ledger);
  ledger.recordPending({ parentId: "parent-1", childId: "child-2", settledAt: Date.now() });
  await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.equal(h.enqueueCalls(), 1, "only one enqueue attempt per tick after a failure");
  assert.equal(ledger.all().filter((entry) => entry.status === "pending").length, 2);
});

test("an enqueue failure whose save also fails stops and stays dirty", async () => {
  const ledger = ledgerFor("fail-barrier");
  const h = harness({ failDelivery: true });
  await settle(h, ledger);
  ledger.recordPending({ parentId: "parent-1", childId: "child-2", settledAt: Date.now() });
  const realSave = ledger.save.bind(ledger);
  ledger.save = () => {
    throw new Error("disk full");
  };
  await wakeTick(h.ctx, ledger, { graceMs: 0 });
  assert.equal(ledger.dirty, true);
  ledger.save = realSave;
});

const settlementNotice = (childId, id = "notice-1") => ({
  role: "user",
  id,
  content: [{ type: "text", text: "Background subagent settled." }],
  source: {
    kind: "subagent-settled",
    form: "notice",
    summary: "settled",
    senderSessionId: childId,
  },
});

test("a host settlement notice suppresses the fallback wake", async () => {
  const ledger = ledgerFor("host-notice");
  const now = Date.now();
  const h = harness({
    events: [
      { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
      { type: "turn/end", time: now - 1_000, data: { turn: 1, reason: { kind: "completed" } } },
    ],
  });
  sharedWatches().open({ parentId: "parent-1", childId: "child-1", startedAt: now - 120_000 });

  await h.api.observeWatches();
  assert.equal(ledger.pendingCount("parent-1"), 1);

  h.fire("agent/inbox/inserted", { agent: h.parent, message: settlementNotice("child-1") });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(ledger.hostNotifiedAt("child-1") !== undefined, true);
  assert.equal(
    ledger.pendingCount("parent-1"),
    0,
    "the delivered notice collects the fallback entry",
  );
  assert.deepEqual(await wakeTick(h.ctx, ledger, { graceMs: 0 }), []);
  assert.equal(h.delivered.length, 0);
});

test("a notice that arrives before the log observation still prevents a duplicate", async () => {
  const ledger = ledgerFor("host-notice-first");
  const now = Date.now();
  const h = harness({
    events: [
      { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
      { type: "turn/end", time: now - 1_000, data: { turn: 1, reason: { kind: "completed" } } },
    ],
  });
  sharedWatches().open({ parentId: "parent-1", childId: "child-1", startedAt: now - 120_000 });

  h.fire("agent/inbox/inserted", { agent: h.parent, message: settlementNotice("child-1") });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await h.api.observeWatches();
  assert.equal(
    ledger.pendingCount("parent-1"),
    0,
    "the host notice is authoritative for that epoch",
  );
  assert.deepEqual(await wakeTick(h.ctx, ledger, { graceMs: 0 }), []);

  // A later turn ends after the notice and must still reach the ledger.
  const later = Date.now();
  h.ctx.sessionPersistence.open = async () => ({
    header: { parentSession: "parent-1" },
    inheritedEventCount: 0,
    read: async () => ({
      events: [
        { type: "turn/start", time: later, data: { turn: 2 } },
        { type: "turn/end", time: later + 1, data: { turn: 2, reason: { kind: "completed" } } },
      ],
    }),
    close: async () => {},
  });
  // A real later turn is opened through spawn/send_message, which starts a
  // fresh watch epoch. The log changing alone is not that lifecycle edge.
  const record = sharedWatches().open({
    parentId: "parent-1",
    childId: "child-1",
    startedAt: later,
    since: later - 1,
    restart: true,
  });
  record.wakeOffset = 0;
  await h.api.observeWatches();
  assert.equal(
    ledger.all().filter((entry) => entry.turn === 2 && entry.status === "pending").length,
    1,
  );
});

test("every final state produces one fallback notice with its terminal wording", async () => {
  // The host notice is the primary channel for the states the manager emits.
  // This asserts the durable fallback never drops any designed terminal reason,
  // including the merge-extensible `evicted` / `held-expired` variants that no
  // current provider produces; `turn/end.reason.kind` passes through verbatim.
  for (const [kind, expected] of [
    ["completed", "(success/completed)"],
    ["error", "(failure/error)"],
    ["aborted", "(failure/aborted)"],
    ["evicted", "(failure/evicted)"],
    ["held-expired", "(failure/held-expired)"],
  ]) {
    const ledger = ledgerFor(`final-${kind}`);
    const now = Date.now();
    const h = harness({
      events: [
        { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
        { type: "turn/end", time: now - 1_000, data: { turn: 1, reason: { kind } } },
      ],
    });
    sharedWatches().open({ parentId: "parent-1", childId: "child-1", startedAt: now - 120_000 });

    await h.api.observeWatches();
    const delivered = await wakeTick(h.ctx, ledger, { graceMs: 0 });
    assert.deepEqual(delivered, ["child-1"], `missing notice for ${kind}`);
    assert.equal(h.delivered.length, 1, `duplicate notice for ${kind}`);
    const text = h.delivered[0].content.map((block) => block.text).join("\n");
    assert.ok(text.includes(expected), `notification for ${kind} lacked ${expected}: ${text}`);
    assert.match(text, /collect it with subagent_read/i);
  }
});

test("host notice markers survive a ledger reload", () => {
  const path = tempPath("host-reload.json");
  const first = new WakeLedger(path);
  first.recordHostNotice("parent-1", "child-1", 1_234);
  const reloaded = new WakeLedger(path).load();
  assert.equal(reloaded.hostNotifiedAt("child-1"), 1_234);
  assert.equal(reloaded.wasHostNotified("child-1", 1_200), true);
  assert.equal(reloaded.wasHostNotified("child-1", 1_300), false);
});

test("a read that returns the child harvests the notice instead of duplicating it", async () => {
  const ledger = ledgerFor("read-harvest");
  const h = harness();
  const exec = {
    name: "subagent_read",
    callId: "call-1",
    agent: h.parent,
    arguments: { subagent_ids: ["child-1"] },
  };
  await h.fire("tools/pre-execute", exec, async () => ({ kind: "allow" }));
  h.fire("agent/inbox/inserted", {
    agent: h.parent,
    message: settlementNotice("child-1", "notice-1"),
  });
  assert.equal(
    ledger.pendingCount("parent-1"),
    0,
    "the host notice already delivered the settlement",
  );

  const value = { results: [{ sessionId: "child-1" }], running: [] };
  await h.fire("tools/post-execute", exec, { isError: false, value }, async () => ({
    kind: "accept",
    value,
  }));
  assert.deepEqual(
    h.removed,
    ["notice-1"],
    "the read result is the harvest; the duplicate notice is gone",
  );
});

test("a read that does not return the child leaves its notice in the inbox", async () => {
  const ledger = ledgerFor("read-timeout");
  const h = harness();
  const exec = {
    name: "subagent_read",
    callId: "call-1",
    agent: h.parent,
    arguments: { subagent_ids: ["child-1"] },
  };
  await h.fire("tools/pre-execute", exec, async () => ({ kind: "allow" }));
  h.fire("agent/inbox/inserted", {
    agent: h.parent,
    message: settlementNotice("child-1", "notice-1"),
  });

  const value = {
    results: [],
    running: ["child-1"],
    pending: [{ sessionId: "child-1" }],
    stalled: false,
    timedOut: true,
  };
  await h.fire("tools/post-execute", exec, { isError: false, value }, async () => ({
    kind: "accept",
    value,
  }));
  assert.deepEqual(h.removed, [], "a timed-out read must not swallow the notice");
  assert.equal(ledger.pendingCount("parent-1"), 0, "the notice is delivered and needs no fallback");
});

test("a delivered host notice also suppresses the lifecycle-edge fallback", async () => {
  const ledger = ledgerFor("host-end");
  const now = Date.now();
  const h = harness({
    events: [
      { type: "turn/start", time: now - 60_000, data: { turn: 1 } },
      { type: "turn/end", time: now - 1_000, data: { turn: 1, reason: { kind: "completed" } } },
    ],
  });
  h.fire("subagent/start", { id: "child-1" });
  h.fire("agent/inbox/inserted", { agent: h.parent, message: settlementNotice("child-1") });
  h.fire("subagent/end", { id: "child-1", stopReason: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(
    ledger.pendingCount("parent-1"),
    0,
    "the end edge must not re-open a notified settlement",
  );
  assert.deepEqual(await wakeTick(h.ctx, ledger, { graceMs: 0 }), []);
});
