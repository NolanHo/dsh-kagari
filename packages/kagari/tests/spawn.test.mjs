import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/spawn/index.js";
import { createOrderStore } from "../presets/kagari/plugins/orders/lib/store.js";
import { resetWaitByDefault } from "../presets/kagari/plugins/lib/delegation.js";
import { appendChildName } from "../presets/kagari/plugins/lib/name.js";
import { ChildWatchStore, __setSharedWatches } from "../presets/kagari/plugins/lib/watch.js";
import { tempPath } from "./tmp-path.mjs";

// The spawn tool registers every child in the shared watch registry; keep
// that registry out of the deployment's $DSH_HOME.
__setSharedWatches(new ChildWatchStore(tempPath("kagari-watches-spawn.json")));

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
  let childStatus = options.childStatus ?? "running";
  const childId = options.childId ?? "child-1";
  // The native host advertises the depth gate; a test may narrow it explicitly.
  const capabilities = { depthLimit: true, skillFilter: true, ...options.capabilities };
  const forkCapabilities = { depthLimit: true, ...options.forkCapabilities };
  const registered = options.registeredProviders ?? ["spawn", "fork", "agentport:codex"];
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
        if (name === "agentport:codex") {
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
        return [{ id: childId }];
      },
    },
    agents: {
      get(id) {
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
    // The work-order gate has its own tests; the rest of this suite exercises
    // dispatch mechanics, so it opts out of the requirement.
    orders: { required: false, ...(options.orders ?? {}) },
    ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    models: [
      { alias: "fast", provider: "provider-a", model: "model-a", reasoningEffort: "high" },
      { alias: "slow", provider: "provider-b", model: "model-b" },
      {
        alias: "remote-codex",
        backend: "agentport:codex",
        model: "codex-product",
        reasoningEffort: "high",
      },
      {
        alias: "remote-codex-alt",
        backend: "agentport:codex",
        model: "codex-product-alt",
        reasoningEffort: "low",
      },
      { alias: "remote-codex-extra", backend: "agentport:codex", model: "codex-product-extra" },
      { alias: "remote-codex-review", backend: "agentport:codex:reviewer", model: "codex-product" },
      { alias: "remote-missing", backend: "agentport:missing", model: "missing-product" },
    ],
    ...(options.defaultModel === undefined ? {} : { defaultModel: options.defaultModel }),
    ...(options.models === undefined ? {} : { models: options.models }),
    ...(options.roles === undefined ? {} : { roles: options.roles }),
    ...(options.providerPreference === undefined
      ? {}
      : { providerPreference: options.providerPreference }),
    ...(options.allowNative === undefined ? {} : { allowNative: options.allowNative }),
    ...(options.delegation === undefined ? {} : { delegation: options.delegation }),
  });
  return {
    tools,
    getActivation: () => activation,
    getTeamUpdates: () => teamUpdates,
    getCancelled: () => cancelled,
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
    backend: "internal",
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

test("binds a ready Team task to the spawned child", async () => {
  const h = harness({ teamTask: {} });
  const out = await h.tools
    .get("subagent")
    .execute({ prompt: "do work", task_id: "task-1" }, exec());
  assert.equal(out.taskId, "task-1");
  assert.equal(out.taskRevision, 2);
  assert.equal(out.taskStatus, "in_progress");
  assert.deepEqual(h.getTeamUpdates(), [
    {
      caller: parent,
      request: {
        taskId: "task-1",
        expectedRevision: 1,
        action: "reassign",
        owner: "child-1",
      },
    },
  ]);
});

test("rejects a Team binding before spawning when the task is unavailable", async () => {
  const missing = harness();
  await assert.rejects(
    missing.tools.get("subagent").execute({ prompt: "work", task_id: "task-1" }, exec()),
    /requires Agent Teams/,
  );
  assert.equal(missing.getActivation(), undefined);

  const disabled = harness({ teamTask: {}, teamEnabled: false });
  await assert.rejects(
    disabled.tools.get("subagent").execute({ prompt: "work", task_id: "task-1" }, exec()),
    /requires Agent Teams enabled/,
  );
  assert.equal(disabled.getActivation(), undefined);

  const blocked = harness({ teamTask: { ready: false } });
  await assert.rejects(
    blocked.tools.get("subagent").execute({ prompt: "work", task_id: "task-1" }, exec()),
    /is not ready/,
  );
  assert.equal(blocked.getActivation(), undefined);

  const owned = harness({ teamTask: { ownerId: "other-child", status: "in_progress" } });
  await assert.rejects(
    owned.tools.get("subagent").execute({ prompt: "work", task_id: "task-1" }, exec()),
    /already owned/,
  );
  assert.equal(owned.getActivation(), undefined);
});

test("rejects Team task binding from a non-Lead caller", async () => {
  const h = harness({ teamTask: {}, callerIsRoot: false });
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "work", task_id: "task-1" }, exec()),
    /can only be bound by the Team Lead/,
  );
  assert.equal(h.getActivation(), undefined);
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

