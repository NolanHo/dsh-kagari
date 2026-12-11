import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

const CLIENT = new URL("../lib/client.js", import.meta.url);
const MANIFEST = new URL("../package.json", import.meta.url);

/** Minimal React surface needed to inspect the wait row's render tree. */
const React = {
  Fragment: Symbol("Fragment"),
  createElement(type, props, ...children) {
    // React drops null/undefined/boolean children; mirroring that keeps the
    // fixture's rendered tree comparable to the real one.
    const kept = children
      .flat(Infinity)
      .filter((child) => child !== null && child !== undefined && typeof child !== "boolean");
    return { type, props: props ?? {}, children: kept };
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

function fakeContext(sessions = {}, extras = {}) {
  const registered = [];
  const locale = [];
  const services = { sessions, ...extras };
  const ctx = {
    effect(run) {
      const cleanup = run();
      return typeof cleanup === "function" ? cleanup : () => {};
    },
    get(service) {
      return services[service];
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
    ...extras,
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

/** Minimal composer/document surface for the keyboard policy tests. */
function fakeComposerDocument({ disabled = false, stop = false } = {}) {
  const listeners = new Map();
  const styles = [];
  const commands = [];
  let clicks = 0;
  const button = {
    disabled,
    hasAttribute() {
      return false;
    },
    querySelector(selector) {
      return stop && selector === "svg rect" ? {} : null;
    },
    click() {
      clicks += 1;
    },
  };
  const card = {
    querySelectorAll(selector) {
      return selector === "button" ? [button] : [];
    },
  };
  const input = {
    isConnected: true,
    getAttribute(name) {
      return name === "contenteditable" ? "true" : null;
    },
    hasAttribute() {
      return false;
    },
    closest(selector) {
      if (selector === "[data-composer-input]") return input;
      if (selector === "[data-composer-card]") return card;
      return null;
    },
  };
  const document = {
    body: null,
    head: {
      append(style) {
        styles.push(style);
      },
    },
    getElementById() {
      return null;
    },
    createElement(tag) {
      return { tag, id: "", textContent: "", remove() {} };
    },
    addEventListener(type, listener) {
      const entries = listeners.get(type) ?? [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((entry) => entry !== listener),
      );
    },
    execCommand(command) {
      commands.push(command);
      return true;
    },
    getSelection() {
      return { rangeCount: 0 };
    },
  };
  return { document, input, button, listeners, styles, commands, clicks: () => clicks };
}

/** One keydown carrying the fields the composer policy reads. */
function composerKey(overrides = {}) {
  return {
    key: "Enter",
    keyCode: 13,
    isComposing: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    defaultPrevented: false,
    repeat: false,
    prevented: false,
    stopped: false,
    getModifierState() {
      return false;
    },
    preventDefault() {
      this.defaultPrevented = true;
      this.prevented = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
    },
    ...overrides,
  };
}

/** One live blocking wait row (`job_output` or `wait_agent`) preserving the Host's disclosure header. */
function fakeWaitToolRow({
  toolName = "job_output",
  header = true,
  state = "running",
  wait = true,
  match,
  timeout,
  agent = "child-1",
} = {}) {
  const session = fakeElement("section");
  session.setAttribute("data-conversation-session", "session-1");
  const row = fakeElement("div");
  row.setAttribute("data-chat-call-id", "call-1");
  row.session = session;
  const tool = fakeElement("div");
  tool.setAttribute("data-tool", toolName);
  tool.setAttribute("data-state", state);
  row.setLookup(`[data-tool="${toolName}"]`, tool);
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
  const args =
    toolName === "wait_agent"
      ? {
          agent,
          ...(timeout === undefined ? {} : { timeout_ms: timeout }),
        }
      : {
          ...(wait === undefined ? {} : { wait }),
          ...(match === undefined ? {} : { match }),
          ...(timeout === undefined ? {} : { timeout_ms: timeout }),
        };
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
                      name: toolName,
                      arguments: JSON.stringify(args),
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

function fakeJobRow(options = {}) {
  return fakeWaitToolRow({ toolName: "job_output", ...options });
}

test("declares the KAGARI browser plugin and its client service injects in the package manifest", async () => {
  const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
  assert.equal(manifest.exports["./client"], "./lib/client.js");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-workspace"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-session"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-session-status"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-api-session-controller"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-locale"));
  assert.ok(manifest.files.includes("lib"));
});

test("injects uiWorkspace, uiSession, and uiSession.sessionStatus and leaves wait_agent rendering to the Host DetailsRow", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered, locale } = fakeContext();
  plugin.apply(ctx);

  assert.deepEqual(Array.from(plugin.inject), [
    "locale",
    "sessions",
    "uiWorkspace",
    "uiSession",
    "uiSession.sessionStatus",
  ]);
  assert.deepEqual(registered, [], "no keyed tool view shadows the Host's structured DetailsRow");
  assert.ok(
    locale.some(
      (entry) =>
        entry.namespace === "kagari.wait" && entry.dictionaries.zh && entry.dictionaries.en,
    ),
  );
});

test("decorates running wait_agent rows with elapsed time and clamped deadline (10s..10m, default 5m)", async () => {
  const cases = [
    ["default 5m", undefined, /^00:42 \/ 05:00$/],
    ["floor 10s", 1_000, /^00:42 \/ 00:10$/],
    ["explicit 2m", 120_000, /^00:42 \/ 02:00$/],
    ["explicit 6m40s", 400_000, /^00:42 \/ 06:40$/],
    ["ceiling 10m", 3_600_000, /^00:42 \/ 10:00$/],
  ];
  for (const [label, timeout, expected] of cases) {
    const { document, sessions, tool } = fakeWaitToolRow({ toolName: "wait_agent", timeout });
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
    assert.ok(timer, label);
    assert.match(timer.textContent, expected, label);
  }
});

test("leaves settled wait_agent rows clean for the Host DetailsRow", async () => {
  const { document, sessions, tool } = fakeWaitToolRow({
    toolName: "wait_agent",
    state: "ok",
    timeout: 120_000,
  });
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
  spec.factory(() => React).apply(fakeContext(sessions).ctx);
  const header = tool.querySelector("[data-disclosure-header]");
  assert.equal(header.children.length, 0);
});

/** Load the plugin against a fake composer document and return its keydown route. */
async function loadComposer(options = {}) {
  const fixture = fakeComposerDocument(options);
  const { spec } = await loadClient({
    document: fixture.document,
    console: { warn() {} },
  });
  const plugin = spec.factory(() => React);
  plugin.apply(fakeContext().ctx);
  const keydown = fixture.listeners.get("keydown")?.[0];
  assert.ok(keydown, "composer keydown listener registered");
  return { ...fixture, keydown };
}

test("Enter leaves the draft and inserts a native line break", async () => {
  const { input, keydown, commands, clicks } = await loadComposer();
  const event = composerKey({ target: input });
  keydown(event);

  assert.equal(event.shiftKey, true, "keymap sees a line-break gesture");
  assert.equal(event.prevented, true, "the browser's duplicate break is suppressed");
  assert.equal(event.stopped, false, "the Host keymap still receives the event");
  assert.deepEqual(commands, []);
  assert.equal(clicks(), 0);
});

test("Cmd+Enter sends through the primary action instead of inserting a break", async () => {
  const { input, keydown, commands, clicks, button } = await loadComposer();
  const event = composerKey({ target: input, metaKey: true });
  keydown(event);

  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true);
  assert.deepEqual(commands, []);
  assert.equal(clicks(), 1);
  assert.equal(button.disabled, false);
});

test("Ctrl+Enter shares the send gesture", async () => {
  const { input, keydown, clicks } = await loadComposer();
  const event = composerKey({ target: input, ctrlKey: true });
  keydown(event);

  assert.equal(event.prevented, true);
  assert.equal(clicks(), 1);
});

test("the Stop action is not clicked by Cmd+Enter", async () => {
  const { input, keydown, clicks } = await loadComposer({ stop: true });
  const event = composerKey({ target: input, metaKey: true });
  keydown(event);

  assert.equal(event.prevented, true);
  assert.equal(clicks(), 0);
});

test("Enter outside the composer and during IME composition passes through", async () => {
  const { keydown } = await loadComposer();
  const outside = composerKey({ target: { closest: () => null } });
  keydown(outside);
  assert.equal(outside.prevented, false);

  const composing = await loadComposer();
  const event = composerKey({ target: composing.input, isComposing: true });
  composing.keydown(event);
  assert.equal(event.prevented, false);
});

test("falls back to an inserted line break when the event cannot be retagged", async () => {
  const { input, keydown, commands } = await loadComposer();
  const event = composerKey({ target: input });
  Object.defineProperty(event, "shiftKey", { configurable: false, value: false });
  keydown(event);

  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true);
  assert.deepEqual(commands, ["insertLineBreak"]);
});

test("injects the compact mobile goal strip", async () => {
  const { styles } = await loadComposer();
  const style = styles.find((entry) => entry.id === "kagari-composer-styles");
  assert.ok(style, "composer style injected");
  assert.match(style.textContent, /data-goal-bar="dsh-better-goal"/);
  assert.match(style.textContent, /data-expanded="false"\] \.dbg-objectiveText\{display:none\}/);
});

test("decorates job_output with the default two-minute limit", async () => {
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
  assert.match(timer.textContent, /^00:42 \/ 02:00$/);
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

test("decorates job_output({ match }) without wait: true and skips non-waiting reads", async () => {
  for (const [label, opts, expected] of [
    [
      "match implies wait",
      { wait: undefined, match: "ready", timeout: 90_000 },
      /^00:42 \/ 01:30$/,
    ],
    ["plain read skips timer", { wait: false, match: undefined, timeout: undefined }, null],
  ]) {
    const { document, sessions, tool } = fakeJobRow(opts);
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
    if (expected === null) {
      assert.equal(timer, undefined, label);
    } else {
      assert.ok(timer, label);
      assert.match(timer.textContent, expected, label);
    }
  }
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

test("an external child row opens that child's Session", async () => {
  const handlers = new Map();
  const document = {
    addEventListener(type, handler) {
      handlers.set(type, handler);
    },
    removeEventListener(type) {
      handlers.delete(type);
    },
    // The rest of the plugin installs styles and timers through the same object.
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, append() {} }),
    head: { append() {} },
    documentElement: { setAttribute() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const opened = [];
  const sessions = {
    list: {
      getSnapshot: () => ({
        projectionsBySession: {
          "parent-1": {
            values: {
              subagentCatalog: [
                { id: "child-native", mode: "continuable", label: "native work", name: "agent-1" },
                {
                  id: "child-ext",
                  mode: "external",
                  label: "consult-cuda-assert",
                  name: "agent-4",
                },
              ],
            },
          },
        },
      }),
    },
  };
  const { spec } = await loadClient({ document });
  const { ctx } = fakeContext(sessions);
  ctx.uiWorkspace = { openSession: (id) => opened.push(id) };
  spec.factory(() => React).apply(ctx);

  const row = {
    getAttribute: (name) => (name === "aria-label" ? "consult-cuda-assert agent-4 3m" : null),
  };
  const click = handlers.get("click");
  assert.equal(typeof click, "function", "the decorator installed a click listener");
  click({ target: { closest: () => row }, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, ["child-ext"], "the external child opens by its Session id");

  // A row that names nothing in any catalog is left to the Host.
  click({
    target: { closest: () => ({ getAttribute: () => "some other row" }) },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(opened, ["child-ext"]);
});

/** Minimal fake document covering styles, the click decorator, and the badge pass. */
function fakeDocument(rows) {
  return {
    body: {},
    listeners: new Map(),
    addEventListener(type, handler) {
      this.listeners.set(type, handler);
    },
    removeEventListener(type) {
      this.listeners.delete(type);
    },
    querySelectorAll: (selector) => (selector.includes("[data-subagent-panel]") ? rows : []),
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({
      textContent: "",
      style: {},
      setAttribute() {},
      append() {},
      remove() {},
    }),
    head: { append() {} },
    documentElement: { setAttribute() {} },
  };
}

test("an external child tracks live uiSession.sessionStatus transitions dynamically", async () => {
  const row = {
    attrs: new Map([["aria-label", "hang-analyst agent-14 3m"]]),
    children: [],
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    },
    querySelector(selector) {
      if (selector === "[data-kagari-child-state]") {
        return this.children.find((child) => child.attr === "data-kagari-child-state") ?? null;
      }
      return null;
    },
    appendChild(child) {
      this.children.push(child);
    },
  };
  const document = {
    ...fakeDocument([row]),
    createElement: () => {
      const node = {
        textContent: "",
        attr: "",
        style: {},
        setAttribute(name) {
          this.attr = name;
        },
        append() {},
        remove() {
          const idx = row.children.indexOf(node);
          if (idx >= 0) row.children.splice(idx, 1);
        },
      };
      return node;
    },
  };
  let statusMap = new Map();
  const statusListeners = new Set();
  const uiSession = {
    sessionStatus: {
      getSnapshot: () => statusMap,
      subscribe(fn) {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
    },
  };
  const sessions = {
    list: {
      // Subagent intentionally absent from sessions.list.byId (includeSubagents: false).
      getSnapshot: () => ({
        byId: {},
        projectionsBySession: {
          "parent-1": {
            values: {
              subagentCatalog: [
                { id: "child-ext", mode: "external", label: "hang-analyst", name: "agent-14" },
              ],
            },
          },
        },
      }),
    },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries: [] }) } }),
  };
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx } = fakeContext(sessions, { uiSession });
  spec.factory(() => React).apply(ctx);
  assert.equal(row.children.length, 0, "initially unknown -> no badge");

  // Transition to running via live uiSession.sessionStatus push.
  statusMap = new Map([["child-ext", { running: true }]]);
  for (const fn of statusListeners) fn();
  assert.equal(row.children.length, 1, "running -> badge added dynamically");
  assert.equal(row.children[0].textContent, "● running");

  // Transition to idle -> badge removed cleanly.
  statusMap = new Map([["child-ext", { running: false }]]);
  for (const fn of statusListeners) fn();
  assert.equal(row.children.length, 0, "idle -> badge removed dynamically");
});

test("an external child that is running gets a badge", async () => {
  const row = {
    attrs: new Map([["aria-label", "hang-analyst agent-14 3m"]]),
    children: [],
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    },
    appendChild(child) {
      this.children.push(child);
    },
  };
  const document = fakeDocument([row]);
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: { "child-ext": { running: true } },
        projectionsBySession: {
          "parent-1": {
            values: {
              subagentCatalog: [
                { id: "child-ext", mode: "external", label: "hang-analyst", name: "agent-14" },
              ],
            },
          },
        },
      }),
    },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries: [] }) } }),
  };
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx } = fakeContext(sessions);
  spec.factory(() => React).apply(ctx);
  assert.equal(row.children.length, 1, "the row received one badge");
  assert.equal(row.children[0].textContent, "● running");
});

