/**
 * `kagari-watchdog:stalled` — the preset-side ceiling for a turn that never ends.
 *
 * The host owns no turn deadline and offers no way to force a loop phase to
 * reset: `cancel()` only raises a cooperative abort signal, so a turn whose
 * awaited step never observes it stays `running` forever. The strongest thing a
 * kagari override can do is therefore detect the stall, make the sanctioned
 * cancel attempt, leave one durable record on the child's own log, and tell the
 * parent the truth once. Nothing here demands that the turn actually ends; the
 * tests pin only that ceiling, and that a busy child is never mistaken for a
 * stalled one.
 *
 * The policy owns no timer — the watchdog mount passes `managedTimer: false` —
 * so every observation is driven by an explicit `check()` call against a faked
 * `Date`.
 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { apply, inject, name } from "../presets/kagari/plugins/watchdog/stalled.js";

/** Frozen wall clock every test starts from. */
const NOW = 1_000_000_000;
/** The policy's default silence window; the cases below rely on it unless they override it. */
const STALL_MS = 900_000;
/** The policy's default post-cancel window for the turn to actually close. */
const ESCALATE_MS = 60_000;
/** Durable record type the policy appends to the child's own session. */
const RECORD = "plugin:kagari/turn-watchdog";
/** Notice source kind the parent receives. */
const SOURCE = "plugin:kagari-watchdog:stalled";
const CHILD_ID = "child-1";
const PARENT_ID = "parent";

function enableClock(t) {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  t.after(() => mock.timers.reset());
}

function textOf(message) {
  return message.content.map((block) => block.text).join("");
}

/**
 * The brief fixes what the notice states, not how it spells a duration: accept
 * the same silence written in milliseconds, seconds, or whole minutes.
 */
function assertMentionsSilence(text, ms) {
  const seconds = Math.round(ms / 1000);
  const alternatives = [`${ms}\\s*ms`, `\\b${seconds}\\s*(?:s|sec|secs|second|seconds)\\b`];
  if (seconds % 60 === 0)
    alternatives.push(`\\b${seconds / 60}\\s*(?:m|min|mins|minute|minutes)\\b`);
  assert.match(
    text,
    new RegExp(alternatives.join("|"), "i"),
    `the notice must state the ${ms}ms of silence`,
  );
}

/**
 * Fake host surface: event handlers by name, one live parent, one live child
 * whose session records every append, and a controllable clock. The child and
 * its session share an id and a lineage header, so either lookup a policy could
 * use (`agent.session`, `session.id`, `header.parentSession`) resolves the same
 * way it would against the real host.
 *
 * `options.started` mounts the policy while the child is already mid-turn, with
 * no `agent/status` edge delivered afterwards. `options.rootId` adds a second
 * live agent that has no `parentSession`: the root session's own turn, which has
 * no notice target and must never be the watchdog's business. Both exist only
 * for the cases that name them; the six earlier cases use the plain harness.
 */