test("resolves a model alias and rejects unknown aliases", async () => {
  const h = harness();
  await h.tools.get("subagent").execute({ prompt: "work", model: "fast" }, exec());
  assert.deepEqual(h.getActivation().request.agentOptions, {
    provider: "provider-a",
    model: "model-a",
    reasoningEffort: "high",
  });
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "work", model: "missing" }, exec()),
    /unknown model alias/,
  );
});

test("resolves a role into a user prompt and spawn defaults", async () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: "You are the reviewer.",
        channel: "user",
        model: "fast",
        cwd: "/review",
        preset: "review",
        description: "Reviewer",
        skillFilter: { include: ["code-review"] },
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
  assert.deepEqual(activation.request.skillFilter, { include: ["code-review"] });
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
        model: "fast",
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
      model: "slow",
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
    provider: "provider-b",
    model: "model-b",
  });
});

test("defaults internal roles to system and the configured defaultModel", async () => {
  const h = harness({
    defaultModel: "slow",
    capabilities: { systemPrompt: true },
    roles: { reviewer: { prompt: "Role rules" } },
  });
  await h.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const activation = h.getActivation();
  assert.equal(activation.request.systemPrompt, "Role rules");
  assert.deepEqual(activation.request.agentOptions, {
    provider: "provider-b",
    model: "model-b",
  });

  // Without a system slot the role prompt joins the user message rather than
  // failing the dispatch.
  const without = harness({ roles: { reviewer: { prompt: "Role rules" } } });
  await without.tools.get("subagent").execute({ role: "reviewer", prompt: "task" }, exec());
  const fallback = without.getActivation();
  assert.equal("systemPrompt" in fallback.request, false);
  assert.deepEqual(fallback.request.prompt, [{ type: "text", text: "Role rules\n\ntask" }]);
});

test("rejects a defaultModel outside the models table", () => {
  assert.throws(
    () => harness({ defaultModel: "missing" }),
    /defaultModel "missing" is not in the models table/,
  );
});

test("system channels require provider capability and fall back to the user message", async () => {
  const appendRole = { prompt: "Role rules", channel: "appendSystem" };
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
        backend: "agentport:missing",
        model: "remote-missing",
      },
    },
  });
  await assert.rejects(
    external.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec()),
    /but that provider is not registered/,
  );
});

test("spawns an external role through AgentPort prompt channels", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "Role rules",
        backend: "agentport:codex",
        model: "remote-codex",
        skillFilter: { allow: ["git-review"] },
      },
    },
  });
  const out = await h.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec());
  const activation = h.getActivation();
  assert.equal(out.external, true);
  assert.equal(out.backend, "agentport:codex");
  assert.equal(out.model, "codex-product");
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
  assert.equal("skillFilter" in activation.request, false);
});

test("external roles accept appendSystem and user channels; system fails loud", async () => {
  const system = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "Role rules",
        backend: "agentport:codex",
        model: "remote-codex",
        channel: "system",
        reasoningEffort: "low",
      },
    },
  });
  await assert.rejects(
    system.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec()),
    /external child cannot replace/,
  );

  const user = harness({
    childId: "ext-child",
    defaultModel: "slow",
    roles: {
      remote: {
        prompt: "Role rules",
        backend: "agentport:codex",
        model: "remote-codex",
        channel: "user",
      },
    },
  });
  await user.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec());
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
  assert.throws(
    () => harness({ roles: { bad: { channel: "user" } } }),
    /define exactly one of "prompt" or "source"/,
  );
  assert.throws(
    () => harness({ roles: { bad: { prompt: "x", source: "y" } } }),
    /define exactly one of "prompt" or "source"/,
  );
  assert.throws(
    () => harness({ roles: { bad: { prompt: "x", channel: "bogus" } } }),
    /"channel" must be one of/,
  );
  assert.throws(() => harness({ roles: { bad: { prompt: "x", maxDepth: -1 } } }), /"maxDepth"/);
  assert.throws(
    () => harness({ roles: { bad: { prompt: "x", backend: "agentport:" } } }),
    /must name an AgentPort adapter/,
  );
  assert.throws(() => harness({ roles: [] }), /"roles" must be an object/);
  assert.throws(
    () => harness({ models: [{ alias: "broken", provider: "p" }] }),
    /each "models" entry must define non-empty "alias", "provider", and "model"/,
  );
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

  const meta = h.tools
    .get("subagent")
    .output.presentationMeta(
      { name: "worker-a", prompt: "task", role: "reviewer", model: "fast" },
      out,
    );
  assert.deepEqual(meta, {
    childId: "child-1",
    name: "worker-a",
    backend: "internal",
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
        backend: "agentport:codex:reviewer",
        model: "remote-codex-review",
        channel: "appendSystem",
      },
    },
  });
  await h.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec());
  const activation = h.getActivation();
  assert.equal(activation.provider, "agentport:codex");
  assert.deepEqual(activation.request.agentOptions, {
    agentport: {
      appendSystemPrompt: "Role rules",
      harness: "reviewer",
      model: "codex-product",
    },
  });

  assert.throws(
    () =>
      harness({
        roles: {
          remote: {
            prompt: "x",
            backend: "agentport:codex",
            model: "remote-codex",
            preset: "review",
          },
        },
      }),
    /external roles do not use "preset"/,
  );
  assert.throws(
    () =>
      harness({
        roles: {
          remote: {
            prompt: "x",
            backend: "agentport:codex",
            model: "remote-codex",
            maxDepth: 1,
          },
        },
      }),
    /external roles do not use "maxDepth"/,
  );
  assert.throws(
    () =>
      harness({
        roles: {
          remote: {
            prompt: "x",
            backend: "agentport:codex",
            model: "remote-codex",
            skillFilter: { deny: ["a"] },
          },
        },
      }),
    /only support "skillFilter.allow"/,
  );
});

