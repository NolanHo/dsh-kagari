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

/** Stand-in for the seeded platform primitives the wait row is assembled from. */
function fakePrimitives() {
  const marker = (name) => {
    const component = (props) => ({ type: name, props: props ?? {}, children: [] });
    component.displayName = name;
    return component;
  };
  return {
    DisclosureRow: marker("DisclosureRow"),
    TextShimmer: marker("TextShimmer"),
    IconUsersOutlineRegular: marker("IconUsersOutlineRegular"),
  };
}

/** Module-table require: the platform seed for primitives, the fake React elsewhere. */
function fakeRequire(primitives) {
  return (specifier) => {
    if (specifier === "@deepseek-ai/dsh-client-ui-primitives") {
      if (primitives === undefined) throw new Error("not in the module table");
      return primitives;
    }
    return React;
  };
}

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

/** Open the keyed wait view the plugin registered against the fake slot table. */
async function loadWaitRow(primitives = fakePrimitives()) {
  const { spec } = await loadClient();
  const plugin = spec.factory(fakeRequire(primitives));
  const { ctx, registered, locale } = fakeContext();
  plugin.apply(ctx);
  return { plugin, spec, registered, locale, primitives };
}

/** The disclosure chrome of one rendered wait row. */
function disclosureOf(tree) {
  assert.equal(tree.props.className, "kagari-wait-root");
  return tree.children[0];
}

/** Render one timer element from the row's collapsed content. */
function timerOf(disclosure) {
  const collapsed = disclosure.props.collapsedContent;
  assert.equal(collapsed.type, React.Fragment);
  const sep = collapsed.children[0];
  assert.equal(sep.props.className, "kagari-wait-sep");
  assert.equal(sep.props["data-shimmer-decoration"], "", "the separator follows the shimmer sweep");
  return collapsed.children[1];
}

/** The visually hidden run-state text the row hands to assistive technology. */
function stateTextOf(tree) {
  const state = tree.children[1];
  assert.equal(state.props.className, "kagari-wait-state");
  return state.children[0];
}

/** The registered `wait_agent` component. */
function waitRow(registered) {
  const entry = registered.find((candidate) => candidate.spec.key === "wait_agent");
  assert.ok(entry, "the wait_agent view is registered");
  return entry.component;
}

/** Render one wait row with the props the keyed slot supplies. */
function renderWaitRow(row, block, expanded = false) {
  return row({
    toolName: "wait_agent",
    block,
    // The Host hook hands back `expanded`, not `open`; the stub mirrors it exactly.
    useDisclosure: () => ({ expanded, setExpanded() {}, toggle() {} }),
    t: (key) => key,
  });
}

/** Render a timer element into its span. */
function renderTimer(timer) {
  return timer.type(timer.props);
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
function fakeJobRow({ header = true, wait = true, match, timeout } = {}) {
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
                        ...(wait === undefined ? {} : { wait }),
                        ...(match === undefined ? {} : { match }),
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
  assert.equal(manifest.exports["./client"], "./lib/client.js");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.ok(manifest.files.includes("lib"));
});

test("registers the wait view under the Host's own, shadowing its entry", async () => {
  const { plugin, registered, locale } = await loadWaitRow();

  assert.deepEqual(Array.from(plugin.inject), ["slots", "locale", "sessions"]);
  const toolViews = registered.filter((entry) => entry.spec.name === "tool.call.toolview");
  assert.deepEqual(
    toolViews.map((entry) => entry.spec.key),
    ["wait_agent"],
  );
  assert.ok(toolViews.every((entry) => entry.spec.locale === "kagari.wait"));
  // The Host Tool package registers the same key at the default priority; a
  // lower one shadows it instead of throwing the occupied-cell error.
  assert.deepEqual(
    toolViews.map((entry) => entry.spec.priority),
    [-1],
  );
  assert.ok(
    locale.some(
      (entry) =>
        entry.namespace === "kagari.wait" && entry.dictionaries.zh && entry.dictionaries.en,
    ),
  );
});

test("draws the row on the Host disclosure chrome with an inline clock", async () => {
  const { registered, primitives } = await loadWaitRow();
  const tree = renderWaitRow(waitRow(registered), {
    phase: "start",
    time: Date.now() - 42_000,
    argsRaw: JSON.stringify({ agent: "child-1", timeout_ms: 400_000 }),
  });
  const disclosure = disclosureOf(tree);

  assert.equal(disclosure.type, primitives.DisclosureRow, "the Host primitive owns the chrome");
  assert.equal(disclosure.props.title, "wait 1 subagents");
  assert.equal(disclosure.props.running, true, "a live wait shimmers like any running row");
  assert.equal(disclosure.props.expandOnRowClick, true);
  assert.equal(disclosure.props.keepContentWhenOpen, true, "the clock survives expansion");
  assert.equal(disclosure.props.icon.type, primitives.IconUsersOutlineRegular);
  const rendered = renderTimer(timerOf(disclosure));
  assert.match(rendered.children[0], /^00:42 \/ 06:40$/);
  assert.equal(stateTextOf(tree), "waiting");
});

test("counts the child it is waiting on, from the tool's own parameter name", async () => {
  const { registered } = await loadWaitRow();
  const row = waitRow(registered);
  const title = (args) =>
    disclosureOf(
      renderWaitRow(row, { phase: "start", time: Date.now(), argsRaw: JSON.stringify(args) }),
    ).props.title;

  assert.equal(title({ agent: "child-1" }), "wait 1 subagents");
  assert.equal(title({ agent: ["child-1", "child-2"] }), "wait 2 subagents");
  // A card recorded before the rename still reads correctly.
  assert.equal(title({ agent_id: "child-1" }), "wait 1 subagents");
  // Preparing arguments are not there yet: no fake "0 subagents".
  assert.equal(title({}), "subagentWait");
});

