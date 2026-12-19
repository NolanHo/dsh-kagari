import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

const CLIENT = new URL("../lib/client.js", import.meta.url);
const MANIFEST = new URL("../package.json", import.meta.url);

/** Minimal React surface needed for the client module factory. */
const React = {
  Fragment: Symbol("Fragment"),
  createElement(type, props, ...children) {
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

test("attaches zero MutationObservers and leaves native Host rendering untouched", async () => {
  let observerCount = 0;
  const fixture = fakeComposerDocument();
  const { spec } = await loadClient({
    document: fixture.document,
    MutationObserver: class {
      constructor() {
        observerCount += 1;
      }
      observe() {}
      disconnect() {}
    },
    console: { warn() {} },
  });
  const plugin = spec.factory(() => React);
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);

  assert.deepEqual(Array.from(plugin.inject), [
    "locale",
    "sessions",
    "uiWorkspace",
    "uiSession",
    "uiSession.sessionStatus",
  ]);
  assert.deepEqual(registered, [], "no keyed tool view shadows the Host's structured DetailsRow");
  assert.equal(observerCount, 0, "kagari client must not attach any global MutationObserver");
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

test("an external child row opens that child's Session", async () => {
  const handlers = new Map();
  const document = {
    addEventListener(type, handler) {
      handlers.set(type, handler);
    },
    removeEventListener(type) {
      handlers.delete(type);
    },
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

  click({
    target: { closest: () => ({ getAttribute: () => "some other row" }) },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(opened, ["child-ext"]);
});