test("an unknown child gets no badge instead of a guessed one", async () => {
  const row = {
    attrs: new Map([["aria-label", "split-capture-3 agent-17 12m"]]),
    children: [],
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    },
    appendChild(child) {
      this.children.push(child);
    },
  };
  const document = fakeDocument([row]);
  const sessions = {
    list: {
      getSnapshot: () => ({
        // No summary for this child: the client never loaded its Session.
        byId: {},
        projectionsBySession: {
          "parent-1": {
            values: {
              subagentCatalog: [
                {
                  id: "child-ext",
                  mode: "external",
                  label: "split-capture-3",
                  name: "agent-17",
                },
              ],
            },
          },
        },
      }),
    },
    binding: () => ({
      eventSource: {
        getSnapshot: () => ({
          entries: [
            { type: "subagent/start", data: { id: "child-ext" } },
            { type: "subagent/end", data: { id: "other-child" } },
          ],
        }),
      },
    }),
  };
  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx } = fakeContext(sessions);
  spec.factory(() => React).apply(ctx);
  // The lifecycle bus never reaches the session log, so a child the client has
  // not listed stays unbadged rather than claiming to run on a guess.
  assert.equal(row.children.length, 0);
});

test("external children scope projection lookup to owning [data-conversation-session] and avoid substring collisions", async () => {
  function makeRow(sessionId, ariaLabel) {
    return {
      attrs: new Map([["aria-label", ariaLabel]]),
      children: [],
      getAttribute(name) {
        return this.attrs.has(name) ? this.attrs.get(name) : null;
      },
      closest(selector) {
        if (selector === "[data-conversation-session]") {
          return {
            getAttribute: (attr) => (attr === "data-conversation-session" ? sessionId : null),
          };
        }
        return null;
      },
      querySelector(selector) {
        if (selector === "[data-kagari-child-state]") {
          return this.children.find((child) => child.attr === "data-kagari-child-state") ?? null;
        }
        return null;
      },
      appendChild(child) {
        this.children.push(child);
      },
    };
  }

  const rowA = makeRow("session-a", "worker agent-1 2m");
  const rowB = makeRow("session-b", "worker agent-1 2m");
  const rowNoSubstring = makeRow("session-a", "worker agent-10 2m");
  const document = {
    ...fakeDocument([rowA, rowB, rowNoSubstring]),
    createElement: () => ({
      textContent: "",
      attr: "",
      style: {},
      setAttribute(name) {
        this.attr = name;
      },
      append() {},
      remove() {},
    }),
  };

  const opened = [];
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          "child-a": { running: true },
          "child-b": { running: false },
        },
        projectionsBySession: {
          "session-a": {
            values: {
              subagentCatalog: [
                { id: "child-a", mode: "external", label: "worker", name: "agent-1" },
              ],
            },
          },
          "session-b": {
            values: {
              subagentCatalog: [
                { id: "child-b", mode: "external", label: "worker", name: "agent-1" },
              ],
            },
          },
        },
      }),
    },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries: [] }) } }),
  };

  const { spec } = await loadClient({
    document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx } = fakeContext(sessions);
  ctx.uiWorkspace = { openSession: (id) => opened.push(id) };
  spec.factory(() => React).apply(ctx);

  assert.equal(rowA.children.length, 1, "session-a running child gets badge");
  assert.equal(rowB.children.length, 0, "session-b idle child does not inherit session-a badge");
  assert.equal(rowNoSubstring.children.length, 0, "agent-1 does not substring-match agent-10");

  const click = document.listeners.get("click");
  click({ target: { closest: () => rowB }, preventDefault() {}, stopPropagation() {} });
  click({ target: { closest: () => rowA }, preventDefault() {}, stopPropagation() {} });
  click({ target: { closest: () => rowNoSubstring }, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, ["child-b", "child-a"]);
});

