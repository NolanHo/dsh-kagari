import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  collectTurnTimesFromEvents,
  installTurnTimesRoute,
  TURN_TIMES_ROUTE,
} from "../lib/turn-times-route.js";

const CLIENT = new URL("../lib/client.js", import.meta.url);

async function loadClient(globals = {}) {
  let registration;
  const window = {
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
  };
  runInNewContext(await readFile(CLIENT, "utf8"), { window, console, URL, ...globals });
  assert.ok(registration, "client bundle registered a module-loader row");
  return registration;
}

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

test("installTurnTimesRoute serves live sessions, caches cold reads with revision/sizeBytes, opens read-only, and delegates to connection fence", async () => {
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
    connection: {
      requestRejection(req) {
        if (req.headers.host === "evil.example" || req.headers["sec-fetch-site"] === "cross-site") {
          return 403;
        }
        if (req.headers.cookie !== "dsh=ok") return 401;
        return undefined;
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
      assert.deepEqual(deps, ["webServer", "sessionPersistence", "connection"]);
      cb({
        get: (name) => services[name],
        effect: (run) => run(),
      });
    },
  };

  installTurnTimesRoute(ctx);
  assert.ok(registeredRoute);
  assert.equal(registeredRoute.path, TURN_TIMES_ROUTE);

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

  // Rejects non-GET, unauthenticated (401), and cross-site / untrusted Host (403).
  assert.equal(
    (await invoke("POST", `${TURN_TIMES_ROUTE}?sessionId=session-live`, authed)).statusCode,
    405,
  );
  assert.equal(
    (await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-live`, { host: "127.0.0.1:3080" }))
      .statusCode,
    401,
  );
  assert.equal(
    (await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-live`, { host: "evil.example" }))
      .statusCode,
    403,
  );
  assert.equal(
    (
      await invoke("GET", `${TURN_TIMES_ROUTE}?sessionId=session-live`, {
        host: "127.0.0.1:3080",
        "sec-fetch-site": "cross-site",
      })
    ).statusCode,
    403,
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

test("client bundle injects final-assistant timestamp CSS and decorates TurnNavigator preview tooltips (loaded & unloaded)", async () => {
  const sentAt = new Date().setHours(14, 20, 0, 0);
  const repliedAt = new Date().setHours(14, 22, 0, 0);
  const unloadedSentAt = new Date().setHours(9, 5, 0, 0);
  const unloadedReplyAt = new Date().setHours(9, 8, 0, 0);

  const entries = [
    { type: "event", event: { type: "turn/start", time: sentAt, data: { turn: 3 } } },
    {
      type: "event",
      event: {
        type: "assistant/message",
        time: repliedAt,
        data: { turn: 3, message: { content: [{ type: "text", text: "ok" }] } },
      },
    },
  ];

  const styles = [];
  const attrs = new Map([["id", "tip-1"]]);
  const children = [];
  let currentLabel = "跳转到第 3 轮";
  let currentIndex = "2";
  const tooltip = {
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    closest(sel) {
      if (sel === "nav") return nav;
      if (sel === "[data-conversation-session]") {
        return { getAttribute: () => "session-abc" };
      }
      return null;
    },
    querySelector(sel) {
      if (sel === "[data-kagari-turn-time]") return children[0] ?? null;
      return null;
    },
    prepend(el) {
      el.parentElement = tooltip;
      children.unshift(el);
    },
  };
  const button = {
    getAttribute(k) {
      if (k === "aria-label") return currentLabel;
      if (k === "data-index") return currentIndex;
      return null;
    },
  };
  const nav = { querySelector: () => button };

  const observers = [];
  class FakeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  const fetchCalls = [];
  const document = {
    baseURI: "http://127.0.0.1:3080/",
    documentElement: { lang: "zh-CN" },
    body: {},
    head: { append: (el) => styles.push(el) },
    getElementById: (id) => styles.find((s) => s.id === id) ?? null,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      const elAttrs = new Map();
      const el = {
        tag,
        id: "",
        className: "",
        textContent: "",
        parentElement: null,
        setAttribute: (k, v) => elAttrs.set(k, v),
        remove() {
          const idx = children.indexOf(el);
          if (idx !== -1) children.splice(idx, 1);
          const sIdx = styles.indexOf(el);
          if (sIdx !== -1) styles.splice(sIdx, 1);
        },
      };
      return el;
    },
    querySelectorAll(sel) {
      if (sel.includes("--turn-preview-center")) return [tooltip];
      if (sel === "[data-kagari-turn-time]") return [...children];
      return [];
    },
  };

  const spec = await loadClient({
    document,
    MutationObserver: FakeObserver,
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async (url) => {
      fetchCalls.push(String(url));
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            turns: { 1: { sentAt: unloadedSentAt, repliedAt: unloadedReplyAt } },
          };
        },
      };
    },
  });

  const disposers = [];
  let registeredDicts;
  const ctx = {
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") disposers.push(cleanup);
      return cleanup ?? (() => {});
    },
    locale: {
      register(_ns, dicts) {
        registeredDicts = dicts;
        return () => {};
      },
      bind() {
        return (key) => registeredDicts?.zh?.[key] ?? key;
      },
    },
    sessions: {
      binding: () => ({ eventSource: { getSnapshot: () => ({ entries }) } }),
      list: { getSnapshot: () => ({}), subscribe: () => () => {} },
    },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    uiWorkspace: {},
  };

  const plugin = spec.factory(() => ({}));
  plugin.apply(ctx);

  // 1. Stylesheet includes final-assistant-message always-visible clock and preview header styles.
  const mainStyle = styles.find((s) => s.id === "kagari-wait-timer-styles");
  assert.ok(mainStyle);
  assert.match(
    mainStyle.textContent,
    /\[data-turn-tail\]\[data-actions-reveal="hover"\] \[data-clock="end"\]\{opacity:1\}/,
  );
  assert.match(mainStyle.textContent, /\.kagari-turn-preview-time\{/);
  assert.match(mainStyle.textContent, /--turn-preview-height:124px/);

  // 2. Loaded turn 3 displays formatted send + reply time immediately with zero fetch.
  assert.equal(children.length, 1);
  assert.equal(children[0].className, "kagari-turn-preview-time");
  assert.equal(children[0].textContent, "发送 14:20 · 回复 14:22");
  assert.equal(tooltip.hasAttribute("data-kagari-turn-preview"), true);
  assert.equal(fetchCalls.length, 0);

  // 3. Hovering unloaded turn 1 lazily fetches /plugins/dsh-kagari/turn-times and updates tooltip.
  currentLabel = "加载并跳转到第 1 轮";
  currentIndex = "0";
  for (const obs of observers) obs.cb([]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /plugins\/dsh-kagari\/turn-times\?sessionId=session-abc$/);
  assert.equal(children.length, 1);
  assert.equal(children[0].textContent, "发送 09:05 · 回复 09:08");

  // 4. Disposal removes injected DOM nodes and disconnects observers.
  for (const d of disposers) d();
  assert.equal(children.length, 0);
  assert.equal(tooltip.hasAttribute("data-kagari-turn-preview"), false);
  assert.ok(observers.every((obs) => obs.disconnected));
});

