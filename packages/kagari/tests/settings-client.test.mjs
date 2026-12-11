import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

const CLIENT = new URL("../lib/client.js", import.meta.url);
const MANIFEST = new URL("../package.json", import.meta.url);

function makeReactStubs() {
  const createElement = (type, props, ...children) => {
    const kept = children
      .flat(Infinity)
      .filter((child) => child !== null && child !== undefined && typeof child !== "boolean");
    return { type, props: props ?? {}, children: kept };
  };
  const Fragment = Symbol("Fragment");
  const jsx = (type, props) => {
    const { children, ...rest } = props ?? {};
    const list = children === undefined ? [] : Array.isArray(children) ? children : [children];
    return createElement(type, rest, ...list);
  };
  const React = {
    Fragment,
    createElement,
    useState(initial) {
      return [typeof initial === "function" ? initial() : initial, () => {}];
    },
    useRef(initial) {
      return { current: initial };
    },
    useEffect() {},
  };
  const primitives = {
    Button: function Button(props) {
      return createElement("button", props, props.children);
    },
    Input: function Input(props) {
      return createElement("input", props);
    },
    Switch: function Switch(props) {
      return createElement("switch", props);
    },
    SegmentedControl: function SegmentedControl(props) {
      return createElement(
        "segmented",
        props,
        ...(props.options ?? []).map((opt) =>
          createElement("option", { key: opt.value }, opt.label),
        ),
      );
    },
    Tag: function Tag(props) {
      return createElement("tag", props, props.children);
    },
  };
  const req = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment };
    if (id === "@deepseek-ai/dsh-client-ui-primitives") return primitives;
    throw new Error(`unexpected client require: ${id}`);
  };
  return { React, primitives, req };
}

async function loadClientModule(globals = {}) {
  let registration;
  const window = {
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
  };
  runInNewContext(await readFile(CLIENT, "utf8"), { window, console, ...globals });
  assert.ok(registration, "client bundle registered via __ModuleLoader__");
  const { req, primitives } = makeReactStubs();
  return { exports: registration.factory(req), primitives };
}