test("external children scope document.body-portaled subagent panel via uiSession or unique [data-conversation-session]", async () => {
  function makePortaledRow(ariaLabel) {
    return {
      attrs: new Map([["aria-label", ariaLabel]]),
      children: [],
      getAttribute(name) {
        return this.attrs.has(name) ? this.attrs.get(name) : null;
      },
      // DSH renders [data-subagent-panel] via createPortal(..., document.body),
      // so closest("[data-conversation-session]") is always null.
      closest() {
        return null;
      },
      querySelector(selector) {
        if (selector === "[data-kagari-child-state]") {
          return this.children.find((child) => child.attr === "data-kagari-child-state") ?? null;
        }
        return null;
      },
      appendChild(child) {
        this.children.push(child);
      },
    };
  }

  function makeSessionContainer(sessionId) {
    return {
      getAttribute(attr) {
        return attr === "data-conversation-session" ? sessionId : null;
      },
    };
  }

  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          "child-a": { running: true },
          "child-b": { running: false },
        },
        projectionsBySession: {
          "session-a": {
            values: {
              subagentCatalog: [
                { id: "child-a", mode: "external", label: "worker", name: "agent-1" },
              ],
            },
          },
          "session-b": {
            values: {
              subagentCatalog: [
                { id: "child-b", mode: "external", label: "worker", name: "agent-1" },
              ],
            },
          },
        },
      }),
    },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries: [] }) } }),
  };

  // Case 1: Portaled panel alongside a single active [data-conversation-session="session-b"].
  const rowSingle = makePortaledRow("worker agent-1 2m");
  const docSingle = {
    ...fakeDocument([rowSingle]),
    querySelectorAll(selector) {
      if (selector === '[data-subagent-panel] [role="treeitem"]') return [rowSingle];
      if (selector === "[data-conversation-session]") return [makeSessionContainer("session-b")];
      return [];
    },
    createElement: () => ({
      textContent: "",
      attr: "",
      style: {},
      setAttribute(name) {
        this.attr = name;
      },
      append() {},
      remove() {},
    }),
  };
  const openedSingle = [];
  const { spec: specSingle } = await loadClient({
    document: docSingle,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx: ctxSingle } = fakeContext(sessions, {
    uiWorkspace: { openSession: (id) => openedSingle.push(id) },
  });
  specSingle.factory(() => React).apply(ctxSingle);
  assert.equal(
    rowSingle.children.length,
    0,
    "portaled row scoped to idle session-b must not inherit session-a's running badge",
  );
  docSingle.listeners.get("click")({
    target: { closest: () => rowSingle },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(openedSingle, ["child-b"]);

  // Case 2: Multiple [data-conversation-session] panes on page, disambiguated by uiSession.adapter.current.
  const rowMulti = makePortaledRow("worker agent-1 2m");
  const docMulti = {
    ...fakeDocument([rowMulti]),
    querySelectorAll(selector) {
      if (selector === '[data-subagent-panel] [role="treeitem"]') return [rowMulti];
      if (selector === "[data-conversation-session]") {
        return [makeSessionContainer("session-b"), makeSessionContainer("session-a")];
      }
      return [];
    },
    createElement: () => ({
      textContent: "",
      attr: "",
      style: {},
      setAttribute(name) {
        this.attr = name;
      },
      append() {},
      remove() {},
    }),
  };
  const openedMulti = [];
  const { spec: specMulti } = await loadClient({
    document: docMulti,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (run) => run(),
  });
  const { ctx: ctxMulti } = fakeContext(sessions, {
    uiWorkspace: { openSession: (id) => openedMulti.push(id) },
    uiSession: {
      adapter: {
        current: {
          getSnapshot: () => ({ key: "session-a" }),
          subscribe: () => () => {},
        },
      },
    },
  });
  specMulti.factory(() => React).apply(ctxMulti);
  assert.equal(
    rowMulti.children.length,
    1,
    "uiSession active binding scopes portaled row to session-a",
  );
  docMulti.listeners.get("click")({
    target: { closest: () => rowMulti },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(openedMulti, ["child-a"]);
});

test("external child observer guards null body, ignores self-badge/unrelated mutations, and cancels rAF on dispose", async () => {
  // Null body guard: should not throw or observe.
  let observeCalls = 0;
  const nullBodyDoc = { ...fakeDocument([]), body: null };
  const { spec: specNull } = await loadClient({
    document: nullBodyDoc,
    MutationObserver: class {
      observe() {
        observeCalls += 1;
      }
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  specNull.factory(() => React).apply(fakeContext().ctx);
  assert.equal(observeCalls, 0);

  // Observer filtering + rAF cancel on dispose.
  const observers = [];
  const cancelled = [];
  let nextRaf = 1;
  const scheduledCbs = new Map();
  const doc = fakeDocument([]);
  const { spec } = await loadClient({
    document: doc,
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => {
      const id = nextRaf++;
      scheduledCbs.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      cancelled.push(id);
      scheduledCbs.delete(id);
    },
  });
  const disposers = [];
  const { ctx } = fakeContext({
    list: { getSnapshot: () => ({ projectionsBySession: {} }), subscribe: () => () => {} },
  });
  const origEffect = ctx.effect;
  ctx.effect = (run) => {
    const cleanup = origEffect(run);
    disposers.push(cleanup);
    return cleanup;
  };
  spec.factory(() => React).apply(ctx);
  // Drain the initial paint rAF.
  for (const [, cb] of Array.from(scheduledCbs)) cb();
  scheduledCbs.clear();
  const rafsBefore = nextRaf;

  // Unrelated div outside [data-subagent-panel] and self-badge mutation must NOT schedule paint.
  const unrelatedEl = {
    nodeType: 1,
    hasAttribute: () => false,
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
  };
  const selfBadgeEl = {
    nodeType: 1,
    hasAttribute: (attr) => attr === "data-kagari-child-state",
    closest: () => ({}),
    matches: () => false,
    querySelector: () => null,
  };
  const subagentObserver = observers.at(-1);
  subagentObserver.cb([
    { type: "childList", target: unrelatedEl, addedNodes: [unrelatedEl], removedNodes: [] },
    { type: "childList", target: unrelatedEl, addedNodes: [selfBadgeEl], removedNodes: [] },
  ]);
  assert.equal(nextRaf, rafsBefore, "unrelated and self-badge mutations did not schedule rAF");

  // Relevant treeitem insertion schedules rAF, and dispose cancels it.
  const treeitemEl = {
    nodeType: 1,
    hasAttribute: () => false,
    closest: () => null,
    matches: (sel) => sel.includes("treeitem"),
    querySelector: () => null,
  };
  subagentObserver.cb([
    { type: "childList", target: unrelatedEl, addedNodes: [treeitemEl], removedNodes: [] },
  ]);
  assert.equal(nextRaf, rafsBefore + 1);
  for (const d of disposers) d();
  assert.ok(cancelled.includes(rafsBefore), "pending rAF was cancelled on dispose");
});

test("job timers start setInterval lazily only while active, clear when idle, and short-circuit mutations outside conversation", async () => {
  let intervalsStarted = 0;
  let intervalsCleared = 0;
  let nextIntervalId = 100;
  const observers = [];
  const cancelledRafs = [];
  let nextRaf = 1;
  const rafQueue = new Map();

  // 1. Settled row: zero intervals started.
  const settled = fakeWaitToolRow({ toolName: "wait_agent", state: "ok", timeout: 60_000 });
  const { spec: specSettled } = await loadClient({
    document: settled.document,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: () => {
      intervalsStarted += 1;
      return nextIntervalId++;
    },
    clearInterval: () => {
      intervalsCleared += 1;
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    console: { warn() {} },
  });
  specSettled.factory(() => React).apply(fakeContext(settled.sessions).ctx);
  assert.equal(intervalsStarted, 0, "no setInterval when timers.size === 0");

  // 2. Running row: starts interval, clears when row settles, short-circuits outside mutations, cancels pending rAF.
  const running = fakeWaitToolRow({ toolName: "wait_agent", state: "running", timeout: 60_000 });
  const { spec: specRunning } = await loadClient({
    document: running.document,
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    },
    setInterval: () => {
      intervalsStarted += 1;
      return nextIntervalId++;
    },
    clearInterval: () => {
      intervalsCleared += 1;
    },
    requestAnimationFrame: (cb) => {
      const id = nextRaf++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      cancelledRafs.push(id);
      rafQueue.delete(id);
    },
    console: { warn() {} },
  });
  const disposers = [];
  const { ctx } = fakeContext(running.sessions);
  const origEffect = ctx.effect;
  ctx.effect = (run) => {
    const cleanup = origEffect(run);
    disposers.push(cleanup);
    return cleanup;
  };
  specRunning.factory(() => React).apply(ctx);
  assert.equal(intervalsStarted, 1, "setInterval started lazily for active timer");
  assert.equal(intervalsCleared, 0);

  // Mutation outside [data-conversation-session] must short-circuit without scheduling rAF.
  const jobObserver = observers[0];
  const rafsBeforeOutside = nextRaf;
  let outsideQueried = false;
  const outsideNode = {
    nodeType: 1,
    childElementCount: 0,
    hasAttribute: () => false,
    closest: () => null,
    matches: () => false,
    querySelector: () => {
      outsideQueried = true;
      return null;
    },
    getAttribute: () => "wait_agent",
  };
  jobObserver.cb([
    { type: "attributes", target: outsideNode, addedNodes: [], removedNodes: [] },
    { type: "childList", target: outsideNode, addedNodes: [outsideNode], removedNodes: [] },
  ]);
  assert.equal(outsideQueried, false, "outside leaf node skipped querySelector");
  assert.equal(nextRaf, rafsBeforeOutside, "outside mutations did not schedule scan");

  // Transition row to settled inside conversation -> rAF runs scan -> clearInterval called!
  running.tool.setAttribute("data-state", "ok");
  const insideToolTarget = {
    nodeType: 1,
    closest: (sel) => (sel === "[data-conversation-session]" ? {} : null),
    getAttribute: (attr) => (attr === "data-tool" ? "wait_agent" : null),
  };
  jobObserver.cb([
    { type: "attributes", target: insideToolTarget, addedNodes: [], removedNodes: [] },
  ]);
  assert.equal(nextRaf, rafsBeforeOutside + 1);
  for (const [, cb] of Array.from(rafQueue)) cb();
  rafQueue.clear();
  assert.equal(intervalsCleared, 1, "clearInterval called as soon as timers.size returned to 0");

  // Pending rAF is cancelled on dispose.
  jobObserver.cb([
    { type: "attributes", target: insideToolTarget, addedNodes: [], removedNodes: [] },
  ]);
  const pendingId = nextRaf - 1;
  for (const d of disposers) d();
  assert.ok(cancelledRafs.includes(pendingId), "pending job-timer rAF cancelled on dispose");
});
