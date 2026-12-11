import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../lib/plugins/spawn/index.js";
import { describeRoles, loadRoles } from "../lib/plugins/spawn/roles.js";
import { loadPreset } from "../lib/preset.js";
import { resetWaitByDefault } from "../lib/plugins/lib/delegation.js";
import { appendChildName } from "../lib/plugins/lib/name.js";
import {
  clearAgentTier,
  getMarkedAgentTier,
  markAgentTier,
  resolvePromptTier,
} from "../lib/plugins/lib/tier.js";
import { clearReviewChild, markReviewChild } from "../lib/plugins/lib/review-children.js";
import { apply as applyToolGate } from "../lib/plugins/tool-gate/index.js";

/**
 * Assert a tool result survives a strict JSON round trip with no holes.
 *
 * The host rejects a tool value that is not lossless JSON — an explicit
 * `undefined`, a function, a Map, or a class instance — so a caller sees a tool
 * error even though the work already started.
 */
function assertLosslessJson(value, path = "$") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${path} must be a finite number`);
    return;
  }
  assert.notEqual(value, undefined, `${path} must not be undefined`);
  assert.equal(typeof value, "object", `${path} must be JSON data, not ${typeof value}`);
  assert.equal(
    Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype,
    true,
    `${path} must be a plain object or array`,
  );
  for (const [key, entry] of Object.entries(value)) assertLosslessJson(entry, `${path}.${key}`);
}

const parent = { id: "parent-1" };
const exec = () => ({ agent: parent, signal: new AbortController().signal });

function harness(options = {}) {
  resetWaitByDefault();
  const tools = new Map();
  const appends = [];
  const renames = [];
  const teamUpdates = [];
  const teamTask =
    options.teamTask === undefined
      ? undefined
      : {
          id: "task-1",
          revision: 1,
          status: "pending",
          ownerId: undefined,
          blockedBy: [],
          writeScopes: [],
          ready: true,
          ...options.teamTask,
        };
  let activation;
  let cancelled;
  const interrupted = [];
  let childStatus = options.childStatus ?? "running";
  const childId = options.childId ?? "child-1";
  // The native host advertises the depth gate; a test may narrow it explicitly.
  const capabilities = { depthLimit: true, ...options.capabilities };
  const forkCapabilities = { depthLimit: true, ...options.forkCapabilities };
  const registered = options.registeredProviders ?? [
    "spawn",
    "fork",
    "agentport:codex",
    "agentport:codex:reviewer",
  ];
  const savedImages = [];
  const attachments =
    options.attachments === false
      ? undefined
      : {
          async saveImage({ data, mediaType, name }) {
            savedImages.push({ data, mediaType, name });
            return { type: "image", mediaType, name, bytes: data.length };
          },
          ...(options.attachmentsBatch === false
            ? {}
            : {
                async saveImages(inputs) {
                  return inputs.map(({ data, mediaType, name }) => {
                    savedImages.push({ data, mediaType, name });
                    return { type: "image", mediaType, name, bytes: data.length };
                  });
                },
              }),
        };
  const sessionTitle =
    options.sessionTitle === true
      ? {
          rename(session, title) {
            renames.push({ session, title });
            return { title: title.trim() };
          },
        }
      : undefined;
  const ctx = {
    ...(attachments === undefined ? {} : { attachments }),
    get(name) {
      if (name === "sessionTitle") return sessionTitle;
      if (name === "attachments") return attachments;
      if (name === "agentTeams" && teamTask !== undefined) {
        return {
          isEnabled() {
            return options.teamEnabled !== false;
          },
          getTask() {
            return teamTask;
          },
          async createTask(caller, request) {
            const created = {
              id: "task-new",
              revision: 1,
              status: "pending",
              subject: request.subject,
              description: request.description,
              blockedBy: request.blockedBy ?? [],
              writeScopes: request.writeScopes ?? [],
              ready: true,
              ownerId: undefined,
            };
            teamUpdates.push({ caller, request: { action: "create", ...request } });
            return created;
          },
          async updateTask(caller, request) {
            teamUpdates.push({ caller, request });
            if (options.teamUpdateFails === true) {
              throw new Error("team task revision moved; read it again");
            }
            return {
              ...teamTask,
              revision: teamTask.revision + 1,
              status: "in_progress",
              ownerId: request.owner,
            };
          },
        };
      }
      return undefined;
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
      },
    },
    subagents: {
      list() {
        return [...registered];
      },
      getProvider(name) {
        if (!registered.includes(name)) return undefined;
        if (name === "spawn") return { capabilities };
        if (name === "fork") return { capabilities: forkCapabilities };
        if (name.startsWith("agentport:")) {
          return {
            capabilities: {
              agentOptions: true,
              agentPreset: false,
              outputSchema: false,
              depthLimit: false,
            },
          };
        }
        return undefined;
      },
      rootOf(agent) {
        return options.callerIsRoot === false ? { id: "root-1" } : agent;
      },
      async startActivation(spec) {
        if (options.startFails === true) throw new Error("provider refused");
        // The current host takes a flat activation spec; keep `request` as an
        // assertion alias so the tests name the request fields once.
        activation = { ...spec, request: spec };
        return {
          childId,
          messageId: "message-1",
          result: Promise.resolve({ stopReason: "completed", output: [] }),
          dispose: async () => {},
        };
      },
      async listChildren() {
        if (options.children !== undefined) return options.children;
        return [
          {
            id: childId,
            mode: options.childMode ?? "continuable",
            activity: options.childActivity,
          },
        ];
      },
      ...(options.noManagerInterrupt === true
        ? {}
        : {
            interrupt(targetId, authority) {
              if (options.interruptThrows === true) throw new Error("UNAUTHORIZED");
              interrupted.push({ targetId, authority });
            },
          }),
    },
    agents: {
      get(id) {
        if (options.noLiveAgent === true) return undefined;
        if (id !== childId) return undefined;
        return {
          get status() {
            return childStatus;
          },
          cancel(cause, cancelOptions) {
            if (options.cancelThrows === true) throw new Error("child is not running");
            if (options.cancelSetsStatus !== undefined) childStatus = options.cancelSetsStatus;
            cancelled = { cause, options: cancelOptions };
          },
          session: {
            append(type, data) {
              appends.push({ type, data });
            },
          },
        };
      },
    },
  };
  apply(ctx, {
    maxDepth: 3,
    ...(options.defaultRoute === false
      ? {}
      : typeof options.defaultRoute === "object"
        ? options.defaultRoute
        : {
            defaultProvider: "provider-a",
            defaultModel: "model-a",
            defaultReasoningEffort: "high",
          }),
    // The work-order gate has its own tests; the rest of this suite exercises
    // dispatch mechanics, so it opts out of the requirement.
    ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    // A fixture that omits the route gets the internal default; an explicit
    // provider (including an AgentPort one) always wins.
    ...(options.roles === undefined
      ? {}
      : {
          roles: Object.fromEntries(
            Object.entries(options.roles).map(([id, spec]) => [
              id,
              { provider: "provider-a", model: "model-a", ...spec },
            ]),
          ),
        }),
    ...(options.providerPreference === undefined
      ? {}
      : { providerPreference: options.providerPreference }),
    ...(options.allowNative === undefined ? {} : { allowNative: options.allowNative }),
    ...(options.delegation === undefined ? {} : { delegation: options.delegation }),
    ...(options.externalAppendSystemPrompt === undefined
      ? {}
      : { externalAppendSystemPrompt: options.externalAppendSystemPrompt }),
  });
  return {
    tools,
    getActivation: () => activation,
    getTeamUpdates: () => teamUpdates,
    getCancelled: () => cancelled,
    getInterrupted: () => interrupted,
    getAppends: () => appends,
    getRenames: () => renames,
    getSavedImages: () => savedImages,
  };
}

test("spawns a parent-delivered native activation", async () => {
  const h = harness();
  const out = await h.tools
    .get("subagent")
    .execute({ prompt: "do work", description: "worker" }, exec());
  assert.deepEqual(out, {
    childId: "child-1",
    external: false,
    tier: "worker",
    backend: "internal",
    provider: "provider-a",
    model: "model-a",
    reasoningEffort: "high",
    messageId: "message-1",
    briefComplete: {
      goal: false,
      acceptance: false,
      constraints: false,
      scope: false,
      interaction: false,
    },
  });
  const activation = h.getActivation();
  assert.equal(activation.provider, "spawn");
  assert.equal(activation.delivery, "parent");
  assert.equal(activation.label, "worker");
  assert.equal(activation.request.parent, parent);
  assert.equal(activation.request.maxDepth, 3);
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "do work" }]);
});

test("delegation.waitByDefault changes no tool schema", () => {
  resetWaitByDefault();
  const waiting = harness({ delegation: { waitByDefault: true } });
  resetWaitByDefault();
  const async = harness({ delegation: { waitByDefault: false } });
  const face = (h) =>
    JSON.stringify({
      parameters: h.tools.get("subagent").parameters,
      output: h.tools.get("subagent").output.schema,
      description: h.tools.get("subagent").description,
    });
  assert.equal(face(waiting), face(async));
  assert.throws(
    () => harness({ delegation: { waitByDefault: "yes" } }),
    /"delegation.waitByDefault" must be a boolean/,
  );
  assert.throws(() => harness({ delegation: [] }), /"delegation" must be an object/);
});

test("resolves a role into a user prompt and spawn defaults", async () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: "You are the reviewer.",
        channel: "user",
        cwd: "/review",
        preset: "review",
        description: "Reviewer",
      },
    },
  });
  assert.match(h.tools.get("subagent").description, /reviewer/);
  await h.tools.get("subagent").execute({ role: "reviewer", prompt: "review X" }, exec());
  const activation = h.getActivation();
  assert.equal(activation.label, "Reviewer");
  assert.equal(activation.request.agentPreset, "review");
  assert.equal(activation.request.cwd, "/review");
  assert.equal(activation.request.maxDepth, 3);
  assert.deepEqual(activation.request.agentOptions, {
    provider: "provider-a",
    model: "model-a",
    reasoningEffort: "high",
  });
  assert.deepEqual(activation.request.prompt, [
    { type: "text", text: "You are the reviewer.\n\nreview X" },
  ]);
});

test("explicit spawn arguments override role defaults", async () => {
  const h = harness({
    roles: {
      worker: {
        prompt: "role",
        channel: "user",
        cwd: "/role",
        preset: "role-preset",
        description: "Role label",
        maxDepth: 1,
      },
    },
  });
  await h.tools.get("subagent").execute(
    {
      role: "worker",
      prompt: "task",
      model: "model-b",
      cwd: "/explicit",
      preset: "explicit",
      description: "Explicit",
    },
    exec(),
  );
  const activation = h.getActivation();
  assert.equal(activation.label, "Explicit");
  assert.equal(activation.request.agentPreset, "explicit");
  assert.equal(activation.request.cwd, "/explicit");
  assert.equal(activation.request.maxDepth, 1);
  assert.deepEqual(activation.request.agentOptions, {
    provider: "provider-a",
    model: "model-b",
    reasoningEffort: "high",
  });
});

test("system channels require provider capability and fall back to the user message", async () => {
  const appendRole = {
    prompt: "Role rules",
    channel: "appendSystem",
    provider: "provider-a",
    model: "model-a",
  };
  const without = harness({ roles: { reviewer: appendRole } });
  await without.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const fallback = without.getActivation();
  assert.equal("appendSystemPrompt" in fallback.request, false);
  assert.deepEqual(fallback.request.prompt, [{ type: "text", text: "Role rules\n\ntask" }]);

  const append = harness({
    capabilities: { appendSystemPrompt: true },
    roles: { reviewer: appendRole },
  });
  await append.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const appendActivation = append.getActivation();
  assert.equal(appendActivation.request.appendSystemPrompt, "Role rules");
  assert.deepEqual(appendActivation.request.prompt, [{ type: "text", text: "task" }]);

  const system = harness({
    capabilities: { systemPrompt: true },
    roles: { reviewer: { prompt: "Role rules", channel: "system" } },
  });
  await system.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const systemActivation = system.getActivation();
  assert.equal(systemActivation.request.systemPrompt, "Role rules");
  assert.deepEqual(systemActivation.request.prompt, [{ type: "text", text: "task" }]);
});

test("rejects unknown roles and unregistered external backends", async () => {
  const h = harness({ roles: { local: { prompt: "role", channel: "user" } } });
  await assert.rejects(
    h.tools.get("subagent").execute({ role: "missing", prompt: "task" }, exec()),
    /unknown role "missing"/,
  );

  // A syntactically valid external role loads; the provider check stays at execute.
  const external = harness({
    roles: {
      remote: {
        prompt: "role",
        channel: "user",
        provider: "agentport:missing",
        model: "missing-product",
      },
    },
  });
  await assert.rejects(
    external.tools
      .get("subagent")
      .execute(
        { role: "remote", prompt: "task", provider: "agentport:missing", model: "x" },
        exec(),
      ),
    /is not registered/,
  );
});

test("spawns an external role through AgentPort prompt channels", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "Role rules",
        channel: "appendSystem",
      },
    },
  });
  const out = await h.tools
    .get("subagent")
    .execute(
      { role: "remote", prompt: "task", provider: "agentport:codex", model: "codex-product" },
      exec(),
    );
  const activation = h.getActivation();
  assert.equal(out.external, true);
  assert.equal(out.backend, "agentport:codex");
  assert.equal(out.model, "codex-product");
  // An external child has no host provider name; the route lives in `backend`.
  // An explicit `provider: undefined` here made the whole tool result fail the
  // lossless-JSON guard, so the caller saw an error while the child still ran.
  assert.equal("provider" in out, false, "an absent field must be omitted, not undefined");
  assertLosslessJson(out);
  assert.equal(out.reasoningEffort, "high");
  assert.equal(activation.provider, "agentport:codex");
  assert.equal(
    activation.delivery,
    "parent",
    "external activations receive the same manager-level policy",
  );
  assert.equal(activation.label, "remote");
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "task" }]);
  assert.deepEqual(activation.request.agentOptions, {
    agentport: {
      appendSystemPrompt: "Role rules",
      model: "codex-product",
      reasoningEffort: "high",
    },
  });
  assert.equal("maxDepth" in activation.request, false);
  assert.equal("agentPreset" in activation.request, false);
  assert.equal("systemPrompt" in activation.request, false);
  assert.equal("appendSystemPrompt" in activation.request, false);
});

test("external roles inject system, appendSystem, and user channels cleanly without silent drops", async () => {
  const system = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "Role rules",
        channel: "system",
        reasoningEffort: "low",
      },
    },
  });
  const sysOut = await system.tools
    .get("subagent")
    .execute(
      { role: "remote", prompt: "task", provider: "agentport:codex", model: "codex-product" },
      exec(),
    );
  assert.equal(sysOut.promptInjection, "appendSystem");
  assert.equal(
    system.getActivation().request.agentOptions.agentport.appendSystemPrompt,
    "Role rules",
  );
  assert.equal(system.getActivation().request.prompt[0].text, "task");

  const user = harness({
    childId: "ext-child",
    defaultModel: "slow",
    roles: {
      remote: {
        prompt: "Role rules",
        channel: "user",
      },
    },
  });
  await user.tools
    .get("subagent")
    .execute(
      { role: "remote", prompt: "task", provider: "agentport:codex", model: "codex-product" },
      exec(),
    );
  const activation = user.getActivation();
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "Role rules\n\ntask" }]);
  assert.deepEqual(activation.request.agentOptions, {
    agentport: { model: "codex-product", reasoningEffort: "high" },
  });
});

test("loads role prompts from file and directory sources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-role-"));
  try {
    const file = join(dir, "role.md");
    writeFileSync(file, "---\nname: smoke\ndescription: Smoke role\n---\nFrom file\n");
    const fileHarness = harness({ roles: { fileRole: { source: file, channel: "user" } } });
    await fileHarness.tools.get("subagent").execute({ role: "fileRole", prompt: "task" }, exec());
    assert.deepEqual(fileHarness.getActivation().request.prompt, [
      { type: "text", text: "From file\n\ntask" },
    ]);

    const roleDir = join(dir, "reviewer");
    mkdirSync(roleDir);
    writeFileSync(join(roleDir, "PERSONA.md"), "From persona");
    const dirHarness = harness({ roles: { reviewer: { source: roleDir, channel: "user" } } });
    await dirHarness.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
    assert.deepEqual(dirHarness.getActivation().request.prompt, [
      { type: "text", text: "From persona\n\ntask" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid role definitions at load", () => {
  const load = (roles) => loadRoles(roles);
  assert.throws(() => load({ bad: { prompt: "x", channel: "nope" } }), /"channel" must be one of/);
  assert.throws(() => load({ bad: { source: "x", prompt: "y" } }), /define exactly one of/);
});
test("stores an independent durable child name and reports it in cards", async () => {
  const h = harness();
  const out = await h.tools.get("subagent").execute({ prompt: "task", name: "worker-a" }, exec());
  assert.equal(out.name, "worker-a");
  assert.deepEqual(h.getAppends(), [
    {
      type: "session/title",
      data: { title: "worker-a", messageSeqs: [], source: { kind: "user" } },
    },
  ]);

  const call = h.tools.get("subagent").presentCall({ name: "worker-a", prompt: "task" });
  assert.equal(call.card, "generic");
  assert.equal(call.title, "Spawn worker-a");

  const meta = h.tools.get("subagent").output.presentationMeta(
    {
      name: "worker-a",
      prompt: "task",
      role: "reviewer",
      provider: "provider-a",
      model: "model-a",
    },
    out,
  );
  assert.deepEqual(meta, {
    childId: "child-1",
    name: "worker-a",
    backend: "internal",
    provider: "provider-a",
    model: "model-a",
    reasoningEffort: "high",
    role: "reviewer",
  });
  const result = h.tools.get("subagent").presentResult({}, { content: [], isError: false, meta });
  assert.equal(result.card, "generic");
  assert.equal(result.title, "Spawned worker-a");
  assert.match(result.content[0].text, /child: child-1/);
  assert.match(result.content[0].text, /backend: internal/);
});

test("persists the child name through the title service when available", async () => {
  const h = harness({ sessionTitle: true });
  const out = await h.tools.get("subagent").execute({ prompt: "task", name: "worker-b" }, exec());
  assert.equal(out.name, "worker-b");
  assert.deepEqual(
    h.getRenames().map((r) => r.title),
    ["worker-b"],
  );
  assert.deepEqual(h.getAppends(), []);
});

test("passes an AgentPort harness suffix and rejects internal-only options", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "Role rules",
        channel: "appendSystem",
      },
    },
  });
  await h.tools.get("subagent").execute(
    {
      role: "remote",
      prompt: "task",
      provider: "agentport:codex:reviewer",
      model: "codex-product",
    },
    exec(),
  );
  const activation = h.getActivation();
  assert.equal(activation.provider, "agentport:codex:reviewer");
  assert.deepEqual(activation.request.agentOptions, {
    agentport: {
      appendSystemPrompt: "Role rules",
      harness: "reviewer",
      model: "codex-product",
      reasoningEffort: "high",
    },
  });

  await assert.rejects(
    h.tools.get("subagent").execute(
      {
        role: "remote",
        prompt: "x",
        mode: "fork",
        provider: "agentport:codex:reviewer",
        model: "codex-product",
      },
      exec(),
    ),
    /"mode" is native-only/,
  );
  assert.throws(
    () =>
      harness({
        roles: {
          remote: {
            prompt: "x",
            skillFilter: { deny: ["a"] },
          },
        },
      }),
    /"skillFilter" was removed/,
  );
});

test("interrupt does not cancel an idle child", async () => {
  const h = harness({ childStatus: "idle" });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "child-1" });
  assert.equal(h.getCancelled(), undefined);
});

test("rejects caller preset and empty harness on external roles", async () => {
  const h = harness({
    roles: {
      remote: {
        prompt: "role",
        channel: "appendSystem",
      },
    },
  });
  await assert.rejects(
    h.tools.get("subagent").execute(
      {
        role: "remote",
        prompt: "task",
        preset: "x",
        provider: "agentport:codex",
        model: "codex-product",
      },
      exec(),
    ),
    /"preset" is not supported/,
  );

  assert.throws(
    () => loadRoles({ remote: { prompt: "role", channel: "nope" } }),
    /"channel" must be one of/,
  );
});

test("interrupt reports false when the cancel races a stop", async () => {
  const h = harness({ cancelThrows: true, noManagerInterrupt: true });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "child-1" });
});

test("falls back to the user message when the provider has no append slot", async () => {
  const h = harness({ roles: { reviewer: { prompt: "Role", channel: "appendSystem" } } });
  await h.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const activation = h.getActivation();
  assert.equal("appendSystemPrompt" in activation.request, false);
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "Role\n\ntask" }]);
});

test("maps external name to the AgentPort label", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "role",
        channel: "appendSystem",
      },
    },
  });
  const out = await h.tools.get("subagent").execute(
    {
      role: "remote",
      prompt: "task",
      name: "n1",
      provider: "agentport:codex",
      model: "codex-product",
    },
    exec(),
  );
  const activation = h.getActivation();
  assert.equal(out.name, "n1");
  assert.equal(activation.label, "n1");
  assert.equal(activation.request.agentOptions.agentport.label, "n1");
});

test("interrupt reports false when the child stops during cancel", async () => {
  const h = harness({ cancelSetsStatus: "idle", noManagerInterrupt: true });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "child-1" });
});

test("interrupts an external child from the catalog", async () => {
  const h = harness({ childId: "ext-child", childMode: "external", childActivity: "running" });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "ext-child" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "ext-child" });
  assert.deepEqual(h.getInterrupted(), [
    { targetId: "ext-child", authority: { kind: "ancestor", agent: { id: "parent-1" } } },
  ]);
});

test("interrupts an external child that has no resident Agent", async () => {
  // An external child between turns has no live Agent at all, so the old
  // `agents.get(...)` check answered "not running" for a child the guard and the
  // roster both called running. The manager owns the signal and reaches it.
  const h = harness({
    childId: "ext-child",
    childMode: "external",
    childActivity: "running",
    noLiveAgent: true,
  });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "ext-child" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "ext-child" });
  assert.deepEqual(h.getInterrupted(), [
    { targetId: "ext-child", authority: { kind: "ancestor", agent: { id: "parent-1" } } },
  ]);
});

test("an unauthorized manager interrupt reports false", async () => {
  const h = harness({ childId: "ext-child", childMode: "external", interruptThrows: true });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "ext-child" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "ext-child" });
});

test("normalizes the fallback title without the title service", () => {
  const appends = [];
  const agent = {
    session: {
      append(type, data) {
        appends.push({ type, data });
      },
    },
  };
  const ctx = {
    get() {
      return undefined;
    },
  };
  const name = appendChildName(ctx, agent, "  long   name  ");
  assert.equal(name, "long name");
  assert.deepEqual(appends, [
    {
      type: "session/title",
      data: { title: "long name", messageSeqs: [], source: { kind: "user" } },
    },
  ]);
});

test("interrupt goes through the manager, not the resident Agent", async () => {
  const h = harness();
  const out = await h.tools.get("interrupt_agent").execute({ agent: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "child-1" });
  assert.deepEqual(h.getInterrupted(), [
    { targetId: "child-1", authority: { kind: "ancestor", agent: { id: "parent-1" } } },
  ]);
});

test("interrupt falls back to the resident Agent when the manager has no signal", async () => {
  const h = harness({ noManagerInterrupt: true });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "child-1" });
  assert.deepEqual(h.getCancelled(), { cause: { kind: "user" }, options: { keepInbox: true } });
});

test("interrupt rejects non-children", async () => {
  const h = harness();
  await assert.rejects(
    h.tools.get("interrupt_agent").execute({ agent: "other" }, exec()),
    /not a direct child/,
  );
});

test("renders the resolved dispatch facts in the result and cards", async () => {
  const h = harness({ childId: "ext-child" });
  const out = await h.tools.get("subagent").execute(
    {
      prompt: "task",
      name: "gpt",
      provider: "agentport:codex",
      model: "codex-product",
    },
    exec(),
  );
  const text = h.tools.get("subagent").output.render({}, out)[0].text;
  assert.match(text, /backend agentport:codex/);
  assert.match(text, /model codex-product/);
  assert.match(text, /effort high/);
  const meta = h.tools
    .get("subagent")
    .output.presentationMeta({ provider: "agentport:codex", model: "codex-product" }, out);
  assert.equal(meta.backend, "agentport:codex");
  assert.equal(meta.model, "codex-product");
  assert.equal(meta.reasoningEffort, "high");
  const card = h.tools.get("subagent").presentResult({}, { content: [], isError: false, meta });
  assert.match(card.content[0].text, /backend: agentport:codex/);
  assert.match(card.content[0].text, /model: codex-product/);
  assert.match(card.content[0].text, /effort: high/);
});

test("the spawn description lists allowed overrides and the review rule", () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: "r",
        channel: "user",
        allowedModels: ["remote-codex", "remote-codex-alt"],
      },
      pinned: {
        prompt: "r",
        provider: "agentport:codex",
        model: "codex-product-alt",
        channel: "user",
        allowedModels: ["remote-codex-alt"],
      },
    },
  });
  const description = h.tools.get("subagent").description;
  assert.match(description, /reviewer — persona via user/);
  assert.match(description, /fall back to the configured default route/);
  assert.match(description, /role adds persona and spawn defaults only/);
  assert.match(description, /dispatch two independent reviews in parallel/);
  assert.match(description, /merge the two results per the review gate/);
  assert.match(description, /only the Lead may reassign/);
  assert.match(h.tools.get("subagent").parameters.properties.provider.description, /provider/i);
});

test("mode fork selects the native fork provider", async () => {
  const h = harness();
  await h.tools.get("subagent").execute({ prompt: "task", mode: "fork" }, exec());
  const activation = h.getActivation();
  assert.equal(activation.provider, "fork");
  assert.equal("maxDepth" in activation.request, true);

  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task", mode: "sideways" }, exec()),
    /"mode" must be "spawn" or "fork"/,
  );
});

test("fork folds a non-user role channel into the user message", async () => {
  const h = harness({
    roles: { worker: { prompt: "Role rules", channel: "system" } },
  });
  await h.tools.get("subagent").execute({ role: "worker", prompt: "task", mode: "fork" }, exec());
  const activation = h.getActivation();
  assert.equal(activation.provider, "fork");
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "Role rules\n\ntask" }]);
  assert.equal("systemPrompt" in activation.request, false);
  assert.equal("appendSystemPrompt" in activation.request, false);
});

test("providerPreference and allowNative gate the native family", async () => {
  const noNative = harness({ providerPreference: ["agentport"] });
  await assert.rejects(
    noNative.tools.get("subagent").execute({ prompt: "task" }, exec()),
    /excludes the native provider family/,
  );

  const masked = harness({ allowNative: false });
  await assert.rejects(
    masked.tools.get("subagent").execute({ prompt: "task" }, exec()),
    /native spawn provider is disabled by allowNative: false/,
  );
  await assert.rejects(
    masked.tools.get("subagent").execute({ prompt: "task", mode: "fork" }, exec()),
    /mode "fork" requires the native fork provider, but allowNative is false/,
  );

  // An explicit external alias still pins its AgentPort adapter when native is masked.
  const external = harness({ childId: "ext-child", allowNative: false });
  await external.tools
    .get("subagent")
    .execute({ prompt: "task", provider: "agentport:codex", model: "codex-product" }, exec());
  assert.equal(external.getActivation().provider, "agentport:codex");

  // providerPreference only gates the native family; an explicit external
  // backend is never overridden by the list.
  const explicit = harness({ childId: "ext-child", providerPreference: ["native"] });
  await explicit.tools
    .get("subagent")
    .execute({ prompt: "task", provider: "agentport:codex", model: "codex-product" }, exec());
  assert.equal(explicit.getActivation().provider, "agentport:codex");
});

test("provider detection rejects an unregistered native provider", async () => {
  const h = harness({ registeredProviders: ["fork", "agentport:codex"] });
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task" }, exec()),
    /the native spawn provider is not registered/,
  );
});

test("the delegation tool exposes no per-call tool or skill narrowing", () => {
  const h = harness({ childId: "ext-child" });
  // An external CLI owns its own tool and skill face, and a native child
  // inherits the preset's; neither can be narrowed per call.
  const schema = h.tools.get("subagent").parameters.properties;
  assert.equal("tools" in schema, false);
  assert.equal("skills" in schema, false);
});

test("validates provider policy at load", () => {
  assert.throws(
    () => harness({ providerPreference: [] }),
    /"providerPreference" must be a non-empty array/,
  );
  assert.throws(
    () => harness({ providerPreference: ["bogus"] }),
    /must be "agentport" or "native"/,
  );
  assert.throws(
    () => harness({ providerPreference: ["agentport", "agentport"] }),
    /duplicate "providerPreference"/,
  );
  assert.throws(() => harness({ allowNative: "no" }), /"allowNative" must be a boolean/);
  assert.throws(
    () => harness({ providerPreference: ["native"], allowNative: false }),
    /no delegation provider is enabled/,
  );
});

test("interrupt has call and result cards", () => {
  const h = harness();
  const tool = h.tools.get("interrupt_agent");
  assert.deepEqual(tool.presentCall({ agent: "child-1" }), {
    card: "generic",
    title: "Interrupt child-1",
  });
  const result = {
    content: [{ type: "text", text: "interrupted child-1" }],
    isError: false,
    meta: { interrupted: true, childId: "child-1" },
  };
  assert.deepEqual(tool.presentResult({}, result), {
    card: "generic",
    title: "Child interrupted",
    content: result.content,
  });
});

test("task_id binds the child in the same call", async () => {
  const h = harness({ teamTask: { id: "task-1", revision: 3 } });
  const tool = h.tools.get("subagent");
  const out = await tool.execute({ prompt: "task", task_id: "task-1" }, exec());
  assert.equal(out.taskId, "task-1");
  assert.equal(out.taskRevision, 4, "the result carries the post-assign revision");
  assert.match(
    tool.output.render({}, out)[0].text,
    /Team task task-1 \(revision 4\)/,
    "rendered text carries taskRevision so Lead can complete in one call",
  );
  assert.deepEqual(h.getTeamUpdates().at(-1).request, {
    taskId: "task-1",
    expectedRevision: 3,
    action: "reassign",
    owner: out.childId,
  });
});

test("a blocked or owned task refuses the call before any child exists", async () => {
  const blocked = harness({
    teamTask: { id: "task-1", ready: false, blockedBy: ["task-0"] },
  });
  await assert.rejects(
    blocked.tools.get("subagent").execute({ prompt: "task", task_id: "task-1" }, exec()),
    /blocked by task-0/,
  );
  assert.equal(blocked.getActivation(), undefined, "no child for a blocked task");

  const owned = harness({
    teamTask: { id: "task-1", ownerId: "session-9", status: "in_progress" },
  });
  await assert.rejects(
    owned.tools.get("subagent").execute({ prompt: "task", task_id: "task-1" }, exec()),
    /already owned/,
  );
  assert.equal(owned.getActivation(), undefined);
});

test("L2 leaf worker calling subagent is refused and directed to PARALLEL_SUGGESTION", async () => {
  const h = harness({ teamTask: { id: "task-1", revision: 3 } });
  const nestedChild = { id: "child-caller", session: { header: { parentSession: "root-1" } } };
  await assert.rejects(
    h.tools
      .get("subagent")
      .execute(
        { prompt: "task", task_id: "task-1" },
        { agent: nestedChild, signal: new AbortController().signal },
      ),
    /L2 leaf workers cannot spawn subagents.*PARALLEL_SUGGESTION:/,
  );
  assert.equal(h.getActivation(), undefined, "no orphan child created for L2 worker caller");
});

test("L1 coordinator can spawn L2 children, mark explicit tiers, and claim shared Team tasks", async () => {
  const h = harness({
    childId: "l2-worker-1",
    teamTask: { id: "task-9", revision: 2, subject: "Implement helper" },
    roles: {
      coordinator: { prompt: "L1 coordinator", channel: "appendSystem", tier: "coordinator" },
      implementer: { prompt: "L2 implementer", channel: "system" },
    },
  });
  // Root spawns an L1 coordinator -> explicitly marked as "coordinator".
  const l1 = await h.tools
    .get("subagent")
    .execute({ role: "coordinator", prompt: "Lead track" }, exec());
  assert.equal(l1.tier, "coordinator");
  assert.equal(getMarkedAgentTier("l2-worker-1"), "coordinator");

  // L1 coordinator spawns an L2 implementer bound to a shared Team task -> uses `claim`.
  markAgentTier("coord-caller", "coordinator");
  try {
    const coordAgent = {
      id: "coord-caller",
      session: { header: { parentSession: "root-1", delegationDepth: 1 } },
    };
    const l2 = await h.tools
      .get("subagent")
      .execute(
        { role: "implementer", prompt: "Edit module", task_id: "task-9" },
        { agent: coordAgent, signal: new AbortController().signal },
      );
    assert.equal(l2.tier, "worker");
    assert.equal(l2.taskId, "task-9");
    assert.equal(l2.taskRevision, 3);
    assert.equal(h.getTeamUpdates().at(-1).request.action, "claim");
    assert.match(h.getActivation().request.prompt[0].text, /\[TEAM TASK task-9:/);
  } finally {
    clearAgentTier("coord-caller");
    clearAgentTier("l2-worker-1");
  }
});

test("model-family default harness routes bare gpt-* to agentport:codex when registered and falls back to user prompt when system injection is unsupported", async () => {
  const h = harness({
    externalAppendSystemPrompt: "L2 philosophy",
    roles: {
      implementer: { prompt: "Impl persona", channel: "system" },
    },
  });
  // Bare gpt-6.1-sol with no explicit provider automatically selects agentport:codex.
  const autoCodex = await h.tools
    .get("subagent")
    .execute({ role: "implementer", prompt: "Fix stride", model: "gpt-6.1-sol" }, exec());
  assert.equal(autoCodex.external, true);
  assert.equal(autoCodex.backend, "agentport:codex");
  assert.equal(autoCodex.promptInjection, "appendSystem");
  assert.equal(
    h.getActivation().request.agentOptions.agentport.appendSystemPrompt,
    "L2 philosophy\n\nImpl persona",
  );

  // Unknown external adapter without system capability falls back to user prompt automatically.
  const hFallback = harness({
    registeredProviders: ["spawn", "agentport:custom"],
    externalAppendSystemPrompt: "L2 philosophy",
    roles: {
      implementer: { prompt: "Impl persona", channel: "system" },
    },
  });
  const fallbackOut = await hFallback.tools.get("subagent").execute(
    {
      role: "implementer",
      prompt: "Fix stride",
      provider: "agentport:custom",
      model: "custom-1",
    },
    exec(),
  );
  assert.equal(fallbackOut.promptInjection, "user");
  assert.equal(
    hFallback.getActivation().request.agentOptions.agentport.appendSystemPrompt,
    undefined,
  );
  assert.equal(
    hFallback.getActivation().request.prompt[0].text,
    "L2 philosophy\n\nImpl persona\n\nFix stride",
  );
});

test("interrupt_agent resolves a direct child by name", async () => {
  const h = harness({
    children: [{ id: "child-1", name: "worker-a", parentId: "parent-1", depth: 1 }],
    childStatus: "running",
  });
  const out = await h.tools.get("interrupt_agent").execute({ agent: "worker-a" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "child-1" });
});

test("task_id without the board names the missing mount", async () => {
  const h = harness();
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task", task_id: "task-1" }, exec()),
    /agent-team is not mounted/,
  );
});

test("a failed bind keeps the child id and reports the reason", async () => {
  const h = harness({ teamTask: { id: "task-1", revision: 2 }, teamUpdateFails: true });
  const tool = h.tools.get("subagent");
  const out = await tool.execute({ prompt: "task", task_id: "task-1" }, exec());
  assert.equal(out.childId, "child-1");
  assert.equal(out.taskId, "task-1");
  assert.equal(out.taskRevision, undefined);
  assert.match(out.taskBindError, /revision/);
  assert.match(
    tool.output.render({}, out)[0].text,
    /Team task task-1 bind FAILED.*revision/,
    "rendered text surfaces taskBindError instead of claiming success",
  );
});

test("a group-namespaced deepseek id defaults to the native family", async () => {
  // A gateway may namespace ids (`group/…` = routing group with fallback). The
  // family prefix decides the default route, not the spelling.
  const h = harness({
    defaultRoute: { defaultProvider: "gateway", defaultModel: "group/deepseek-flash" },
  });
  const out = await h.tools
    .get("subagent")
    .execute({ prompt: "task", model: "group/deepseek-flash" }, exec());
  assert.equal(out.backend, "internal");
  assert.equal(out.provider, "gateway");
});

test("a native family refuses to inherit an external default route", async () => {
  // Leaving the provider empty is not an option — the host rejects a live child
  // with neither provider nor selection — and silently taking an AgentPort
  // default is the opposite of "native by default". Say so instead.
  const h = harness({
    defaultRoute: { defaultProvider: "agentport:codex", defaultModel: "gpt-6.1-sol" },
  });
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task", model: "deepseek-flash" }, exec()),
    /native "provider"/,
  );
  assert.equal(h.getActivation(), undefined);
});

test("an explicit external provider is refused for a native-only model family", async () => {
  const h = harness();
  await assert.rejects(
    h.tools
      .get("subagent")
      .execute({ prompt: "task", provider: "agentport:codex", model: "deepseek-flash" }, exec()),
    /native-only model family.*cannot run through external provider "agentport:codex"/,
  );
  assert.equal(h.getActivation(), undefined);
});

test("a model's own default backend applies when the caller writes only the model", async () => {
  const h = harness({
    defaultRoute: {
      defaultProvider: "gateway",
      defaultModel: "group/deepseek-flash",
      modelRoutes: {
        "group/claude-opus-5-5": { provider: "gateway-claude", reasoningEffort: "max" },
      },
    },
  });
  const out = await h.tools
    .get("subagent")
    .execute({ prompt: "task", model: "group/claude-opus-5-5" }, exec());
  assert.equal(out.provider, "gateway-claude");
  assert.equal(out.reasoningEffort, "max");
});

test("an explicit provider still overrides the model's default", async () => {
  const h = harness({
    defaultRoute: {
      defaultProvider: "gateway",
      defaultModel: "group/gpt-6.1-sol",
      modelRoutes: { "group/gpt-6.1-sol": { provider: "gateway" } },
    },
  });
  const out = await h.tools.get("subagent").execute(
    {
      prompt: "task",
      model: "group/gpt-6.1-sol",
      provider: "agentport:codex",
      reasoning_effort: "low",
    },
    exec(),
  );
  assert.equal(out.external, true);
  assert.equal(out.reasoningEffort, "low");
});

test("a modelRoutes entry may point a non-native model at an external backend, but refuses external routes for native-only models", async () => {
  const h = harness({
    defaultRoute: {
      defaultProvider: "gateway",
      defaultModel: "group/deepseek-flash",
      modelRoutes: {
        "group/gpt-6.1-sol": { provider: "agentport:codex" },
        "group/deepseek-flash": { provider: "agentport:codex" },
      },
    },
  });
  const out = await h.tools
    .get("subagent")
    .execute({ prompt: "task", model: "group/gpt-6.1-sol" }, exec());
  assert.equal(out.external, true);
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task", model: "group/deepseek-flash" }, exec()),
    /native-only model family.*cannot run through external provider "agentport:codex"/,
  );
});

test("inherits the calling parent provider and model when no default route is configured", async () => {
  const h = harness({ defaultRoute: {} });
  const out = await h.tools.get("subagent").execute(
    { prompt: "task" },
    {
      agent: {
        id: "parent-1",
        options: { provider: "deepseek", model: "deepseek-reasoner", reasoningEffort: "high" },
        session: { header: { id: "parent-1", delegationDepth: 0 } },
      },
      signal: new AbortController().signal,
    },
  );
  assert.equal(out.provider, "deepseek");
  assert.equal(out.model, "deepseek-reasoner");
  assert.equal(out.reasoningEffort, "high");
  assert.equal(out.external, false);
});

test("propagates externalAppendSystemPrompt to external AgentPort children (role-less and role-backed)", async () => {
  const philosophy = "Exploratory work fails before it succeeds; open-ended budget.";
  const h = harness({
    externalAppendSystemPrompt: philosophy,
    roles: {
      reviewer: { prompt: "Role rules", channel: "appendSystem" },
    },
  });

  // Role-less external child still receives the philosophy.
  await h.tools
    .get("subagent")
    .execute({ prompt: "task", provider: "agentport:codex", model: "gpt-6.1-sol" }, exec());
  assert.equal(h.getActivation().request.agentOptions.agentport.appendSystemPrompt, philosophy);

  // Role-backed external child receives philosophy + role prompt cleanly joined.
  await h.tools
    .get("subagent")
    .execute(
      { role: "reviewer", prompt: "task", provider: "agentport:codex", model: "gpt-6.1-sol" },
      exec(),
    );
  assert.equal(
    h.getActivation().request.agentOptions.agentport.appendSystemPrompt,
    `${philosophy}\n\nRole rules`,
  );

  // Native children inherit kagari:constitution directly and do not get externalAppendSystemPrompt.
  await h.tools.get("subagent").execute({ prompt: "task" }, exec());
  assert.equal("appendSystemPrompt" in h.getActivation().request, false);
});

test("shipped preset configures roundtable as L1 coordinator and loads consult from roles/consult/PERSONA.md", () => {
  const saved = process.env.KAGARI_ROLES_ROOT;
  delete process.env.KAGARI_ROLES_ROOT;
  try {
    const preset = loadPreset();
    const spawn = preset.plugins.find((row) => row.id === "kagari-spawn");
    assert.ok(spawn, "kagari-spawn row must exist");

    assert.equal(spawn.config.roles.roundtable.tier, "coordinator");
    assert.equal(spawn.config.roles.roundtable.maxDepth, 2);
    assert.equal(spawn.config.roles.consult.source, "consult");
    assert.equal(spawn.config.roles.consult.prompt, undefined);

    const roles = loadRoles(spawn.config.roles, { root: spawn.config.rolesRoot });
    const roundtable = roles.get("roundtable");
    assert.equal(roundtable?.tier, "coordinator");
    assert.equal(roundtable?.maxDepth, 2);

    const consult = roles.get("consult");
    const consultFile = readFileSync(
      new URL("../presets/kagari/roles/consult/PERSONA.md", import.meta.url),
      "utf8",
    ).trim();
    assert.equal(consult?.prompt, consultFile);

    const summary = describeRoles(roles);
    assert.match(summary, /preferred persona channel.*falls back to user prompt/);
    assert.match(summary, /roundtable \[L1\] — persona via system/);
    assert.match(summary, /consult — persona via appendSystem/);
  } finally {
    if (saved !== undefined) process.env.KAGARI_ROLES_ROOT = saved;
  }
});

test("shipped skills and roles stay aligned with tool schemas and review verdict scale", () => {
  const readPresetFile = (rel) =>
    readFileSync(new URL(`../presets/kagari/${rel}`, import.meta.url), "utf8");

  const remoteOps = readPresetFile("skills/remote-ops/SKILL.md");
  assert.match(remoteOps, /tool_search\("pty"\)/);
  assert.match(remoteOps, /job_spawn\(\{ command, host \}\)/);
  assert.doesNotMatch(remoteOps, /pty:\s*true/);
  assert.match(remoteOps, /job_input\(\{ job_id, text \}\)/);
  assert.doesNotMatch(remoteOps, /job_input\(\{ job_id, data \}\)/);

  const codeSearch = readPresetFile("skills/code-search/SKILL.md");
  assert.match(codeSearch, /code_structure/);
  assert.match(codeSearch, /outline/);
  assert.match(codeSearch, /search/);

  const scout = readPresetFile("roles/scout/PERSONA.md");
  assert.match(scout, /code_structure/);

  const skillSearch = readPresetFile("skills/skill-search/SKILL.md");
  assert.match(skillSearch, /tool_search\("skills"\)/);
  assert.doesNotMatch(skillSearch, /\bPAI\b/);

  const qualityReviewer = readPresetFile("roles/code-quality-reviewer/PERSONA.md");
  for (const verdict of ["APPROVED", "APPROVED_WITH_NOTES", "CHANGES_REQUIRED", "BLOCKED"]) {
    assert.match(qualityReviewer, new RegExp(`\\b${verdict}\\b`));
  }
  assert.match(qualityReviewer, /`APPROVED` \+ `No findings`/);
});

test("L1 coordinator (roundtable and custom-named coordinator) keeps subagent and team tools when agent/created fires inside startActivation and after cold resume", async () => {
  const registered = new Map();
  const listeners = new Map();
  const liveAgents = new Map();
  const globalTools = ["read", "goal", "subagent", "team_task_create", "team_task_list"];

  async function emit(event, payload) {
    for (const fn of listeners.get(event) ?? []) {
      await fn(payload, async () => ({ kind: "enter", messages: [] }));
    }
  }

  let nextChildSeq = 0;
  const childRecords = new Map();

  const ctx = {
    provide() {},
    get(service) {
      if (service === "agentTeams") return { isEnabled: () => true };
      return undefined;
    },
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      };
    },
    tools: {
      definitions: () => globalTools.map((name) => ({ name })),
      register(definition, options = {}) {
        registered.set(definition.name, { def: definition, options });
        return () => registered.delete(definition.name);
      },
    },
    agents: {
      get: (id) => liveAgents.get(id),
      list: () => liveAgents.values(),
    },
    subagents: {
      list: () => ["spawn"],
      getProvider: (name) =>
        name === "spawn" ? { capabilities: { depthLimit: true } } : undefined,
      async startActivation(spec) {
        nextChildSeq += 1;
        const childId = `l1-child-${nextChildSeq}`;
        const denied = new Set();
        const childEvents = [
          { type: "subagent/descriptor", data: { mode: "continuable", label: spec.label } },
        ];
        const childAgent = {
          id: childId,
          session: {
            header: {
              id: childId,
              parentSession: spec.parent.id,
              origin: "subagent",
              delegationDepth: 1,
            },
            snapshotEvents: () => childEvents,
            append(type, data) {
              childEvents.push({ type, data });
            },
          },
          ctx: {
            tools: {
              restrict({ deny = [] }) {
                for (const name of deny) denied.add(name);
                return () => {
                  for (const name of deny) denied.delete(name);
                };
              },
            },
          },
        };
        liveAgents.set(childId, childAgent);
        childRecords.set(childId, { agent: childAgent, denied, events: childEvents });
        // Simulate real DSH manager.ts:857 firing `agent/created` BEFORE startActivation resolves.
        await emit("agent/created", { agent: childAgent, source: "subagent" });
        return {
          childId,
          messageId: `msg-${nextChildSeq}`,
          result: Promise.resolve({ stopReason: "completed", output: [] }),
        };
      },
    },
  };

  applyToolGate(ctx);
  apply(ctx, {
    maxDepth: 3,
    defaultProvider: "provider-a",
    defaultModel: "model-a",
    roles: {
      roundtable: {
        prompt: "Roundtable chair",
        channel: "user",
        tier: "coordinator",
        description: "圆桌多视角审议——去相关判断",
      },
      coordinator: {
        prompt: "Track coordinator",
        channel: "user",
        tier: "coordinator",
        description: "Custom track lead",
      },
    },
  });

  const subagentEntry = registered.get("subagent");
  const rootCaller = {
    id: "root-race",
    session: { header: { id: "root-race", delegationDepth: 0 } },
  };
  try {
    // 1. role: "roundtable" (non-coordinator label) must keep subagent and team_task_* even during agent/created.
    const rtOut = await subagentEntry.def.execute(
      { role: "roundtable", prompt: "Deliberate on architecture" },
      { agent: rootCaller, signal: new AbortController().signal },
    );
    const rtRec = childRecords.get(rtOut.childId);
    assert.equal(rtRec.denied.has("subagent"), false, "roundtable must keep subagent");
    assert.equal(rtRec.denied.has("team_task_create"), false, "roundtable must get team_task_*");
    assert.equal(rtRec.denied.has("goal"), true, "L1 coordinator still restricts root-only goal");
    assert.equal(subagentEntry.options.when, undefined);

    // 2. custom-named role: "coordinator" with custom description & name.
    const coordOut = await subagentEntry.def.execute(
      {
        role: "coordinator",
        name: "track-alpha",
        description: "Track Alpha refactor",
        prompt: "Coordinate track alpha",
      },
      { agent: rootCaller, signal: new AbortController().signal },
    );
    const coordRec = childRecords.get(coordOut.childId);
    assert.equal(coordRec.denied.has("subagent"), false, "custom-named coordinator keeps subagent");
    assert.equal(coordRec.denied.has("team_task_list"), false);

    // 3. Cold resume after host restart: clear in-memory markedTiers and verify durable session detection.
    clearAgentTier(rtOut.childId);
    clearAgentTier(coordOut.childId);
    assert.equal(getMarkedAgentTier(rtOut.childId), undefined);
    assert.equal(resolvePromptTier({ agent: rtRec.agent }), "coordinator");
    assert.equal(resolvePromptTier({ agent: coordRec.agent }), "coordinator");

    // 4. Cold resume via persisted own `request/header` tools (even if descriptor had no [L1] marker).
    const legacyResumed = {
      id: "legacy-coord-1",
      session: {
        header: { id: "legacy-coord-1", parentSession: "root-race", delegationDepth: 1 },
        inheritedEventCount: 0,
        snapshotEvents: () => [
          { type: "subagent/descriptor", data: { mode: "continuable", label: "Legacy Lead" } },
          { type: "request/header", data: { header: { tools: [{ name: "subagent" }] } } },
        ],
      },
    };
    assert.equal(resolvePromptTier({ agent: legacyResumed }), "coordinator");

    // 5. Forked L2 worker whose inherited parent prefix had `request/header` with `subagent` stays worker!
    const forkedWorker = {
      id: "forked-worker-1",
      session: {
        header: { id: "forked-worker-1", parentSession: "root-race", delegationDepth: 1 },
        inheritedEventCount: 1,
        snapshotEvents: () => [
          { type: "request/header", data: { header: { tools: [{ name: "subagent" }] } } },
          { type: "subagent/descriptor", data: { mode: "continuable", label: "Worker" } },
        ],
      },
    };
    assert.equal(resolvePromptTier({ agent: forkedWorker }), "worker");
  } finally {
    for (const id of childRecords.keys()) clearAgentTier(id);
  }
});

test("subagent keeps tool schema visible on sidecar:inspector for KV-Cache parity while execute still denies it", async () => {
  const registered = new Map();
  const listeners = new Map();
  const ctx = {
    get: () => undefined,
    effect(run) {
      const dispose = run();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    tools: {
      register(definition, options = {}) {
        registered.set(definition.name, { def: definition, options });
        return () => {};
      },
    },
    subagents: {
      list: () => ["spawn"],
      getProvider: () => ({ capabilities: { depthLimit: true } }),
      async startActivation() {
        throw new Error("must not spawn for inspector");
      },
    },
    agents: { get: () => undefined },
  };
  apply(ctx, { defaultProvider: "provider-a", defaultModel: "model-a" });
  const subagentEntry = registered.get("subagent");
  assert.equal(subagentEntry.options.when, undefined);

  function makeScopedAgent(id, header) {
    const denied = new Set();
    return {
      agent: {
        id,
        session: { header },
        ctx: {
          tools: {
            restrict({ deny = [] }) {
              for (const name of deny) denied.add(name);
              return () => {
                for (const name of deny) denied.delete(name);
              };
            },
          },
        },
      },
      denied,
    };
  }

  const inspectorRec = makeScopedAgent("inspector-kv-1", {
    id: "inspector-kv-1",
    parentSession: "root-1",
    delegationDepth: 1,
  });
  const workerRec = makeScopedAgent("worker-kv-1", {
    id: "worker-kv-1",
    parentSession: "root-1",
    delegationDepth: 1,
  });

  markReviewChild("inspector-kv-1", "pause");
  try {
    for (const fn of listeners.get("agent/created") ?? []) {
      await fn({ agent: inspectorRec.agent, source: "subagent" });
      await fn({ agent: workerRec.agent, source: "subagent" });
    }
    assert.equal(inspectorRec.denied.has("subagent"), false);
    assert.equal(workerRec.denied.has("subagent"), true);
    await assert.rejects(
      subagentEntry.def.execute(
        { prompt: "try to spawn" },
        { agent: inspectorRec.agent, signal: new AbortController().signal },
      ),
      /Inspector Sidecar is read-only and cannot spawn children/,
    );
  } finally {
    clearReviewChild("inspector-kv-1");
  }
});
