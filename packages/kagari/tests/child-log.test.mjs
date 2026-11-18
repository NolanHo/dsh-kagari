import assert from "node:assert/strict";
import test from "node:test";
import { lastSettlement, readSuffix, settleTail } from "../presets/kagari/plugins/lib/child-log.js";

function ctxWith(events, inherited = 0) {
  return {
    sessionPersistence: {
      async open() {
        return {
          inheritedEventCount: inherited,
          async read(offset = 0) {
            return { events: events.slice(offset) };
          },
          async close() {},
        };
      },
    },
  };
}

test("a turn/start after the last turn/end means the child is running", () => {
  const events = [
    { type: "turn/end", time: 100, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", time: 200, data: { turn: 2 } },
  ];
  assert.equal(settleTail(events, 0), undefined, "a later start reopens the child");
  assert.deepEqual(settleTail(events.slice(0, 1), 0), {
    settledAt: 100,
    turn: 1,
    stopReason: "completed",
  });
});

test("edges at or before the epoch baseline belong to an earlier turn", () => {
  const events = [{ type: "turn/end", time: 100, data: { turn: 1 } }];
  assert.equal(settleTail(events, 100), undefined);
  assert.equal(settleTail(events, 99).turn, 1);
});

test("reads start at the end of a forked child inherited prefix", async () => {
  const events = [
    { type: "turn/end", time: 10 },
    { type: "turn/end", time: 20, data: { turn: 2 } },
  ];
  const read = await readSuffix(ctxWith(events, 1), "child-1", 0);
  assert.equal(read.next, 2);
  assert.equal(read.events.length, 1, "the inherited prefix is skipped");
});

test("lastSettlement is the epoch baseline, not the running state", async () => {
  const events = [
    { type: "turn/end", time: 10, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", time: 20, data: { turn: 2 } },
  ];
  // A child mid-turn still exposes the turn that already ended: the next
  // observation epoch must ignore that one and settle on a newer turn.
  assert.deepEqual(await lastSettlement(ctxWith(events), "child-1"), {
    settledAt: 10,
    turn: 1,
    stopReason: "completed",
  });
  assert.equal(settleTail(events, 0), undefined, "settleTail still reports the running state");
});

test("an unreadable child log yields no baseline instead of throwing", async () => {
  const ctx = {
    sessionPersistence: {
      async open() {
        throw new Error("gone");
      },
    },
  };
  assert.equal(await lastSettlement(ctx, "child-1"), undefined);
});