test("interrupt does not cancel an idle child", async () => {
  const h = harness({ childStatus: "idle" });
  const out = await h.tools.get("interrupt_agent").execute({ subagent_id: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "child-1" });
  assert.equal(h.getCancelled(), undefined);
});

test("rejects malformed model tables and depth config", () => {
  assert.throws(() => harness({ maxDepth: -1 }), /"maxDepth" must be a non-negative safe integer/);
  assert.throws(
    () =>
      harness({
        models: [
          { alias: "dup", provider: "p", model: "m" },
          { alias: "dup", provider: "p", model: "m" },
        ],
      }),
    /duplicate model alias "dup"/,
  );
});

test("rejects caller preset and empty harness on external roles", async () => {
  const h = harness({
    roles: {
      remote: {
        prompt: "role",
        backend: "agentport:codex",
        model: "remote-codex",
        channel: "appendSystem",
      },
    },
  });
  await assert.rejects(
    h.tools.get("subagent").execute({ role: "remote", prompt: "task", preset: "x" }, exec()),
    /"preset" is not supported/,
  );

  assert.throws(
    () =>
      harness({
        roles: { remote: { prompt: "role", backend: "agentport:codex:", model: "remote-codex" } },
      }),
    /invalid external backend/,
  );
});

test("interrupt reports false when the cancel races a stop", async () => {
  const h = harness({ cancelThrows: true });
  const out = await h.tools.get("interrupt_agent").execute({ subagent_id: "child-1" }, exec());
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
        backend: "agentport:codex",
        model: "remote-codex",
        channel: "appendSystem",
      },
    },
  });
  const out = await h.tools
    .get("subagent")
    .execute({ role: "remote", prompt: "task", name: "n1" }, exec());
  const activation = h.getActivation();
  assert.equal(out.name, "n1");
  assert.equal(activation.label, "n1");
  assert.equal(activation.request.agentOptions.agentport.label, "n1");
});

test("interrupt reports false when the child stops during cancel", async () => {
  const h = harness({ cancelSetsStatus: "idle" });
  const out = await h.tools.get("interrupt_agent").execute({ subagent_id: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: false, childId: "child-1" });
});