function createFakeConfigForm(initial) {
  let snapshot = {
    status: "ready",
    value: {
      spawn: {
        delegation: { waitByDefault: true },
        maxDepth: 3,
        allowNative: true,
        defaultProvider: "deepseek-official",
        defaultModel: "deepseek-chat",
      },
      turnGuard: { enabled: true, verifyEdits: true, graceMs: 10_000 },
      thrashGuard: { escalationRole: "consult", escalationModel: "strong-model" },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
      microCompact: { keepRecentSteps: 6, idleMicroCompactMs: 0 },
    },
    base: {
      spawn: { delegation: { waitByDefault: true }, maxDepth: 3, allowNative: true },
      turnGuard: { enabled: true, verifyEdits: true, graceMs: 10_000 },
      thrashGuard: { escalationRole: "consult" },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
      microCompact: { keepRecentSteps: 6, idleMicroCompactMs: 0 },
    },
    user: {
      spawn: {
        defaultProvider: "deepseek-official",
        defaultModel: "deepseek-chat",
      },
      thrashGuard: {
        escalationModel: "strong-model",
      },
    },
    revision: 7,
    writable: true,
    ...initial,
  };
  const listeners = new Set();
  const mutations = [];
  let nextMutateOutcome = async () => true;

  return {
    mutations,
    setMutateHandler(fn) {
      nextMutateOutcome = fn;
    },
    pushSnapshot(next) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
    form: {
      getSnapshot() {
        return snapshot;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async mutate(ops, expectedRevision) {
        mutations.push({ ops, expectedRevision });
        return await nextMutateOutcome(ops, expectedRevision);
      },
    },
  };
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object") {
    if (typeof node.type === "function") {
      return collectText(node.type({ ...node.props, children: node.children }));
    }
    return [collectText(node.props?.label), ...(node.children ?? []).map(collectText)]
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

test("manifest declares ui-settings, ui-slots injection and peer dependencies", async () => {
  const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings"));
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-slots"));
  assert.equal(
    manifest.peerDependencies["@deepseek-ai/dsh-client-ui-settings"],
    ">=0.3.0-alpha.1 <0.3.1",
  );
  assert.equal(
    manifest.peerDependencies["@deepseek-ai/dsh-client-ui-slots"],
    ">=0.3.0-alpha.1 <0.3.1",
  );
  assert.equal(
    manifest.peerDependencies["@deepseek-ai/dsh-client-ui-primitives"],
    ">=0.3.0-alpha.1 <0.3.1",
  );
  assert.ok(manifest.peerDependencies["@deepseek-ai/schemastery"]);
});

test("KagariSettingsController stages nested ops, unsets blank optional strings, validates numbers and provider/model pair", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().fields.defaultProvider.overridden, true);
  assert.equal(controller.getSnapshot().fields.maxDepth.overridden, false);

  // Stage nested boolean, number, and string edits.
  controller.setBoolean("waitByDefault", false);
  controller.setText("maxDepth", "5");
  controller.setText("defaultReasoningEffort", "high");
  controller.setText("thrashEscalationRole", ""); // empty string intentionally disables escalation
  controller.setText("thrashEscalationModel", "   "); // optional string -> unset
  controller.setText("turnGuardGraceMs", "20000");
  controller.setText("webSearchMaxResults", "15");
  controller.setText("microCompactIdleMs", "60000");

  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.getSnapshot().invalid, false);

  // Clearing only defaultProvider while defaultModel stays set must fail pair validation.
  controller.setText("defaultProvider", "");
  assert.equal(controller.getSnapshot().providerModelError, true);
  assert.equal(controller.getSnapshot().invalid, true);
  assert.equal(await controller.save(), false);
  assert.equal(harness.mutations.length, 0);

  // Clearing defaultModel too makes both unset cleanly.
  controller.setText("defaultModel", "");
  assert.equal(controller.getSnapshot().providerModelError, false);
  assert.equal(controller.getSnapshot().invalid, false);

  // Invalid numeric step/range/integer checks.
  controller.setText("turnGuardGraceMs", "1500");
  assert.equal(controller.getSnapshot().fields.turnGuardGraceMs.error, "invalidStep");
  assert.equal(controller.getSnapshot().invalid, true);
  controller.setText("turnGuardGraceMs", "999000");
  assert.equal(controller.getSnapshot().fields.turnGuardGraceMs.error, "invalidRange");
  controller.setText("turnGuardGraceMs", "abc");
  assert.equal(controller.getSnapshot().fields.turnGuardGraceMs.error, "invalidInteger");
  controller.setText("turnGuardGraceMs", "20000");
  assert.equal(controller.getSnapshot().invalid, false);

  const ok = await controller.save();
  assert.equal(ok, true);
  assert.equal(harness.mutations.length, 1);
  assert.equal(harness.mutations[0].expectedRevision, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.mutations[0].ops)), [
    { op: "set", path: ["spawn", "delegation", "waitByDefault"], value: false },
    { op: "set", path: ["spawn", "maxDepth"], value: 5 },
    { op: "unset", path: ["spawn", "defaultProvider"] },
    { op: "unset", path: ["spawn", "defaultModel"] },
    { op: "set", path: ["spawn", "defaultReasoningEffort"], value: "high" },
    { op: "set", path: ["turnGuard", "graceMs"], value: 20_000 },
    { op: "set", path: ["thrashGuard", "escalationRole"], value: "" },
    { op: "unset", path: ["thrashGuard", "escalationModel"] },
    { op: "set", path: ["webSearch", "maxResults"], value: 15 },
    { op: "set", path: ["microCompact", "idleMicroCompactMs"], value: 60_000 },
  ]);
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().feedback, "saved");

  controller.dispose();
});

test("KagariSettingsController handles per-field reset, discard, revision conflict, and transport error", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  // Resetting a server-overridden pair stages unset ops.
  controller.resetField("defaultProvider");
  controller.resetField("defaultModel");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), [
    { op: "unset", path: ["spawn", "defaultProvider"] },
    { op: "unset", path: ["spawn", "defaultModel"] },
  ]);

  // Discard clears staged changes cleanly.
  controller.discard();
  assert.equal(controller.getSnapshot().dirty, false);
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), []);

  // Write rejection without revision change reports distinct "saveError" (not conflict).
  harness.setMutateHandler(async () => {
    harness.pushSnapshot({ error: "home patch denied" });
    return false;
  });
  controller.setText("maxDepth", "4");
  const rejectedResult = await controller.save();
  assert.equal(rejectedResult, false);
  assert.equal(controller.getSnapshot().feedback, "saveError");
  assert.equal(controller.getSnapshot().feedbackDetail, "home patch denied");
  assert.equal(controller.getSnapshot().dirty, true);

  // Revision conflict (mutate resolves false AND revision advances) reports "conflict".
  harness.setMutateHandler(async () => {
    harness.pushSnapshot({ revision: 8, error: undefined });
    return false;
  });
  const conflictResult = await controller.save();
  assert.equal(conflictResult, false);
  assert.equal(controller.getSnapshot().feedback, "conflict");
  assert.equal(controller.getSnapshot().feedbackDetail, null);
  assert.equal(controller.getSnapshot().dirty, true);

  // Transport failure (mutate rejects) reports failed cleanly.
  harness.setMutateHandler(async () => {
    throw new Error("network down");
  });
  const failedResult = await controller.save();
  assert.equal(failedResult, false);
  assert.equal(controller.getSnapshot().feedback, "failed");
  assert.equal(controller.getSnapshot().saving, false);

  controller.dispose();
});