function harness(config, options = {}) {
  const handlers = new Map();
  const records = [];
  const cancels = [];
  const delivered = [];
  const rootRecords = [];
  const rootCancels = [];
  let statusEdges = 0;
  const parent = {
    id: PARENT_ID,
    status: "idle",
    followup(message) {
      delivered.push(["followup", message]);
    },
    inject(message) {
      delivered.push(["inject", message]);
    },
  };
  // Hostile-host switches: the host can reject a cancel and a session can close
  // under the policy. Both are recoverable conditions, not policy failures.
  const fault = { cancel: false, append: false };
  const child = {
    id: CHILD_ID,
    status: options.started === true ? "running" : "idle",
    cancel(cause, cancelOptions) {
      cancels.push({ cause, options: cancelOptions });
      if (fault.cancel) throw new Error("cancel rejected by the host");
    },
    session: {
      id: CHILD_ID,
      header: { id: CHILD_ID, parentSession: PARENT_ID },
      append(type, data) {
        if (fault.append) throw new Error("session is closing");
        records.push({ type, data });
      },
    },
  };
  const root =
    options.rootId === undefined
      ? undefined
      : {
          id: options.rootId,
          status: "running",
          cancel(cause, cancelOptions) {
            rootCancels.push({ cause, options: cancelOptions });
          },
          session: {
            id: options.rootId,
            header: { id: options.rootId },
            append(type, data) {
              rootRecords.push({ type, data });
            },
          },
        };
  const agents = new Map([
    [PARENT_ID, parent],
    [CHILD_ID, child],
    ...(root === undefined ? [] : [[root.id, root]]),
  ]);
  const ctx = {
    on(eventName, handler) {
      const list = handlers.get(eventName) ?? [];
      list.push(handler);
      handlers.set(eventName, list);
      return () =>
        handlers.set(
          eventName,
          list.filter((entry) => entry !== handler),
        );
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: {
      get(id) {
        return agents.get(id);
      },
      list() {
        return [...agents.values()];
      },
    },
  };
  const api = apply(ctx, config);
  const fire = (eventName, ...args) => {
    for (const handler of handlers.get(eventName) ?? []) handler(...args);
  };
  const edge = (agent, next) => {
    statusEdges += 1;
    agent.status = next;
    fire("agent/status", { agent, status: next });
  };
  return {
    api,
    parent,
    child,
    root,
    records,
    cancels,
    delivered,
    fault,
    rootRecords,
    rootCancels,
    /** How many `agent/status` edges this harness has delivered. */
    statusEdges() {
      return statusEdges;
    },
    /** Deliver one `agent/status` transition for any fake agent. */
    edge,
    /** Deliver one `agent/status` transition, keeping the fake Agent consistent with it. */
    status(next) {
      edge(child, next);
    },
    /** Append one session record on the child's session, as the host log would. */
    event(type = "step/start") {
      fire("session/event", child.session, { type, data: {} });
    },
    advance(ms) {
      mock.timers.tick(ms);
    },
    async check() {
      await api.check();
    },
    /** The `action` of every durable record, in append order. */
    actions() {
      return records.map((record) => record.data?.action);
    },
    notices() {
      return delivered.map(([, message]) => message);
    },
    texts() {
      return delivered.map(([, message]) => textOf(message));
    },
  };
}

test("1. a silent open turn past stallMs cancels once, records once, and notifies the parent once", async (t) => {
  enableClock(t);
  assert.equal(name, "kagari-watchdog:stalled");
  assert.ok(
    inject.includes("agents"),
    "the policy reads live agents, so it must declare the agents service",
  );
  const h = harness();
  h.status("running");

  // One millisecond short of the window nothing may happen: a tick that lands
  // early must not turn into a cancel.
  h.advance(STALL_MS - 1);
  await h.check();
  assert.deepEqual(h.cancels, []);
  assert.deepEqual(h.records, []);
  assert.deepEqual(h.delivered, []);

  h.advance(1);
  await h.check();

  assert.deepEqual(
    h.cancels,
    [{ cause: { kind: "user" }, options: { keepInbox: true } }],
    "one cancel with the preset's interrupt cause, preserving the inbox",
  );
  assert.equal(h.records.length, 1, "exactly one durable record on the child's own log");
  const [record] = h.records;
  assert.equal(record.type, RECORD);
  assert.equal(record.data.action, "cancel-requested");
  assert.equal(typeof record.data.stalledMs, "number");
  assert.ok(record.data.stalledMs >= STALL_MS, "the record states the silence it measured");

  assert.equal(h.delivered.length, 1, "one notice, not one per tick");
  const [kind, message] = h.delivered[0];
  assert.equal(kind, "followup", "an idle parent is woken with a followup");
  assert.equal(message.role, "user", "the host inbox only accepts user-role messages");
  assert.equal(typeof message.id, "string", "an inbox message needs its own id");
  assert.equal(message.source.kind, SOURCE);
  assert.equal(message.source.form, "notice");
  const text = textOf(message);
  assert.ok(text.includes(CHILD_ID), "the notice names the child");
  assertMentionsSilence(text, STALL_MS);
  assert.match(text, /cancel/i, "the notice says the cancel was requested");

  // Status belongs to the host; the policy only reads it.
  assert.equal(h.child.status, "running");

  // A tick inside the escalation window repeats nothing.
  h.advance(ESCALATE_MS - 1);
  await h.check();
  assert.equal(h.cancels.length, 1);
  assert.equal(h.records.length, 1);
  assert.equal(h.delivered.length, 1);
});

test("2. a child that keeps appending session records past stallMs is never cancelled", async (t) => {
  enableClock(t);
  const h = harness();

  // Records on an idle agent are not an open turn; nothing may be armed by them.
  h.event("assistant/attempt");
  h.advance(STALL_MS * 2);
  await h.check();
  assert.deepEqual(h.cancels, [], "an idle agent has no turn to stall");
  assert.deepEqual(h.delivered, []);

  h.status("running");
  const types = [
    "turn/start",
    "step/start",
    "assistant/attempt",
    "tool/call",
    "tool/result",
    "step/end",
  ];
  // Longer than the window overall, but never that long without a record: every
  // record type refreshes the deadline, because a working turn always logs one.
  for (let index = 0; index < 12; index += 1) {
    h.advance(120_000);
    h.event(types[index % types.length]);
    await h.check();
  }
  assert.deepEqual(h.cancels, [], "a turn that keeps logging is working, not stalled");
  assert.deepEqual(h.records, []);
  assert.deepEqual(h.delivered, []);

  // Straight after the last record the turn is still busy.
  h.advance(1_000);
  await h.check();
  assert.deepEqual(h.cancels, [], "the deadline refreshed, it was not switched off");

  // The refresh is a real deadline: once the last record is STALL_MS old, the
  // same turn is cancelled.
  h.advance(STALL_MS - 1_000);
  await h.check();
  assert.equal(h.cancels.length, 1);
  assert.equal(h.records.length, 1);
  assert.equal(h.delivered.length, 1);
});

test("3. stallMs: 0 disables the policy entirely", async (t) => {
  enableClock(t);
  const h = harness({ stallMs: 0 });
  h.status("running");

  h.advance(STALL_MS * 4);
  await h.check();
  h.advance(ESCALATE_MS * 4);
  await h.check();

  assert.deepEqual(h.cancels, [], "0 is an off switch, not an immediate trigger");
  assert.deepEqual(h.records, []);
  assert.deepEqual(h.delivered, []);
});

test("4. after the cancel an idle child is not escalated, and a still-running child escalates once from the configured window", async (t) => {
  enableClock(t);

  // Branch A: the cancel worked and the turn closed.
  const settled = harness();
  settled.status("running");
  settled.advance(STALL_MS);
  await settled.check();
  assert.equal(settled.cancels.length, 1);
  settled.status("idle");
  settled.advance(ESCALATE_MS * 10);
  await settled.check();
  assert.equal(settled.records.length, 1, "a settled child gets no escalation record");
  assert.equal(settled.delivered.length, 1, "and no escalation notice");

  // Branch B: the cancel was ignored and the turn is still running.
  const stuck = harness();
  stuck.status("running");
  stuck.advance(STALL_MS);
  await stuck.check();
  assert.equal(stuck.delivered.length, 1);

  stuck.advance(ESCALATE_MS - 1);
  await stuck.check();
  assert.equal(stuck.records.length, 1, "escalation waits the full escalateMs");
  assert.equal(stuck.delivered.length, 1);

  // A parent that is itself working is given context, not a queued turn.
  stuck.parent.status = "running";
  stuck.advance(1);
  await stuck.check();
  assert.equal(stuck.cancels.length, 1, "one turn gets one cancel attempt");
  assert.deepEqual(stuck.actions(), ["cancel-requested", "cancel-ineffective"]);
  assert.equal(stuck.records[0].type, RECORD);
  assert.equal(stuck.records[1].type, RECORD);
  assert.equal(stuck.delivered.length, 2);
  assert.equal(stuck.delivered[1][0], "inject", "a running parent is injected, not woken");
  const escalation = stuck.texts()[1];
  assert.equal(stuck.notices()[1].source.kind, SOURCE);
  assert.equal(stuck.notices()[1].source.form, "notice");
  assert.ok(escalation.includes(CHILD_ID), "the escalation names the child");
  assert.match(escalation, /cancel/i, "the escalation is about the failed cancel");

  // Neither notice repeats, however often the core timer ticks afterwards.
  for (let index = 0; index < 5; index += 1) {
    stuck.advance(ESCALATE_MS);
    await stuck.check();
  }
  assert.equal(stuck.cancels.length, 1);
  assert.deepEqual(stuck.actions(), ["cancel-requested", "cancel-ineffective"]);
  assert.equal(stuck.delivered.length, 2);

  // Both windows come from config, not from constants: the same pair of steps
  // must land at the same relative offsets when they are short.
  const quick = harness({ stallMs: 1_000, escalateMs: 2_000 });
  quick.status("running");
  quick.advance(999);
  await quick.check();
  assert.equal(quick.cancels.length, 0, "a configured stallMs is honoured");
  quick.advance(1);
  await quick.check();
  assert.equal(quick.cancels.length, 1);
  quick.advance(1_999);
  await quick.check();
  assert.deepEqual(quick.actions(), ["cancel-requested"], "a configured escalateMs is honoured");
  quick.advance(1);
  await quick.check();
  assert.deepEqual(quick.actions(), ["cancel-requested", "cancel-ineffective"]);
});

test("5. a second turn on the same child re-arms the tracking", async (t) => {
  enableClock(t);
  const h = harness();

  h.status("running");
  h.advance(STALL_MS);
  await h.check();
  assert.equal(h.cancels.length, 1);

  // The turn closes; the next tick inside what was the escalation window must
  // not carry the old turn's state forward.
  h.status("idle");
  h.advance(ESCALATE_MS * 10);
  await h.check();
  assert.equal(h.records.length, 1, "the settled turn is forgotten");

  // The next turn is watched from scratch: its own window, its own attempt,
  // its own record, and its own notice.
  h.status("running");
  h.advance(STALL_MS - 1);
  await h.check();
  assert.equal(h.cancels.length, 1, "a fresh turn is not stale on arrival");
  assert.equal(h.delivered.length, 1);

  h.advance(1);
  await h.check();
  assert.equal(h.cancels.length, 2);
  assert.deepEqual(h.actions(), ["cancel-requested", "cancel-requested"]);
  assert.equal(h.delivered.length, 2);
  const second = h.texts()[1];
  assert.ok(second.includes(CHILD_ID));
  assertMentionsSilence(second, STALL_MS);
});

test("6. a rejected cancel and a closing session do not break the tick", async (t) => {
  enableClock(t);

  // The host may refuse the cancel; the attempt is still the policy's whole
  // contract, so the durable record and the parent notice must survive it.
  const refused = harness();
  refused.fault.cancel = true;
  refused.status("running");
  refused.advance(STALL_MS);
  await refused.check();
  assert.equal(refused.cancels.length, 1, "the attempt was made");
  assert.equal(refused.records.length, 1, "the record survives a rejected cancel");
  assert.equal(refused.delivered.length, 1, "and so does the notice");

  // A session that closes mid-tick must not reject the tick: the core timer
  // swallows nothing on the policy's behalf.
  const closing = harness();
  closing.fault.append = true;
  closing.status("running");
  closing.advance(STALL_MS);
  await assert.doesNotReject(closing.check(), "a closing session is not a policy failure");
  assert.equal(closing.cancels.length, 1, "the cancel was still attempted first");
});

test("7. a child that was already running at mount is watched without a status edge", async (t) => {
  enableClock(t);
  // Mounted while the child is mid-turn: the stall this policy exists for began
  // before the preset subscribed, so no `agent/status` edge will ever announce
  // it. A seeded turn starts its window at mount time.
  const h = harness(undefined, { started: true, rootId: "root" });

  h.advance(STALL_MS - 1);
  await h.check();
  assert.deepEqual(h.cancels, [], "still inside the window that started at mount");

  h.advance(1);
  await h.check();
  assert.equal(h.statusEdges(), 0, "the case never delivered an agent/status edge");
  assert.equal(h.cancels.length, 1, "a turn already open at mount is tracked");
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].type, RECORD);
  assert.equal(h.records[0].data.action, "cancel-requested");
  assert.equal(h.delivered.length, 1);
  assert.equal(h.notices()[0].source.kind, SOURCE);
  assertMentionsSilence(h.texts()[0], STALL_MS);

  // The root agent was running at mount too, but it has no parent to notify:
  // seeding must skip it. Several missed windows must not change that.
  h.status("idle");
  for (let index = 0; index < 3; index += 1) {
    h.advance(STALL_MS);
    await h.check();
  }
  assert.deepEqual(h.rootCancels, [], "a parentless agent is not seeded");
  assert.deepEqual(h.rootRecords, [], "and receives no durable record");
  assert.equal(h.delivered.length, 1);
});