test("interrupts an external child from the catalog", async () => {
  const h = harness({ childId: "ext-child" });
  const out = await h.tools.get("interrupt_agent").execute({ subagent_id: "ext-child" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "ext-child" });
  assert.deepEqual(h.getCancelled(), { cause: { kind: "user" }, options: { keepInbox: true } });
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

test("interrupt cancels with keepInbox", async () => {
  const h = harness();
  const out = await h.tools.get("interrupt_agent").execute({ subagent_id: "child-1" }, exec());
  assert.deepEqual(out, { interrupted: true, childId: "child-1" });
  assert.deepEqual(h.getCancelled(), { cause: { kind: "user" }, options: { keepInbox: true } });
});

test("interrupt rejects non-children", async () => {
  const h = harness();
  await assert.rejects(
    h.tools.get("interrupt_agent").execute({ subagent_id: "other" }, exec()),
    /not a direct child/,
  );
});

test("rejects an external role without a model at load", () => {
  assert.throws(
    () => harness({ roles: { remote: { prompt: "x", backend: "agentport:codex" } } }),
    /external role must pin "model"/,
  );
  assert.throws(
    () =>
      harness({
        models: [],
        roles: { remote: { prompt: "x", backend: "agentport:codex", model: "remote-codex" } },
      }),
    /unknown model alias "remote-codex"/,
  );
});

test("rejects role backend and alias backend mismatches at load", () => {
  // External role + internal alias.
  assert.throws(
    () =>
      harness({ roles: { remote: { prompt: "x", backend: "agentport:codex", model: "fast" } } }),
    /resolves to backend "internal", but the role backend is "agentport:codex"/,
  );
  // External role + a different external backend.
  assert.throws(
    () =>
      harness({
        roles: { remote: { prompt: "x", backend: "agentport:codex", model: "remote-missing" } },
      }),
    /resolves to backend "agentport:missing", but the role backend is "agentport:codex"/,
  );
  // Explicitly internal role + external alias.
  assert.throws(
    () =>
      harness({ roles: { local: { prompt: "x", backend: "internal", model: "remote-codex" } } }),
    /internal role uses external alias "remote-codex"/,
  );
});

test("an external alias with no role backend makes the role external", async () => {
  const h = harness({
    childId: "ext-child",
    roles: { remote: { prompt: "Role rules", model: "remote-codex", channel: "user" } },
  });
  const out = await h.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec());
  const activation = h.getActivation();
  assert.equal(out.external, true);
  assert.equal(out.backend, "agentport:codex");
  assert.equal(out.model, "codex-product");
  assert.equal(out.reasoningEffort, "high");
  assert.equal(activation.provider, "agentport:codex");
  assert.equal(activation.delivery, "parent");
  assert.deepEqual(activation.request.prompt, [{ type: "text", text: "Role rules\n\ntask" }]);
  assert.deepEqual(activation.request.agentOptions, {
    agentport: { model: "codex-product", reasoningEffort: "high" },
  });
  assert.equal("maxDepth" in activation.request, false);
});

test("an external alias with no role routes to its AgentPort provider", async () => {
  const h = harness({ childId: "ext-child" });
  const out = await h.tools.get("subagent").execute(
    {
      prompt: "task",
      model: "remote-codex",
      name: "ask-gpt",
    },
    exec(),
  );
  const activation = h.getActivation();
  assert.equal(activation.provider, "agentport:codex");
  assert.equal(out.external, true);
  assert.equal(out.backend, "agentport:codex");
  assert.equal(out.model, "codex-product");
  assert.equal(out.reasoningEffort, "high");
  assert.deepEqual(activation.request.agentOptions, {
    agentport: { model: "codex-product", reasoningEffort: "high", label: "ask-gpt" },
  });
  assert.equal("maxDepth" in activation.request, false);
  assert.equal("agentPreset" in activation.request, false);
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task", model: "remote-codex", preset: "x" }, exec()),
    /"preset" is not supported/,
  );
});

test("role reasoningEffort overrides the alias effort", async () => {
  const external = harness({
    childId: "ext-child",
    roles: {
      remote: { prompt: "r", model: "remote-codex", channel: "user", reasoningEffort: "low" },
    },
  });
  const externalOut = await external.tools
    .get("subagent")
    .execute({ role: "remote", prompt: "task" }, exec());
  assert.equal(externalOut.reasoningEffort, "low");
  assert.deepEqual(external.getActivation().request.agentOptions, {
    agentport: { model: "codex-product", reasoningEffort: "low" },
  });

  const internal = harness({
    roles: { worker: { prompt: "r", channel: "user", model: "fast", reasoningEffort: "low" } },
  });
  const internalOut = await internal.tools
    .get("subagent")
    .execute({ role: "worker", prompt: "task" }, exec());
  assert.equal(internalOut.reasoningEffort, "low");
  assert.deepEqual(internal.getActivation().request.agentOptions, {
    provider: "provider-a",
    model: "model-a",
    reasoningEffort: "low",
  });
});

test("a caller model override must resolve to the role backend", async () => {
  const internalRole = harness({
    roles: { worker: { prompt: "r", channel: "user", model: "fast" } },
  });
  await assert.rejects(
    internalRole.tools
      .get("subagent")
      .execute({ role: "worker", prompt: "task", model: "remote-codex" }, exec()),
    /model alias "remote-codex" resolves to backend "agentport:codex", but role "worker" is "internal"/,
  );

  const externalRole = harness({
    childId: "ext-child",
    roles: { remote: { prompt: "r", model: "remote-codex", channel: "user" } },
  });
  await assert.rejects(
    externalRole.tools
      .get("subagent")
      .execute({ role: "remote", prompt: "task", model: "fast" }, exec()),
    /model alias "fast" resolves to backend "internal", but role "remote" is "agentport:codex"/,
  );
  const out = await externalRole.tools.get("subagent").execute(
    {
      role: "remote",
      prompt: "task",
      model: "remote-codex-alt",
    },
    exec(),
  );
  assert.equal(out.model, "codex-product-alt");
  assert.equal(out.reasoningEffort, "low");
  assert.deepEqual(externalRole.getActivation().request.agentOptions, {
    agentport: { model: "codex-product-alt", reasoningEffort: "low" },
  });
});