test("turn-timestamps filters style/non-nav mutations without subtree querySelector and refreshes remoteCache when repliedAt is missing or session grows", async () => {
  const sentAt = new Date().setHours(10, 0, 0, 0);
  const repliedAt = new Date().setHours(10, 2, 0, 0);
  const entries = [];
  let outline = [{ turn: 1 }];
  let serverTurns = { 1: { sentAt } }; // Initially lacks repliedAt!

  const attrs = new Map([
    ["id", "tip-refresh"],
    ["role", "tooltip"],
    ["style", "--turn-preview-center: 50px"],
  ]);
  const children = [];
  const tooltip = {
    nodeType: 1,
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    closest(sel) {
      if (sel === "nav") return nav;
      if (sel === "[data-conversation-session]") {
        return { getAttribute: () => "session-refresh" };
      }
      return null;
    },
    querySelector(sel) {
      if (sel === "[data-kagari-turn-time]") return children[0] ?? null;
      return null;
    },
    prepend(el) {
      el.parentElement = tooltip;
      children.unshift(el);
    },
  };
  const button = {
    getAttribute(k) {
      if (k === "aria-label") return "Jump to turn 1";
      if (k === "data-index") return "0";
      return null;
    },
  };
  const nav = { querySelector: () => button };

  const observers = [];
  let rafCount = 0;
  let fetchCount = 0;
  const document = {
    baseURI: "http://127.0.0.1:3080/",
    documentElement: { lang: "en" },
    body: {},
    head: { append() {} },
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      const el = {
        tag,
        id: "",
        className: "",
        textContent: "",
        parentElement: null,
        setAttribute() {},
        remove() {
          const idx = children.indexOf(el);
          if (idx !== -1) children.splice(idx, 1);
        },
      };
      return el;
    },
    querySelectorAll(sel) {
      if (sel.includes("--turn-preview-center")) return [tooltip];
      if (sel === "[data-kagari-turn-time]") return [...children];
      return [];
    },
  };

  const spec = await loadClient({
    document,
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => {
      rafCount += 1;
      cb();
      return rafCount;
    },
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => {
      fetchCount += 1;
      const snapshot = structuredClone(serverTurns);
      return {
        ok: true,
        async json() {
          return { ok: true, turns: snapshot };
        },
      };
    },
  });

  const disposers = [];
  const ctx = {
    effect(run) {
      const cleanup = run();
      if (typeof cleanup === "function") disposers.push(cleanup);
      return cleanup ?? (() => {});
    },
    locale: {
      register: () => () => {},
      bind: () => (k) => (k === "sent" ? "Sent" : k === "reply" ? "Reply" : k),
    },
    sessions: {
      binding: () => ({ eventSource: { getSnapshot: () => ({ entries }) } }),
      list: {
        getSnapshot: () => ({
          projectionsBySession: { "session-refresh": { values: { turnOutline: outline } } },
        }),
        subscribe: () => () => {},
      },
    },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    uiWorkspace: {},
  };

  spec.factory(() => ({})).apply(ctx);
  await new Promise((r) => setTimeout(r, 10));

  // Initial fetch got turn 1 without repliedAt, and did NOT infinite-loop!
  assert.equal(fetchCount, 1);
  assert.equal(children[0]?.textContent, "Sent 10:00");

  // Non-tooltip style mutation & non-nav div insert must NOT querySelector the div or schedule scan.
  const turnObserver = observers[1];
  const rafsBefore = rafCount;
  let divQueried = false;
  const nonNavDiv = {
    nodeType: 1,
    tagName: "DIV",
    getAttribute: (a) => (a === "style" ? "color: red" : null),
    closest: () => null,
    querySelector: () => {
      divQueried = true;
      return null;
    },
  };
  turnObserver.cb([
    {
      type: "attributes",
      attributeName: "style",
      target: nonNavDiv,
      addedNodes: [],
      removedNodes: [],
    },
    { type: "childList", target: nonNavDiv, addedNodes: [nonNavDiv], removedNodes: [] },
  ]);
  assert.equal(divQueried, false, "non-nav subtree never ran querySelector");
  assert.equal(rafCount, rafsBefore, "unrelated style/div mutations did not schedule scan");

  // Next tooltip hover refreshes because cached turn 1 lacked repliedAt.
  serverTurns = { 1: { sentAt, repliedAt } };
  turnObserver.cb([
    {
      type: "attributes",
      attributeName: "style",
      target: tooltip,
      addedNodes: [],
      removedNodes: [],
    },
  ]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 2);
  assert.equal(children[0]?.textContent, "Sent 10:00 · Reply 10:02");

  // Now that repliedAt is present and session length is unchanged, hovering does NOT re-fetch.
  turnObserver.cb([
    {
      type: "attributes",
      attributeName: "style",
      target: tooltip,
      addedNodes: [],
      removedNodes: [],
    },
  ]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 2);

  // When session length grows (e.g. turnOutline grows), remoteCache invalidates and refreshes.
  outline = [{ turn: 1 }, { turn: 2 }];
  turnObserver.cb([
    {
      type: "attributes",
      attributeName: "style",
      target: tooltip,
      addedNodes: [],
      removedNodes: [],
    },
  ]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 3);

  for (const d of disposers) d();
});
