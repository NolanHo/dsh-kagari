import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

const CLIENT = new URL("../client.js", import.meta.url);
const MANIFEST = new URL("../package.json", import.meta.url);

/** Minimal React surface needed to inspect the wait row's render tree. */
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) };
  },
  useState(initial) {
    return [typeof initial === "function" ? initial() : initial, () => {}];
  },
  useEffect() {},
};

/** Load the browser bundle with the module-loader contract used by the web client. */
async function loadClient(globals = {}) {
  let registration;
  const window = {
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
  };
  runInNewContext(await readFile(CLIENT, "utf8"), { window, console, ...globals });
  assert.ok(registration, "client bundle registered a module-loader row");
  return { spec: registration };
}

function fakeContext(sessions = {}) {
  const registered = [];
  const locale = [];
  const ctx = {
    effect(run) {
      const cleanup = run();
      return typeof cleanup === "function" ? cleanup : () => {};
    },
    locale: {
      register(namespace, dictionaries) {
        locale.push({ namespace, dictionaries });
        return () => {};
      },
      bind() {
        return (key) => key;
      },
    },
    slots: {
      inject(name, run) {
        assert.ok(
          name === "tool.call.toolview" || name === "conversation.view",
          `unexpected slot injection: ${name}`,
        );
        run();
        return () => {};
      },
      register(spec, component) {
        registered.push({ spec, component });
        return () => {};
      },
    },
    sessions,
  };
  return { ctx, registered, locale };
}

/** Minimal DOM node carrying the attributes and child lookups the decorator uses. */
function fakeElement(tag) {
  const attrs = new Map();
  const children = [];
  const lookups = new Map();
  const element = {
    tag,
    children,
    className: "",
    textContent: "",
    isConnected: true,
    parent: null,
    session: null,
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    append(child) {
      children.push(child);
      child.parent = element;
      child.isConnected = true;
    },
    remove() {
      element.isConnected = false;
      if (element.parent !== null) {
        const index = element.parent.children.indexOf(element);
        if (index >= 0) element.parent.children.splice(index, 1);
      }
    },
    setLookup(selector, node) {
      lookups.set(selector, node);
    },
    querySelector(selector) {
      if (lookups.has(selector)) return lookups.get(selector);
      if (selector === "[data-kagari-wait-timer]") {
        return (
          children.find((child) => child.getAttribute("data-kagari-wait-timer") !== null) ?? null
        );
      }
      return null;
    },
    closest(selector) {
      return selector === "[data-conversation-session]" ? element.session : null;
    },
  };
  return element;
}

/** One live job_output row preserving the Host's disclosure header. */
function fakeJobRow({ header = true, wait = true, timeout } = {}) {
  const session = fakeElement("section");
  session.setAttribute("data-conversation-session", "session-1");
  const row = fakeElement("div");
  row.setAttribute("data-chat-call-id", "call-1");
  row.session = session;
  const tool = fakeElement("div");
  tool.setAttribute("data-tool", "job_output");
  tool.setAttribute("data-state", "running");
  row.setLookup('[data-tool="job_output"]', tool);
  if (header) {
    const headerElement = fakeElement("div");
    headerElement.setAttribute("data-disclosure-header", "");
    tool.setLookup("[data-disclosure-header]", headerElement);
  }
  const document = {
    head: fakeElement("head"),
    body: fakeElement("body"),
    getElementById() {
      return null;
    },
    createElement(tag) {
      return fakeElement(tag);
    },
    querySelectorAll(selector) {
      return selector === "[data-chat-call-id]" ? [row] : [];
    },
  };
  const callTime = Date.now() - 42_000;
  const sessions = {
    binding() {
      return {
        eventSource: {
          getSnapshot() {
            return {
              entries: [
                {
                  type: "event",
                  event: {
                    type: "tool/call",
                    time: callTime,
                    data: {
                      callId: "call-1",
                      name: "job_output",
                      arguments: JSON.stringify({
                        wait,
                        ...(timeout === undefined ? {} : { timeout_ms: timeout }),
                      }),
                    },
                  },
                },
              ],
            };
          },
        },
      };
    },
  };
  return { document, sessions, tool };
}

test("declares the KAGARI browser plugin in the package manifest", async () => {
  const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
  assert.equal(manifest.exports["./client"], "./client.js");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.ok(manifest.files.includes("client.js"));
});

test("registers the two standard wait-tool views", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered, locale } = fakeContext();
  plugin.apply(ctx);

  assert.deepEqual(Array.from(plugin.inject), ["slots", "locale", "sessions"]);
  const toolViews = registered.filter((entry) => entry.spec.name === "tool.call.toolview");
  assert.deepEqual(
    toolViews.map((entry) => entry.spec.key),
    ["wait_for", "wait_agent"],
  );
  assert.ok(toolViews.every((entry) => entry.spec.locale === "kagari.wait"));
  assert.ok(
    locale.some(
      (entry) =>
        entry.namespace === "kagari.wait" && entry.dictionaries.zh && entry.dictionaries.en,
    ),
  );
});

test("renders elapsed and the known wait limit", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);
  const row = registered.find((entry) => entry.spec.key === "wait_for").component;
  const startedAt = Date.now() - 42_000;
  const tree = row({
    toolName: "wait_for",
    block: {
      phase: "start",
      time: startedAt,
      argsRaw: JSON.stringify({
        condition: { kind: "file", path: "/tmp/build.done" },
        timeout_ms: 60_000,
      }),
    },
    t: (key) => key,
  });
  const timer = tree.children[0].children[1];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.match(rendered.children[0], /^00:42 \/ 01:00$/);
});