test("client apply registers settings.section via configForms.whileServed and renders KagariSettingsSection", async () => {
  const { exports } = await loadClientModule();
  const harness = createFakeConfigForm();
  const registeredLocale = [];
  const registeredSlots = [];
  let unserved = 0;

  const ctx = {
    effect(run) {
      const cleanup = run();
      return typeof cleanup === "function" ? cleanup : () => {};
    },
    locale: {
      register(namespace, dictionaries) {
        registeredLocale.push({ namespace, dictionaries });
        return () => {};
      },
      bind(namespace) {
        return (key) => `${namespace}:${key}`;
      },
    },
    sessions: {},
    inject(deps, callback) {
      if (deps.includes("slots") && deps.includes("configForms")) {
        callback({
          ...ctx,
          slots: {
            inject(slotName, register) {
              assert.equal(slotName, "settings.section");
              return register();
            },
            register(options, component) {
              registeredSlots.push({ options, component });
              return () => {
                unserved += 1;
              };
            },
          },
          configForms: {
            get(entryId) {
              assert.ok(entryId === "kagari" || entryId === "dsh-better-ask-user");
              if (entryId === "dsh-better-ask-user") {
                return createFakeConfigForm({
                  status: "ready",
                  value: {
                    questionTimeoutSeconds: 120,
                    timeoutBehavior: "native",
                    goalTimeoutBehavior: "default",
                  },
                  base: {
                    questionTimeoutSeconds: 120,
                    timeoutBehavior: "native",
                    goalTimeoutBehavior: "default",
                  },
                  user: {},
                  revision: 2,
                  writable: true,
                }).form;
              }
              return harness.form;
            },
            whileServed(namespaces, register) {
              assert.deepEqual(Array.from(namespaces), ["kagari"]);
              return register(new Set(["kagari"]));
            },
          },
        });
      }
    },
  };

  exports.apply(ctx);

  assert.ok(
    registeredLocale.some((entry) => entry.namespace === "kagari.settings"),
    "settings locale namespace registered",
  );
  assert.equal(registeredSlots.length, 1);
  const { options, component } = registeredSlots[0];
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "kagari");
  assert.equal(options.order, 25);
  assert.equal(options.locale, "kagari.settings");
  assert.equal(options.label(), "kagari.settings:nav");

  const injected = options.inject();
  const tree = component({
    t: (key) => key,
    useKagariSettings: (selector) => selector(injected.hooks.kagariSettings.getSnapshot()),
    setBoolean: injected.setBoolean,
    setText: injected.setText,
    resetField: injected.resetField,
    setAskTimeoutText: injected.setAskTimeoutText,
    setAskBehavior: injected.setAskBehavior,
    resetAskField: injected.resetAskField,
    save: injected.save,
    discard: injected.discard,
  });
  const text = collectText(tree);
  assert.match(text, /liveNotice/);
  assert.match(text, /groupDelegation/);
  assert.match(text, /groupModelDefaults/);
  assert.match(text, /groupGuards/);
  assert.match(text, /groupWebSearch/);
  assert.match(text, /groupMicroCompact/);
  assert.match(text, /groupAskUser/);
  assert.equal(unserved, 0);
});

