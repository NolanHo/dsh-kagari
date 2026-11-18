import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WakeLedger,
  __setSharedLedger,
  wakeMessageId,
} from "../presets/kagari/plugins/lib/wake-ledger.js";
import { apply, name } from "../src/wake-supervisor.js";
import { tempPath } from "./tmp-path.mjs";

let seq = 0;

/**
 * A host context without Agents materialized: `resolveAgent` is the only way a
 * parent becomes live, exactly as the Session controller behaves in the Web
 * host. `live` pre-materializes the parent to stand in for an open browser
 * Session.
 */
function harness({ resolve, hasController = true, live = false } = {}) {
  seq += 1;
  const ledger = new WakeLedger(tempPath(`kagari-supervisor-${seq}.json`));
  __setSharedLedger(ledger);
  const liveAgents = new Map();
  const resolved = [];
  const delivered = [];
  const parent = {
    id: "parent-1",
    status: "idle",
    session: { header: { id: "parent-1" } },
    followup(message) {
      delivered.push(message);
    },
  };
  if (live) liveAgents.set("parent-1", parent);
  const controller = {
    async resolveAgent(id) {
      resolved.push(id);
      if (resolve !== undefined) return resolve(id);
      liveAgents.set(id, parent);
      return { agent: parent };
    },
  };
  const handlers = new Map();
  const ctx = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
    agents: { get: (id) => liveAgents.get(id) },
    sessionPersistence: {},
    get(name) {
      if (name === "sessionController") return hasController ? controller : undefined;
      return undefined;
    },
    logger: { warn() {} },
  };
  const api = apply(ctx, { tickMs: 1e9, graceMs: 0 });
  return {
    ledger,
    api,
    ctx,
    resolved,
    delivered,
    liveAgents,
    parent,
    fire: (name, ...args) => handlers.get(name)?.(...args),
  };
}

function pending(ledger, settledAt = Date.now() - 60_000) {
  ledger.recordPending({
    parentId: "parent-1",
    childId: "child-1",
    settledAt,
    turn: 1,
    outcome: "success",
    stopReason: "completed",
  });
  return ledger.all()[0];
}

test("the bundle patch names the exported supervisor entry", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const patch = readFileSync(join(root, "cordis.patch.yml"), "utf8");
  assert.match(patch, /name: "dsh-kagari\/wake-supervisor"/, "the profile mounts the host row");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(
    pkg.exports["./wake-supervisor"],
    "./src/wake-supervisor.js",
    "the row name resolves through exports",
  );
  assert.equal(name, "kagari-wake-supervisor");
});

test("resumes a dormant parent and delivers the wake in the same tick", async () => {
  const h = harness();
  const entry = pending(h.ledger);

  const delivered = await h.api.tick();

  assert.deepEqual(h.resolved, ["parent-1"]);
  assert.deepEqual(delivered, ["child-1"]);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].id, wakeMessageId(entry));
  assert.equal(h.delivered[0].source.kind, "plugin:kagari-wake", "the wake keeps its own origin");
  assert.equal(entry.status, "delivered");
});

test("lets an already materialized parent keep the preset tick", async () => {
  const h = harness({ live: true });
  pending(h.ledger);

  await h.api.tick();

  assert.deepEqual(h.resolved, [], "a live parent is not resumed twice");
  assert.equal(h.delivered.length, 1);
});

test("leaves the settlement pending when no Session controller is composed", async () => {
  const h = harness({ hasController: false });
  const entry = pending(h.ledger);

  const delivered = await h.api.tick();

  assert.deepEqual(h.resolved, []);
  assert.deepEqual(delivered, []);
  assert.equal(entry.status, "pending", "the ledger stays the fallback");
});

test("joins one in-flight resume across concurrent ticks", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness({
    resolve: async () => {
      await gate;
      h.liveAgents.set("parent-1", h.parent);
      return { agent: h.parent };
    },
  });
  pending(h.ledger);

  const first = h.api.tick();
  const second = h.api.tick();
  release();
  const results = await Promise.all([first, second]);

  assert.deepEqual(h.resolved, ["parent-1"]);
  assert.equal(
    results.flat().filter((id) => id === "child-1").length,
    1,
    "one delivery for one settlement",
  );
});

test("records a host settlement notice for a Session no preset listener covers", async () => {
  const h = harness();
  const entry = pending(h.ledger);
  const notice = {
    role: "user",
    id: "notice-1",
    content: [{ type: "text", text: "settled" }],
    source: { kind: "subagent-settled", form: "notice", senderSessionId: "child-1" },
  };

  h.fire("agent/inbox/inserted", { agent: h.parent, message: notice });

  assert.equal(entry.status, "collected", "the host notice collects the fallback entry");
  assert.deepEqual(await h.api.tick(), [], "the fallback wake is suppressed");
  assert.equal(h.delivered.length, 0);
});

test("backs off after a failed resume instead of retrying every tick", async () => {
  const h = harness({
    resolve: async () => {
      throw new Error("session is owned");
    },
  });
  const entry = pending(h.ledger);

  await h.api.tick();
  await h.api.tick();

  assert.deepEqual(h.resolved, ["parent-1"]);
  assert.equal(entry.status, "pending");
  assert.equal(h.delivered.length, 0);
});