test("shows a settled wait's elapsed duration without the live limit", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);
  const row = registered.find((entry) => entry.spec.key === "wait_agent").component;
  const callTime = Date.now() - 72_000;
  const tree = row({
    toolName: "wait_agent",
    block: {
      kind: "tool-result",
      time: callTime + 72_000,
      callTime,
      call: { argsRaw: JSON.stringify({ subagent_ids: ["child-1"] }) },
      content: [{ type: "text", text: "satisfied" }],
    },
    t: (key) => key,
  });
  const timer = tree.children[0].children[1];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.equal(rendered.children[0], "01:12");
  assert.equal(rendered.props["aria-label"], "waited");
  assert.equal(rendered.props["data-settled"], "");
  assert.equal(tree.children[1].type, "details");
});

test("a wait_agent call counts a single id and shows the hourly ceiling", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);
  const row = registered.find((entry) => entry.spec.key === "wait_agent").component;
  const tree = row({
    toolName: "wait_agent",
    block: {
      phase: "start",
      time: Date.now(),
      argsRaw: JSON.stringify({ agent_id: "child-1" }),
    },
    t: (key) => key,
  });
  const timer = tree.children[0].children[1];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.match(rendered.children[0], /\/ 01:00:00$/);
});

test("decorates job_output with the default one-minute limit", async () => {
  const { document, sessions, tool } = fakeJobRow({ timeout: undefined });
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    console: { warn() {} },
  });
  const plugin = spec.factory(() => React);
  plugin.apply(fakeContext(sessions).ctx);
  const header = tool.querySelector("[data-disclosure-header]");
  const timer = header.children.find(
    (child) => child.getAttribute("data-kagari-wait-timer") !== null,
  );
  assert.match(timer.textContent, /^00:42 \/ 01:00$/);
});
test("decorates job_output with elapsed and the explicit limit", async () => {
  const { document, sessions, tool } = fakeJobRow({ timeout: 60_000 });
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    console: { warn() {} },
  });
  const plugin = spec.factory(() => React);
  plugin.apply(fakeContext(sessions).ctx);
  const header = tool.querySelector("[data-disclosure-header]");
  const timer = header.children.find(
    (child) => child.getAttribute("data-kagari-wait-timer") !== null,
  );
  assert.ok(timer, "timer appended to the official header");
  assert.match(timer.textContent, /^00:42 \/ 01:00$/);
});

test("falls back untouched with a warning when the job row header is unavailable", async () => {
  const { document, sessions, tool } = fakeJobRow({ header: false });
  const warnings = [];
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    console: { warn: (...args) => warnings.push(args.join(" ")) },
  });
  const plugin = spec.factory(() => React);
  plugin.apply(fakeContext(sessions).ctx);
  assert.equal(tool.children.length, 0);
  assert.ok(warnings.some((message) => message.includes("tool row header is unavailable")));
});

test("registers a read-only orders view and rebuilds orders from tool traffic", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered, locale } = fakeContext();
  plugin.apply(ctx);

  const view = registered.find((entry) => entry.spec.name === "conversation.view");
  assert.ok(view, "the orders view is registered");
  assert.equal(view.spec.id, "kagari-orders");
  assert.ok(locale.some((entry) => entry.namespace === "kagari.orders"));

  const entries = [
    {
      type: "event",
      event: {
        type: "tool/call",
        time: 1,
        data: {
          callId: "call-1",
          name: "subagent",
          arguments: JSON.stringify({
            order: { goal: "ship the store", risk: "normal" },
            prompt: "go",
          }),
        },
      },
    },
    {
      type: "event",
      event: {
        type: "tool/result",
        data: {
          message: {
            callId: "call-1",
            content: [
              { type: "text", text: JSON.stringify({ orderId: "W-1", orderState: "working" }) },
            ],
          },
        },
      },
    },
    {
      type: "event",
      event: {
        type: "tool/call",
        time: 2,
        data: {
          callId: "call-2",
          name: "order_comment",
          arguments: JSON.stringify({ order_id: "W-1", kind: "question", body: "which branch?" }),
        },
      },
    },
    {
      type: "event",
      event: {
        type: "tool/result",
        data: {
          message: {
            callId: "call-3",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  orders: [
                    {
                      id: "W-1",
                      state: "blocked",
                      risk: "normal",
                      goal: "ship the store",
                      unread: 2,
                    },
                  ],
                }),
              },
            ],
          },
        },
      },
    },
  ];
  const rows = plugin.__viewModel.buildOrders(entries);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "W-1");
  assert.equal(rows[0].state, "blocked");
  assert.equal(rows[0].comments.length, 1);
  assert.equal(rows[0].comments[0].kind, "question");
});

test("rebuilds an order from a pre-rename tool call", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx } = fakeContext();
  plugin.apply(ctx);

  // Sessions recorded before the rename persist `name: "spawn"`; the card must
  // not disappear because the tool is now called `subagent`.
  const entries = [
    {
      type: "event",
      event: {
        type: "tool/call",
        time: 1,
        data: {
          callId: "call-old",
          name: "spawn",
          arguments: JSON.stringify({
            order: { goal: "ship the old one", risk: "low" },
            prompt: "go",
          }),
        },
      },
    },
  ];
  const rows = plugin.__viewModel.buildOrders(entries);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].goal, "ship the old one");
  assert.equal(rows[0].state, "open");
});