test("reports the resolved internal tuple and rejects an external defaultModel", async () => {
  const h = harness({
    defaultModel: "slow",
    roles: { worker: { prompt: "r", channel: "user", model: "fast" } },
  });
  const out = await h.tools.get("subagent").execute({ role: "worker", prompt: "task" }, exec());
  assert.equal(out.backend, "internal");
  assert.equal(out.model, "model-a");
  assert.equal(out.reasoningEffort, "high");

  const fallback = harness({
    defaultModel: "slow",
    roles: { plain: { prompt: "r", channel: "user" } },
  });
  const fallbackOut = await fallback.tools
    .get("subagent")
    .execute({ role: "plain", prompt: "task" }, exec());
  assert.equal(fallbackOut.backend, "internal");
  assert.equal(fallbackOut.model, "model-b");
  assert.equal("reasoningEffort" in fallbackOut, false);

  assert.throws(
    () => harness({ defaultModel: "remote-codex" }),
    /defaultModel "remote-codex" is external; defaultModel applies only to internal roles/,
  );
});

test("the spawn description lists each role with backend, model, and effort", () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      worker: { prompt: "r", channel: "user", model: "fast" },
      remote: { prompt: "r", model: "remote-codex", channel: "user" },
    },
  });
  const description = h.tools.get("subagent").description;
  assert.match(description, /worker — internal model-a, effort high/);
  assert.match(description, /remote — agentport:codex codex-product, effort high/);
  assert.match(description, /A role is the normal selection/);
  assert.match(
    description,
    /`model` overrides the role's alias and must resolve to the same backend/,
  );
  assert.doesNotMatch(
    h.tools.get("subagent").parameters.properties.model.description,
    /adapter model id/,
  );
});

test("renders the resolved dispatch facts in the result and cards", async () => {
  const h = harness({ childId: "ext-child" });
  const out = await h.tools.get("subagent").execute(
    {
      prompt: "task",
      model: "remote-codex",
      name: "gpt",
    },
    exec(),
  );
  const text = h.tools.get("subagent").output.render({}, out)[0].text;
  assert.match(text, /backend agentport:codex/);
  assert.match(text, /model codex-product/);
  assert.match(text, /effort high/);
  const meta = h.tools.get("subagent").output.presentationMeta({ model: "remote-codex" }, out);
  assert.equal(meta.backend, "agentport:codex");
  assert.equal(meta.model, "codex-product");
  assert.equal(meta.reasoningEffort, "high");
  const card = h.tools.get("subagent").presentResult({}, { content: [], isError: false, meta });
  assert.match(card.content[0].text, /backend: agentport:codex/);
  assert.match(card.content[0].text, /model: codex-product/);
  assert.match(card.content[0].text, /effort: high/);
});

test("accepts an allowed model override on an external role", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      reviewer: {
        prompt: "r",
        model: "remote-codex",
        channel: "user",
        allowedModels: ["remote-codex", "remote-codex-alt"],
      },
    },
  });
  const out = await h.tools.get("subagent").execute(
    {
      role: "reviewer",
      prompt: "task",
      model: "remote-codex-alt",
    },
    exec(),
  );
  assert.equal(out.external, true);
  assert.equal(out.backend, "agentport:codex");
  assert.equal(out.model, "codex-product-alt");
  assert.equal(out.reasoningEffort, "low");
  assert.deepEqual(h.getActivation().request.agentOptions, {
    agentport: { model: "codex-product-alt", reasoningEffort: "low" },
  });

  // The role's own default stays valid without an override.
  const fallback = await h.tools
    .get("subagent")
    .execute({ role: "reviewer", prompt: "task" }, exec());
  assert.equal(fallback.model, "codex-product");
});

test("accepts an allowed model override on an internal role", async () => {
  const h = harness({
    roles: {
      worker: { prompt: "r", channel: "user", model: "fast", allowedModels: ["fast", "slow"] },
    },
  });
  const out = await h.tools
    .get("subagent")
    .execute({ role: "worker", prompt: "task", model: "slow" }, exec());
  assert.equal(out.backend, "internal");
  assert.equal(out.model, "model-b");
  assert.deepEqual(h.getActivation().request.agentOptions, {
    provider: "provider-b",
    model: "model-b",
  });
});

