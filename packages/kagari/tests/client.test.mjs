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

test("registers the standard wait-tool view", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered, locale } = fakeContext();
  plugin.apply(ctx);

  assert.deepEqual(Array.from(plugin.inject), ["slots", "locale", "sessions"]);
  const toolViews = registered.filter((entry) => entry.spec.name === "tool.call.toolview");
  assert.deepEqual(
    toolViews.map((entry) => entry.spec.key),
    ["wait_agent"],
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
  const row = registered.find((entry) => entry.spec.key === "wait_agent").component;
  const startedAt = Date.now() - 42_000;
  const tree = row({
    toolName: "wait_agent",
    block: {
      phase: "start",
      time: startedAt,
      argsRaw: JSON.stringify({ agent: "child-1", timeout_ms: 400_000 }),
    },
    t: (key) => key,
  });
  const timer = tree.children[0].children[2];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.match(rendered.children[0], /^00:42 \/ 06:40$/);
});

test("counts the child it is waiting on, from the tool's own parameter name", async () => {
  const { spec } = await loadClient();
  const plugin = spec.factory(() => React);
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);
  const row = registered.find((entry) => entry.spec.key === "wait_agent").component;
  const render = (args) =>
    JSON.stringify(
      row({
        toolName: "wait_agent",
        block: { phase: "start", time: Date.now(), argsRaw: JSON.stringify(args) },
        t: (key) => key,
      }),
    );
  assert.match(render({ agent: "child-1" }), /wait 1 subagents/);
  assert.match(render({ agent: ["child-1", "child-2"] }), /wait 2 subagents/);
  // A card recorded before the rename still reads correctly.
  assert.match(render({ agent_id: "child-1" }), /wait 1 subagents/);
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
      call: { argsRaw: JSON.stringify({ agent: ["child-1"] }) },
      content: [{ type: "text", text: "satisfied" }],
    },
    t: (key) => key,
  });
  const timer = tree.children[0].children[2];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.equal(rendered.children[0], "01:12");
  assert.equal(rendered.props["aria-label"], "waited");
  assert.equal(rendered.props["data-settled"], "");
  assert.equal(tree.type, "details");
  assert.equal(tree.children[1].type, "pre");
  assert.equal(tree.children[1].children[0], "satisfied");
});

test("a wait_agent call counts a single id and shows the ten-minute ceiling", async () => {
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
      argsRaw: JSON.stringify({ agent: "child-1" }),
    },
    t: (key) => key,
  });
  // The head is [icon, title, timer] in the standard tool-row layout.
  const timer = tree.children[0].children[2];
  const rendered = timer.type({ ...timer.props, t: (key) => key });
  assert.match(rendered.children[0], /\/ 10:00$/);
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