test("KagariSettingsController pins baselineRevision on first edit and advances it on conflict retry", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm({ revision: 10 });
  const controller = new KagariSettingsController(harness.form);

  // Stage an edit at revision 10, then simulate an external Host revision bump to 11.
  controller.setText("maxDepth", "5");
  harness.pushSnapshot({ revision: 11 });

  // First save must still fence on the pinned pre-edit revision (10) so conflict is detected.
  harness.setMutateHandler(async (_ops, expectedRevision) => {
    if (expectedRevision !== harness.form.getSnapshot().revision) {
      harness.pushSnapshot({ revision: 12 });
      return false;
    }
    return true;
  });

  assert.equal(await controller.save(), false);
  assert.equal(harness.mutations.length, 1);
  assert.equal(harness.mutations[0].expectedRevision, 10);
  assert.equal(controller.getSnapshot().feedback, "conflict");

  // After conflict reload (revision 12), retrying save uses the refreshed baseline (12) and succeeds.
  assert.equal(await controller.save(), true);
  assert.equal(harness.mutations.length, 2);
  assert.equal(harness.mutations[1].expectedRevision, 12);
  assert.equal(controller.getSnapshot().feedback, "saved");
  assert.equal(controller.getSnapshot().dirty, false);

  // Next fresh edit after successful save pins the latest revision (12).
  harness.pushSnapshot({ revision: 13 });
  controller.setText("maxDepth", "4");
  harness.pushSnapshot({ revision: 14 });
  assert.equal(await controller.save(), false);
  assert.equal(harness.mutations[2].expectedRevision, 13);

  controller.dispose();
});

test("KagariSettingsController clearing inherited non-empty base emits set('') while resetField emits unset", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm({
    value: {
      spawn: {
        delegation: { waitByDefault: true },
        maxDepth: 3,
        allowNative: true,
        defaultProvider: "base-gw",
        defaultModel: "base-model",
      },
      turnGuard: { enabled: true, verifyEdits: true, graceMs: 10_000 },
      thrashGuard: { escalationRole: "consult" },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
      microCompact: { keepRecentSteps: 6, idleMicroCompactMs: 0 },
    },
    base: {
      spawn: {
        delegation: { waitByDefault: true },
        maxDepth: 3,
        allowNative: true,
        defaultProvider: "base-gw",
        defaultModel: "base-model",
      },
      turnGuard: { enabled: true, verifyEdits: true, graceMs: 10_000 },
      thrashGuard: { escalationRole: "consult" },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
      microCompact: { keepRecentSteps: 6, idleMicroCompactMs: 0 },
    },
    user: {},
  });
  const controller = new KagariSettingsController(harness.form);

  // Clearing text inputs when inherited base is non-empty must emit set("") to override base.
  controller.setText("defaultProvider", "");
  controller.setText("defaultModel", "");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.getSnapshot().fields.defaultProvider.overridden, true);
  assert.equal(controller.getSnapshot().fields.defaultModel.overridden, true);
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), [
    { op: "set", path: ["spawn", "defaultProvider"], value: "" },
    { op: "set", path: ["spawn", "defaultModel"], value: "" },
  ]);

  // Simulate user override now stored as ""; resetField() emits unset to restore inherited base.
  harness.pushSnapshot({
    value: {
      ...harness.form.getSnapshot().value,
      spawn: {
        ...harness.form.getSnapshot().value.spawn,
        defaultProvider: "",
        defaultModel: "",
      },
    },
    user: {
      spawn: { defaultProvider: "", defaultModel: "" },
    },
  });
  controller.discard();
  controller.resetField("defaultProvider");
  controller.resetField("defaultModel");
  assert.equal(controller.getSnapshot().fields.defaultProvider.text, "base-gw");
  assert.equal(controller.getSnapshot().fields.defaultModel.text, "base-model");
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), [
    { op: "unset", path: ["spawn", "defaultProvider"] },
    { op: "unset", path: ["spawn", "defaultModel"] },
  ]);

  controller.dispose();
});

test("KagariSettingsController skips non-dirty drafts and avoids bogus overridden badges", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  // Typing "03" when server default is 3 (not overridden) is neither dirty nor overridden.
  controller.setText("maxDepth", "03");
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().fields.maxDepth.dirty, false);
  assert.equal(controller.getSnapshot().fields.maxDepth.overridden, false);
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), []);
  assert.equal(await controller.save(), false);
  assert.equal(harness.mutations.length, 0);

  // Stage a real edit, then receive an external server update matching that exact value.
  controller.setText("maxDepth", "5");
  controller.setBoolean("waitByDefault", false);
  assert.equal(controller.getSnapshot().dirty, true);
  harness.pushSnapshot({
    value: {
      ...harness.form.getSnapshot().value,
      spawn: {
        ...harness.form.getSnapshot().value.spawn,
        maxDepth: 5,
      },
    },
  });
  assert.equal(controller.getSnapshot().fields.maxDepth.dirty, false);
  assert.equal(controller.getSnapshot().fields.maxDepth.overridden, false);
  assert.equal(controller.getSnapshot().fields.waitByDefault.dirty, true);
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), [
    { op: "set", path: ["spawn", "delegation", "waitByDefault"], value: false },
  ]);

  controller.dispose();
});