test("rejects an override outside the role allowedModels list", async () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: "r",
        model: "remote-codex",
        channel: "user",
        allowedModels: ["remote-codex", "remote-codex-alt"],
      },
    },
  });
  await assert.rejects(
    h.tools.get("subagent").execute(
      {
        role: "reviewer",
        prompt: "task",
        model: "remote-codex-extra",
      },
      exec(),
    ),
    /model alias "remote-codex-extra" is not allowed for role "reviewer" \(allowed: remote-codex, remote-codex-alt\)/,
  );
});

test("validates allowedModels at load", () => {
  const role = (extra) => ({
    prompt: "r",
    channel: "user",
    model: "remote-codex",
    allowedModels: extra,
  });
  assert.throws(
    () => harness({ roles: { r: role([]) } }),
    /"allowedModels" must be a non-empty array/,
  );
  assert.throws(
    () => harness({ roles: { r: role("remote-codex") } }),
    /"allowedModels" must be a non-empty array/,
  );
  assert.throws(
    () => harness({ roles: { r: role(["remote-codex", ""]) } }),
    /"allowedModels" entries must be non-empty strings/,
  );
  assert.throws(
    () => harness({ roles: { r: role(["remote-codex", 3]) } }),
    /"allowedModels" entries must be non-empty strings/,
  );
  assert.throws(
    () => harness({ roles: { r: role(["remote-codex", " remote-codex "]) } }),
    /duplicate "allowedModels" alias "remote-codex"/,
  );
  assert.throws(
    () => harness({ roles: { r: role(["remote-codex", "not-configured"]) } }),
    /unknown model alias "not-configured"/,
  );
  assert.throws(
    () => harness({ roles: { r: role(["remote-codex", "fast"]) } }),
    /"allowedModels" alias "fast" resolves to backend "internal", but the role backend is "agentport:codex"/,
  );
  assert.throws(
    () =>
      harness({
        roles: {
          r: {
            prompt: "r",
            channel: "user",
            model: "remote-codex-alt",
            allowedModels: ["remote-codex"],
          },
        },
      }),
    /default model alias "remote-codex-alt" is not in "allowedModels" \(remote-codex\)/,
  );
  assert.throws(
    () => harness({ roles: { plain: { prompt: "r", channel: "user", allowedModels: ["fast"] } } }),
    /"allowedModels" requires a default "model" alias/,
  );
});

test("the spawn description lists allowed overrides and the review rule", () => {
  const h = harness({
    roles: {
      reviewer: {
        prompt: "r",
        model: "remote-codex",
        channel: "user",
        allowedModels: ["remote-codex", "remote-codex-alt"],
      },
      pinned: {
        prompt: "r",
        model: "remote-codex-alt",
        channel: "user",
        allowedModels: ["remote-codex-alt"],
      },
    },
  });
  const description = h.tools.get("subagent").description;
  assert.match(
    description,
    /reviewer — agentport:codex codex-product, effort high; overrides: remote-codex-alt/,
  );
  assert.match(
    description,
    /pinned — agentport:codex codex-product-alt, effort low; overrides: none/,
  );
  assert.match(
    description,
    /when the role declares `allowedModels`, the override must be one of its listed aliases/,
  );
  assert.match(description, /dispatch two independent reviews in parallel/);
  assert.match(h.tools.get("subagent").parameters.properties.model.description, /allowedModels/);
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
  await external.tools.get("subagent").execute({ prompt: "task", model: "remote-codex" }, exec());
  assert.equal(external.getActivation().provider, "agentport:codex");

  // providerPreference only gates the native family; an explicit external
  // backend is never overridden by the list.
  const explicit = harness({ childId: "ext-child", providerPreference: ["native"] });
  await explicit.tools.get("subagent").execute({ prompt: "task", model: "remote-codex" }, exec());
  assert.equal(explicit.getActivation().provider, "agentport:codex");
});

test("provider detection rejects an unregistered native provider", async () => {
  const h = harness({ registeredProviders: ["fork", "agentport:codex"] });
  await assert.rejects(
    h.tools.get("subagent").execute({ prompt: "task" }, exec()),
    /internal backend requires the "spawn" provider, but it is not registered/,
  );
});