test("8. a parentless running turn is never cancelled, recorded, or notified", async (t) => {
  enableClock(t);
  const h = harness(undefined, { rootId: "root" });

  // The user's own turn: `running`, no `parentSession`, no notice target. It is
  // running before the mount and is re-announced afterwards, so both the seeded
  // and the edge-driven paths see it.
  h.edge(h.root, "running");
  for (let index = 0; index < 4; index += 1) {
    h.advance(STALL_MS);
    await h.check();
  }

  assert.deepEqual(h.rootCancels, [], "cancelling the user's own turn is a misfire");
  assert.deepEqual(h.rootRecords, []);
  assert.deepEqual(h.delivered, []);
  assert.equal(h.root.status, "running", "the policy only reads status");
});

test("9. escalation tells the truth about a child that resumed and one that stayed silent", async (t) => {
  enableClock(t);

  // Branch A: nothing arrived after the cancel request; the child must be
  // reported as lost.
  const silent = harness();
  silent.status("running");
  silent.advance(STALL_MS);
  await silent.check();
  silent.advance(ESCALATE_MS);
  await silent.check();
  assert.deepEqual(silent.actions(), ["cancel-requested", "cancel-ineffective"]);
  assert.equal(silent.delivered.length, 2);
  assert.match(silent.texts()[1], /lost/i, "a silent child is reported as lost");

  // Branch B: the child kept appending records after the cancel request. The
  // turn is still open, but it is not lost, and the notice must say so instead
  // of contradicting the policy's own reasoning.
  const resumed = harness();
  resumed.status("running");
  resumed.advance(STALL_MS);
  await resumed.check();
  resumed.advance(1_000);
  resumed.event("step/start");
  resumed.advance(ESCALATE_MS - 1_000);
  await resumed.check();

  assert.deepEqual(resumed.actions(), ["cancel-requested", "cancel-ineffective"]);
  assert.equal(resumed.delivered.length, 2, "one escalation notice, no repeats");
  const text = resumed.texts()[1];
  assert.doesNotMatch(text, /lost/i, "a child that resumed must not be called lost");
  assert.match(
    text,
    /resum|kept (?:appending|logging)|records? (?:arrived|continued|resumed)/i,
    "the notice says records resumed while the turn stayed open",
  );
  assert.match(
    text,
    /will not|no further|does not (?:act|intercede|intervene)|not (?:act|intercede|intervene)/i,
    "and that this watchdog will not intercede again for that turn",
  );

  // Still one shot: further windows add nothing for either branch.
  for (let index = 0; index < 3; index += 1) {
    resumed.advance(ESCALATE_MS);
    await resumed.check();
  }
  assert.deepEqual(resumed.actions(), ["cancel-requested", "cancel-ineffective"]);
  assert.equal(resumed.delivered.length, 2);
});