test("KagariSettingsController guards in-flight save() against discard() on tab unmount", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  let resolveMutate;
  harness.setMutateHandler(
    () =>
      new Promise((resolve) => {
        resolveMutate = resolve;
      }),
  );

  controller.setText("maxDepth", "5");
  const pendingSave = controller.save();
  assert.equal(controller.getSnapshot().saving, true);

  // Simulate SettingsSection unmount calling discard() while mutate() is still in flight.
  controller.discard();
  assert.equal(controller.getSnapshot().saving, false);
  assert.equal(controller.getSnapshot().feedback, null);
  assert.equal(controller.getSnapshot().dirty, false);

  // Late resolution of the superseded save must NOT leave a stale "saved" banner.
  resolveMutate(true);
  await pendingSave;
  assert.equal(controller.getSnapshot().feedback, null);
  assert.equal(controller.getSnapshot().saving, false);

  // Same guarantee when an in-flight save rejects after discard().
  let rejectMutate;
  harness.setMutateHandler(
    () =>
      new Promise((_resolve, reject) => {
        rejectMutate = reject;
      }),
  );
  controller.setText("maxDepth", "4");
  const pendingFail = controller.save();
  controller.discard();
  rejectMutate(new Error("late failure"));
  await pendingFail;
  assert.equal(controller.getSnapshot().feedback, null);

  controller.dispose();
});

test("KagariSettingsController exposes companion dsh-better-ask-user settings directly on its row when served", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const kagariHarness = createFakeConfigForm();
  const askHarness = createFakeConfigForm({
    status: "unavailable",
    value: undefined,
    base: undefined,
    user: undefined,
    revision: undefined,
    writable: false,
  });

  const controller = new KagariSettingsController(kagariHarness.form, askHarness.form);
  assert.equal(controller.getSnapshot().askUser, null, "hidden when companion row is unavailable");

  // Once Host serves `dsh-better-ask-user`, the 3 fields appear and validate properly.
  askHarness.pushSnapshot({
    status: "ready",
    value: {
      questionTimeoutSeconds: 120,
      timeoutBehavior: "native",
      goalTimeoutBehavior: "default",
    },
    base: {
      questionTimeoutSeconds: 120,
      timeoutBehavior: "native",
      goalTimeoutBehavior: "default",
    },
    user: {},
    revision: 3,
    writable: true,
  });
  assert.notEqual(controller.getSnapshot().askUser, null);
  assert.equal(controller.getSnapshot().askUser.questionTimeoutSeconds.text, "120");
  assert.equal(controller.getSnapshot().askUser.timeoutBehavior.value, "native");
  assert.equal(controller.getSnapshot().askUser.goalTimeoutBehavior.value, "default");

  // Validation: reject 0 / negative other than -1 / non-integer; accept -1 and 1..2147483.
  controller.setAskTimeoutText("0");
  assert.equal(
    controller.getSnapshot().askUser.questionTimeoutSeconds.error,
    "invalidQuestionTimeout",
  );
  assert.equal(controller.getSnapshot().invalid, true);
  assert.equal(await controller.save(), false);

  controller.setAskTimeoutText("-1");
  assert.equal(controller.getSnapshot().askUser.questionTimeoutSeconds.error, null);
  controller.setAskBehavior("timeoutBehavior", "default");
  controller.setAskBehavior("goalTimeoutBehavior", "native");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.getSnapshot().invalid, false);

  // Save writes ONLY to the `dsh-better-ask-user` form (zero mutations on `kagari`).
  assert.equal(await controller.save(), true);
  assert.equal(kagariHarness.mutations.length, 0);
  assert.equal(askHarness.mutations.length, 1);
  assert.equal(askHarness.mutations[0].expectedRevision, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(askHarness.mutations[0].ops)), [
    { op: "set", path: ["questionTimeoutSeconds"], value: -1 },
    { op: "set", path: ["timeoutBehavior"], value: "default" },
    { op: "set", path: ["goalTimeoutBehavior"], value: "native" },
  ]);
  assert.equal(controller.getSnapshot().feedback, "saved");

  // Dirty drafts on a read-only row must NOT enable canSave even when the sibling row is writable.
  askHarness.pushSnapshot({ writable: false });
  controller.setAskTimeoutText("300");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.getSnapshot().canSave, false);
  assert.equal(await controller.save(), false);

  // Editing the writable kagari row enables canSave cleanly.
  controller.setText("maxDepth", "5");
  assert.equal(controller.getSnapshot().canSave, true);

  controller.dispose();
});