test("native skills become skillFilter.allow and explicit skills override the role filter", async () => {
  const h = harness({
    roles: {
      worker: { prompt: "r", channel: "user", skillFilter: { deny: ["secret"] } },
    },
  });
  await h.tools.get("subagent").execute({ role: "worker", prompt: "task" }, exec());
  assert.deepEqual(h.getActivation().request.skillFilter, { deny: ["secret"] });

  await h.tools
    .get("subagent")
    .execute({ role: "worker", prompt: "task", skills: ["git-review"] }, exec());
  assert.deepEqual(h.getActivation().request.skillFilter, { allow: ["git-review"] });

  await h.tools.get("subagent").execute({ prompt: "task" }, exec());
  assert.equal("skillFilter" in h.getActivation().request, false);
});

test("an external child rejects per-call tools and skills", async () => {
  const h = harness({ childId: "ext-child" });
  await assert.rejects(
    h.tools
      .get("subagent")
      .execute({ prompt: "task", model: "remote-codex", skills: ["git-review"] }, exec()),
    /"skills" applies to native children only/,
  );
  // "tools" is not a parameter at all any more: an external CLI owns its own
  // tool face, so there is nothing for the caller to narrow.
  const schema = h.tools.get("subagent").parameters.properties;
  assert.equal("tools" in schema, false);
});

test("a role skillFilter stays out of the external envelope", async () => {
  const h = harness({
    childId: "ext-child",
    roles: {
      remote: {
        prompt: "r",
        model: "remote-codex",
        channel: "user",
        skillFilter: { allow: ["role-skill"] },
      },
    },
  });
  await h.tools.get("subagent").execute({ role: "remote", prompt: "task" }, exec());
  assert.equal("skills" in h.getActivation().request.agentOptions.agentport, false);
});