test("shows the deadline the agent-wait plugin actually applies", async () => {
  const { registered } = await loadWaitRow();
  const row = waitRow(registered);
  const clock = (args) => {
    const tree = renderWaitRow(row, {
      phase: "start",
      time: Date.now() - 42_000,
      argsRaw: JSON.stringify(args),
    });
    return renderTimer(timerOf(disclosureOf(tree))).children[0];
  };

  // Omitted, below-floor, short in-range, mid-range, and over-long windows,
  // matching presets/kagari/plugins/agent-wait/index.js (10s..10m, default 5m).
  assert.equal(clock({ agent: "child-1" }), "00:42 / 05:00");
  assert.equal(clock({ agent: "child-1", timeout_ms: 1_000 }), "00:42 / 00:10");
  assert.equal(clock({ agent: "child-1", timeout_ms: 120_000 }), "00:42 / 02:00");
  assert.equal(clock({ agent: "child-1", timeout_ms: 400_000 }), "00:42 / 06:40");
  assert.equal(clock({ agent: "child-1", timeout_ms: 3_600_000 }), "00:42 / 10:00");
});

test("shows a settled wait's total duration and its recorded output", async () => {
  const { registered } = await loadWaitRow();
  const row = waitRow(registered);
  const callTime = Date.now() - 72_000;
  const block = {
    kind: "tool-result",
    time: callTime + 72_000,
    callTime,
    call: { argsRaw: JSON.stringify({ agent: ["child-1"] }) },
    content: [{ type: "text", text: '{"timedOut":false}' }],
    isError: false,
  };
  const collapsedTree = renderWaitRow(row, block);
  const collapsed = disclosureOf(collapsedTree);
  const timer = renderTimer(timerOf(collapsed));

  assert.equal(timer.children[0], "01:12");
  assert.equal(timer.props["data-settled"], "");
  assert.equal(stateTextOf(collapsedTree), "waited", "the run state reaches assistive technology");
  assert.equal(collapsed.props.running, false, "a settled row stops shimmering");
  assert.equal(collapsed.props.open, false, "a collapsed row renders no body");
  assert.equal(collapsed.children.length, 0);

  const disclosure = disclosureOf(renderWaitRow(row, block, true));
  assert.equal(disclosure.props.open, true, "expanded state reaches the Host chrome");
  const card = disclosure.children[0];
  assert.equal(card.props.className, "kagari-wait-card");
  const [request, divider, output] = card.children;
  assert.equal(request.children[0].children[0], "input");
  assert.match(request.children[1].children[0], /"agent"/);
  assert.equal(divider.props.className, "kagari-wait-divider", "IN and OUT keep the Host hairline");
  assert.equal(output.children[0].children[0], "output");
  assert.equal(output.children[1].children[0], '{"timedOut":false}');
});

test("marks a failed wait on the row and on its output", async () => {
  const { registered } = await loadWaitRow();
  const tree = renderWaitRow(
    waitRow(registered),
    {
      kind: "tool-result",
      time: Date.now(),
      callTime: Date.now() - 1_000,
      call: { argsRaw: JSON.stringify({ agent: "child-1" }) },
      content: [{ type: "text", text: "wait_agent ended because its plugin was unloaded" }],
      isError: true,
    },
    true,
  );
  const disclosure = disclosureOf(tree);

  assert.equal(tree.props["data-state"], "error");
  assert.equal(disclosure.props.running, false);
  const failed = disclosure.props.collapsedContent.children[2];
  assert.equal(failed.props.className, "kagari-wait-failed");
  assert.equal(failed.children[0], "failed");
  assert.equal(disclosure.children[0].children[2].children[1].props["data-error"], "");
  assert.equal(stateTextOf(tree), "failed");
});

test("keeps the structured error identity when a failed result has no content", async () => {
  const { registered } = await loadWaitRow();
  const tree = renderWaitRow(
    waitRow(registered),
    {
      kind: "tool-result",
      time: Date.now(),
      callTime: Date.now() - 1_000,
      call: { argsRaw: JSON.stringify({ agent: "child-1" }) },
      content: [],
      isError: true,
      error: { name: "AgentWaitError", code: "WAIT_UNAVAILABLE" },
    },
    true,
  );
  const output = disclosureOf(tree).children[0].children[2];

  // The Host's own resultText falls back to `name: code`; a shadowing row must too.
  assert.equal(output.children[1].children[0], "AgentWaitError: WAIT_UNAVAILABLE");
});

test("leaves wait_agent to the Host when the seeded primitives are missing", async () => {
  const warnings = [];
  const { spec } = await loadClient({
    console: { warn: (...args) => warnings.push(args.join(" ")) },
  });
  const plugin = spec.factory(fakeRequire(undefined));
  const { ctx, registered } = fakeContext();
  plugin.apply(ctx);

  assert.deepEqual(registered, [], "no keyed view competes with the Host row");
  assert.ok(warnings.some((message) => message.includes("leaving wait_agent to the Host")));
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
    createElement: () => ({ textContent: "", style: {}, setAttribute() {}, append() {} }),
    head: { append() {} },
    documentElement: { setAttribute() {} },
  };
}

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
