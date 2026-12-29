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
      exitGuard: { enabled: true, guardJobs: false, maxWaitMs: 1_800_000 },
      dirtyEditGuard: { enabled: true, maxNudges: 2 },
      blindVerifier: {
        enabled: true,
        triggerMode: "goal-exit-or-code-changes",
        auditGoalPause: false,
        auditTextOnlyTurns: false,
        maxSteps: 10,
        maxReviews: 2,
        provider: "deepseek-official",
        model: "deepseek-reasoner",
      },
      handoff: {
        targetCeilingTokens: 600_000,
        retainRecentTokens: 160_000,
        cachePriority: true,
        unboundedOutput: true,
      },
      observationPack: { enabled: true, thresholdBytes: 24_576, fullSends: 6 },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
    },
    base: {
      exitGuard: { enabled: true, guardJobs: false, maxWaitMs: 1_800_000 },
      dirtyEditGuard: { enabled: true, maxNudges: 2 },
      blindVerifier: {
        enabled: true,
        triggerMode: "goal-exit-or-code-changes",
        auditGoalPause: false,
        auditTextOnlyTurns: false,
        maxSteps: 10,
        maxReviews: 2,
        provider: "",
        model: "deepseek-flash",
      },
      handoff: {
        targetCeilingTokens: 600_000,
        retainRecentTokens: 160_000,
        cachePriority: true,
        unboundedOutput: true,
      },
      observationPack: { enabled: true, thresholdBytes: 24_576, fullSends: 6 },
      webSearch: { maxResults: 10, timeoutMs: 60_000 },
    },
    user: {
      blindVerifier: {
        provider: "deepseek-official",
        model: "deepseek-reasoner",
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
    ">=0.4.0-alpha.1 <0.4.1",
  );
  assert.equal(
    manifest.peerDependencies["@deepseek-ai/dsh-client-ui-slots"],
    ">=0.4.0-alpha.1 <0.4.1",
  );
  assert.ok(manifest.peerDependencies["@deepseek-ai/schemastery"]);
});

test("KagariSettingsController stages nested ops, unsets blank optional strings, validates numbers and blind verifier provider/model pair", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().canSave, false);

  // Specifying provider without model fails validation, while model without provider is allowed.
  controller.setText("blindVerifierModel", "");
  assert.equal(controller.getSnapshot().providerModelError, true);
  assert.equal(controller.getSnapshot().canSave, false);

  // Clearing provider as well allows saving (empty model = inherit session model).
  controller.setText("blindVerifierProvider", "");
  assert.equal(controller.getSnapshot().providerModelError, false);
  assert.equal(controller.getSnapshot().canSave, true);

  // Invalid numeric step/range blocks save.
  controller.setText("blindVerifierMaxSteps", "99");
  assert.equal(controller.getSnapshot().fields.blindVerifierMaxSteps.error, "invalidRange");
  assert.equal(controller.getSnapshot().canSave, false);

  controller.setText("blindVerifierMaxSteps", "12");
  controller.setBoolean("exitGuardGuardJobs", true);
  controller.setText("observationPackThresholdBytes", "32768");
  assert.equal(controller.getSnapshot().canSave, true);

  const ok = await controller.save();
  assert.equal(ok, true);
  assert.equal(harness.mutations.length, 1);
  assert.equal(harness.mutations[0].expectedRevision, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.mutations[0].ops)), [
    { op: "set", path: ["exitGuard", "guardJobs"], value: true },
    { op: "set", path: ["blindVerifier", "maxSteps"], value: 12 },
    { op: "unset", path: ["blindVerifier", "provider"] },
    { op: "set", path: ["blindVerifier", "model"], value: "" },
    { op: "set", path: ["observationPack", "thresholdBytes"], value: 32768 },
  ]);
  assert.equal(controller.getSnapshot().feedback, "saved");
});

test("KagariSettingsController handles per-field reset, discard, revision conflict, and transport error", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController } = exports;
  const harness = createFakeConfigForm();
  const controller = new KagariSettingsController(harness.form);

  // Per-field reset of user override emits unset.
  controller.resetField("blindVerifierProvider");
  controller.resetField("blindVerifierModel");
  assert.deepEqual(JSON.parse(JSON.stringify(controller.buildPendingOps())), [
    { op: "unset", path: ["blindVerifier", "provider"] },
    { op: "unset", path: ["blindVerifier", "model"] },
  ]);

  // Discard clears drafts.
  controller.discard();
  assert.equal(controller.getSnapshot().dirty, false);

  // Revision conflict updates baselineRevision and sets conflict feedback.
  controller.setText("webSearchMaxResults", "15");
  harness.setMutateHandler(async () => {
    harness.pushSnapshot({ revision: 9 });
    return false;
  });
  assert.equal(await controller.save(), false);
  assert.equal(controller.getSnapshot().feedback, "conflict");

  // Retry succeeds with refreshed revision 9.
  harness.setMutateHandler(async () => true);
  assert.equal(await controller.save(), true);
  assert.equal(harness.mutations[1].expectedRevision, 9);

  // Transport exception sets failed feedback.
  controller.setText("webSearchMaxResults", "18");
  harness.setMutateHandler(async () => {
    throw new Error("network down");
  });
  assert.equal(await controller.save(), false);
  assert.equal(controller.getSnapshot().feedback, "failed");
});

test("KagariSettingsSection renders new ablation-backed groups and companion ask-user controls", async () => {
  const { exports } = await loadClientModule();
  const { KagariSettingsController, KagariSettingsSection } = exports;
  const harness = createFakeConfigForm();
  const askHarness = createFakeConfigForm({
    value: {
      questionTimeoutSeconds: 120,
      timeoutBehavior: "native",
      goalTimeoutBehavior: "default",
    },
    base: { questionTimeoutSeconds: 120, timeoutBehavior: "native", goalTimeoutBehavior: "native" },
    user: { goalTimeoutBehavior: "default" },
    revision: 3,
  });
  const controller = new KagariSettingsController(harness.form, askHarness.form);
  const injected = controller.inject();
  const tree = KagariSettingsSection({
    t: (k) => k,
    useKagariSettings: (sel) => sel(controller.getSnapshot()),
    ...injected,
  });
  const rendered = collectText(tree);
  assert.match(rendered, /groupGuards/);
  assert.match(rendered, /groupBlindVerifier/);
  assert.match(rendered, /groupHandoff/);
  assert.match(rendered, /groupWebSearch/);
  assert.match(rendered, /groupAskUser/);
  assert.match(rendered, /blindVerifierTriggerModeLabel/);
  assert.match(rendered, /handoffTargetCeilingTokensLabel/);
  assert.match(rendered, /observationPackThresholdBytesLabel/);
  controller.dispose();
});