test("external images travel as prompt content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-image-"));
  try {
    const file = join(dir, "shot.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const h = harness({ childId: "ext-child" });
    await h.tools.get("subagent").execute(
      {
        prompt: "task",
        model: "remote-codex",
        images: [file],
      },
      exec(),
    );
    const activation = h.getActivation();
    assert.equal(activation.request.prompt.length, 2);
    assert.equal(activation.request.prompt[1].type, "image");
    assert.equal(activation.request.prompt[1].attachment.name, "shot.png");
    assert.deepEqual(
      h.getSavedImages().map((image) => image.mediaType),
      ["image/png"],
    );
    assert.equal(h.getSavedImages()[0].name, "shot.png");

    // Older hosts without the batch entry keep the per-image path.
    const fallback = harness({ childId: "ext-child", attachmentsBatch: false });
    await fallback.tools.get("subagent").execute(
      {
        prompt: "task",
        model: "remote-codex",
        images: [file],
      },
      exec(),
    );
    assert.equal(fallback.getActivation().request.prompt[1].type, "image");
    assert.equal(fallback.getSavedImages()[0].name, "shot.png");

    await assert.rejects(
      h.tools
        .get("subagent")
        .execute({ prompt: "task", model: "remote-codex", images: ["relative.png"] }, exec()),
      /is not absolute/,
    );
    await assert.rejects(
      h.tools
        .get("subagent")
        .execute(
          { prompt: "task", model: "remote-codex", images: [join(dir, "shot.txt")] },
          exec(),
        ),
      /unsupported image type/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external mode and native images fail loud instead of being dropped", async () => {
  const external = harness({ childId: "ext-child" });
  await assert.rejects(
    external.tools
      .get("subagent")
      .execute({ prompt: "task", model: "remote-codex", mode: "fork" }, exec()),
    /"mode" is native-only/,
  );

  const native = harness();
  await assert.rejects(
    native.tools.get("subagent").execute({ prompt: "task", images: ["/tmp/a.png"] }, exec()),
    /"images" is external-only/,
  );
  await assert.rejects(
    native.tools.get("subagent").execute({ prompt: "task", skills: [] }, exec()),
    /"skills" must be a non-empty array/,
  );
  await assert.rejects(
    native.tools.get("subagent").execute({ prompt: "task", images: [] }, exec()),
    /"images" must be a non-empty array/,
  );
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
  assert.deepEqual(tool.presentCall({ subagent_id: "child-1" }), {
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

// --- Work orders: the dispatch gate, the identity card, and order binding ---

const workOrder = (overrides = {}) => ({
  goal: "ship the order gate",
  acceptance: [
    {
      claim: "gate tests pass",
      verify: { kind: "command", spec: "node --test tests/spawn.test.mjs" },
    },
  ],
  writeSet: ["packages/kagari/"],
  risk: "normal",
  ...overrides,
});

function orderHarness(options = {}) {
  const base = mkdtempSync(join(tmpdir(), "kagari-orders-"));
  const h = harness({ orders: { required: true, base, ...(options.orders ?? {}) }, ...options });
  return {
    ...h,
    base,
    dispose: () => rmSync(base, { recursive: true, force: true }),
    store: () => createOrderStore({ sessionId: parent.id, base }),
  };
}

test("refuses a dispatch without a work order", async () => {
  const h = orderHarness();
  try {
    await assert.rejects(h.tools.get("subagent").execute({ prompt: "do work" }, exec()), {
      message: /every dispatch needs a work order/,
    });
    assert.equal(h.getActivation(), undefined);
  } finally {
    h.dispose();
  }
});

test("creates an inline order and puts the identity card in front of the prompt", async () => {
  const h = orderHarness();
  try {
    const out = await h.tools
      .get("subagent")
      .execute({ order: workOrder(), prompt: "do work" }, exec());
    assert.match(out.orderId, /^W-/);
    assert.equal(out.orderState, "working");
    const prompt = h.getActivation().request.prompt;
    assert.equal(prompt.length, 2);
    assert.match(prompt[0].text, /ORDER W-/);
    assert.match(prompt[0].text, /ship the order gate/);
    assert.match(prompt[0].text, /packages\/kagari\//);
    assert.deepEqual(prompt[1], { type: "text", text: "do work" });
    const stored = await h.store().get(out.orderId);
    assert.equal(stored.state, "working");
  } finally {
    h.dispose();
  }
});

test("dispatches an existing open order by id", async () => {
  const h = orderHarness();
  try {
    const created = await h.store().create(workOrder(), { parent: parent.id });
    const out = await h.tools.get("subagent").execute({ order_id: created.id }, exec());
    assert.equal(out.orderId, created.id);
    assert.equal(out.orderState, "working");
    assert.deepEqual(h.getActivation().request.prompt[1], {
      type: "text",
      text: "ship the order gate",
    });
  } finally {
    h.dispose();
  }
});

test("rejects an unknown or already dispatched order", async () => {
  const h = orderHarness();
  try {
    await assert.rejects(h.tools.get("subagent").execute({ order_id: "W-missing" }, exec()), {
      message: /not found in this session/,
    });
    const created = await h.store().create(workOrder(), { parent: parent.id });
    await h.store().transition(created.id, "working");
    await assert.rejects(h.tools.get("subagent").execute({ order_id: created.id }, exec()), {
      message: /only an open order can be dispatched/,
    });
  } finally {
    h.dispose();
  }
});

test("rejects an incomplete inline order before any child starts", async () => {
  const h = orderHarness();
  try {
    await assert.rejects(
      h.tools.get("subagent").execute({ order: workOrder({ acceptance: [] }) }, exec()),
      { message: /invalid order/ },
    );
    assert.equal(h.getActivation(), undefined);
  } finally {
    h.dispose();
  }
});

test("refuses both order and order_id in one call", async () => {
  const h = orderHarness();
  try {
    await assert.rejects(
      h.tools.get("subagent").execute({ order: workOrder(), order_id: "W-1" }, exec()),
      { message: /not both/ },
    );
  } finally {
    h.dispose();
  }
});

test("creates a Team task in the same call and records it on the order", async () => {
  const h = orderHarness({ teamTask: { status: "pending" } });
  try {
    const out = await h.tools.get("subagent").execute(
      {
        order: workOrder(),
        task: { subject: "ship it", description: "one unit" },
        prompt: "go",
      },
      exec(),
    );
    const created = h.getTeamUpdates().find((entry) => entry.request.action === "create");
    assert.equal(created.request.subject, "ship it");
    const reloaded = await h.store().get(out.orderId);
    assert.equal(reloaded.taskId, "task-new");
  } finally {
    h.dispose();
  }
});

test("records a bound task on an order dispatched by id", async () => {
  const h = orderHarness({ teamTask: { status: "pending" } });
  try {
    const created = await h.store().create(workOrder(), { parent: parent.id });
    const out = await h.tools
      .get("subagent")
      .execute({ order_id: created.id, task_id: "task-1" }, exec());
    const reloaded = await h.store().get(out.orderId);
    assert.equal(reloaded.taskId, "task-1");
  } finally {
    h.dispose();
  }
});

test("a failed dispatch leaves neither a created task nor an order behind", async () => {
  const h = orderHarness({ teamTask: { status: "pending" }, startFails: true });
  try {
    await assert.rejects(
      h.tools
        .get("subagent")
        .execute({ order: workOrder(), task: { subject: "ship it" }, prompt: "go" }, exec()),
      /provider refused/,
    );
    const updates = h.getTeamUpdates();
    assert.equal(updates[0].request.action, "create");
    const deletion = updates.find((entry) => entry.request.action === "delete");
    assert.ok(deletion, "the created task is deleted on rollback");
    const orders = await h.store().list();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].state, "aborted");
  } finally {
    h.dispose();
  }
});
