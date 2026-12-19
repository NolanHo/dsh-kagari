import assert from "node:assert/strict";
import test from "node:test";
import {
  collectTurnTimesFromEvents,
  installTurnTimesRoute,
  TURN_TIMES_ROUTE,
} from "../lib/turn-times-route.js";

test("collectTurnTimesFromEvents records send and final reply timestamps per turn", () => {
  const t1Start = Date.UTC(2026, 11, 7, 9, 0, 0);
  const t1User = Date.UTC(2026, 11, 7, 9, 0, 1);
  const t1ToolOnly = Date.UTC(2026, 11, 7, 9, 0, 5);
  const t1Steering = Date.UTC(2026, 11, 7, 9, 0, 10);
  const t1Answer = Date.UTC(2026, 11, 7, 9, 1, 30);
  const t1End = Date.UTC(2026, 11, 7, 9, 1, 31);
  const t2Start = Date.UTC(2026, 11, 7, 9, 5, 0);
  const t2End = Date.UTC(2026, 11, 7, 9, 6, 0);

  const rawEvents = [
    { type: "turn/start", time: t1Start, data: { turn: 1 } },
    { type: "user/message", time: t1User, data: { source: { kind: "user" }, content: [] } },
    // Tool-only assistant message must not overwrite final text reply timestamp.
    {
      type: "assistant/message",
      time: t1ToolOnly,
      data: { turn: 1, message: { content: [{ type: "tool-call" }] } },
    },
    // Later steering user message must not overwrite turn 1's initial send time.
    { type: "user/message", time: t1Steering, data: { source: { kind: "user" }, content: [] } },
    {
      type: "assistant/message",
      time: t1Answer,
      data: { turn: 1, message: { content: [{ type: "text", text: "Done." }] } },
    },
    { type: "turn/end", time: t1End, data: { turn: 1 } },
    // Turn 2 without text-bearing assistant message falls back to turn/end time.
    { type: "turn/start", time: t2Start, data: { turn: 2 } },
    { type: "turn/end", time: t2End, data: { turn: 2 } },
  ];

  const hostMap = collectTurnTimesFromEvents(rawEvents);
  assert.deepEqual(hostMap["1"], { sentAt: t1User, repliedAt: t1Answer });
  assert.deepEqual(hostMap["2"], { sentAt: t2Start, repliedAt: t2End });
});

test("installTurnTimesRoute serves live sessions, caches cold reads with revision/sizeBytes, opens read-only, and requires webserver auth", async () => {
  let registeredRoute;
  let openCalls = 0;
  let closeCalls = 0;
  let lastOpenAccess;
  let coldRevision = "rev-1";
  let coldSizeBytes = 123;
  const liveEvents = [
    { type: "turn/start", time: 1_700_000_000_000, data: { turn: 1 } },
    {
      type: "assistant/message",
      time: 1_700_000_060_000,
      data: { turn: 1, message: { content: [{ type: "text", text: "Hi" }] } },
    },
  ];
  const coldEvents = [
    { type: "turn/start", time: 1_700_001_000_000, data: { turn: 1 } },
    { type: "turn/end", time: 1_700_001_030_000, data: { turn: 1 } },
  ];

  const services = {
    webServer: {
      register(route) {
        registeredRoute = route;
        return () => {};
      },
    },
    sessionPersistence: {
      async stat(id) {
        if (id === "session-cold") return { revision: coldRevision, sizeBytes: coldSizeBytes };
        if (id === "session-unversioned") return {};
        return undefined;
      },
      async open(id, access) {
        openCalls += 1;
        lastOpenAccess = access;
        if (id !== "session-cold" && id !== "session-unversioned") return undefined;
        return {
          async read() {
            return { eventState: "frozen", events: coldEvents };
          },
          async close() {
            closeCalls += 1;
          },
        };
      },
    },
    sessions: {
      get(id) {
        return id === "session-live" ? { events: liveEvents } : undefined;
      },
    },
  };

  const ctx = {
    inject(deps, cb) {
      assert.deepEqual(deps, ["webServer", "sessionPersistence"]);
      cb({
        get: (name) => services[name],
        effect: (run) => run(),
      });
    },
  };

  installTurnTimesRoute(ctx);
  assert.ok(registeredRoute);
  assert.equal(registeredRoute.kind, "exact");
  assert.equal(registeredRoute.path, TURN_TIMES_ROUTE);
  assert.equal(registeredRoute.auth, "required");

  async function invoke(method, url, headers) {
    let statusCode = 0;
    let body = "";
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        body = String(chunk ?? "");
      },
    };
    await registeredRoute.handler({ method, url, headers }, res);
    return { statusCode, json: JSON.parse(body) };
  }

  const authed = { host: "127.0.0.1:3080", cookie: "dsh=ok" };

  // Rejects non-GET; authentication & origin fencing are enforced by WebServer (`auth: "required"`).
  assert.equal(
    (await invoke("POST", `${TURN_TIMES_ROUTE}?sessionId=session-live`, authed)).statusCode,
    405,
  );

  // Live session fast path (zero disk open).
  const liveResp = await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-live`, {
    host: "dsh.example.com",
    cookie: "dsh=ok",
  });
  assert.equal(liveResp.statusCode, 200);
  assert.deepEqual(liveResp.json, {
    ok: true,
    turns: { 1: { sentAt: 1_700_000_000_000, repliedAt: 1_700_000_060_000 } },
  });
  assert.equal(openCalls, 0);

  // Cold session read uses string "read" access and caches by revision/sizeBytes.
  const cold1 = await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-cold`, authed);
  const cold2 = await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-cold`, authed);
  assert.equal(cold1.statusCode, 200);
  assert.deepEqual(cold1.json, {
    ok: true,
    turns: { 1: { sentAt: 1_700_001_000_000, repliedAt: 1_700_001_030_000 } },
  });
  assert.deepEqual(cold2.json, cold1.json);
  assert.equal(openCalls, 1);
  assert.equal(closeCalls, 1);
  assert.equal(lastOpenAccess, "read");

  // Advancing revision invalidates the cached cold entry.
  coldRevision = "rev-2";
  coldSizeBytes = 256;
  await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-cold`, authed);
  assert.equal(openCalls, 2);

  // Empty stat object produces empty stamp (never "::") so it never caches stale reads.
  await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-unversioned`, authed);
  await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-unversioned`, authed);
  assert.equal(openCalls, 4);
});
