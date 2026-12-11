import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply as applyToolGate } from "../lib/plugins/tool-gate/index.js";
import { apply as applyToolDefer } from "../lib/plugins/tool-gate/defer.js";
import { apply as applyAdmission } from "../lib/plugins/admission/index.js";
import { apply as applyInteractive } from "../lib/plugins/interactive/index.js";
import { apply as applySkillIndex } from "../lib/plugins/skill-index/index.js";
import { isToolActivated } from "../lib/plugins/lib/tool-gate-state.js";
import { clearAgentTier, markAgentTier } from "../lib/plugins/lib/tier.js";

function makeHarness({ globalTools = [], teamEnabled = false, cwd = process.cwd() } = {}) {
  const registered = new Map();
  const listeners = new Map();
  const provided = new Map();

  const ctx = {
    provide(name, value) {
      provided.set(name, value);
    },
    get(name) {
      if (name === "agentTeams") return { isEnabled: () => teamEnabled };
      if (name === "workingDirectory") return { ensure: async () => cwd };
      return provided.get(name);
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
    agents: { list: () => [] },
    tools: {
      definitions() {
        return globalTools.map((name) => ({ name }));
      },
      register(def, options = {}) {
        registered.set(def.name, { def, options });
        return () => registered.delete(def.name);
      },
    },
  };

  function makeAgent(id, header = {}) {
    const denied = new Set();
    const agent = {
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
    };
    return { agent, denied };
  }

  async function emit(event, payload) {
    const list = listeners.get(event) ?? [];
    for (const fn of list) {
      await fn(payload, async () => ({ kind: "enter", messages: [] }));
    }
  }

  return { ctx, registered, provided, makeAgent, emit };
}

test("tool-gate restricts deferred host/MCP tools and activates groups monotonically via tool_search", async () => {
  const h = makeHarness({
    globalTools: [
      "read",
      "bash",
      "exa_search",
      "exa_fetch",
      "session_recall",
      "create_worktree",
      "mcp__playwright__navigate",
      "mcp__playwright__click",
      "mcp__siyuan__search",
    ],
  });

  applyToolGate(h.ctx);
  const { agent, denied } = h.makeAgent("root-1");
  await h.emit("agent/created", { agent, source: "user" });

  // Core tools stay unrestricted; deferred & MCP tools start restricted.
  assert.equal(denied.has("read"), false);
  assert.equal(denied.has("bash"), false);
  assert.equal(denied.has("exa_search"), true);
  assert.equal(denied.has("session_recall"), true);
  assert.equal(denied.has("mcp__playwright__navigate"), true);
  assert.equal(denied.has("mcp__playwright__click"), true);
  assert.equal(denied.has("mcp__siyuan__search"), true);

  const searchTool = h.registered.get("tool_search").def;
  assert.equal(searchTool.isConcurrencySafe(), true);

  // Query "*" lists groups without activating anything.
  const listed = await searchTool.execute({ query: "*" }, { agent });
  assert.deepEqual(listed.activated, []);
  assert.ok(listed.groups.some((g) => g.id === "mcp:playwright" && !g.active));
  assert.ok(listed.groups.some((g) => g.id === "mcp:siyuan" && !g.active));
  assert.equal(denied.has("mcp__playwright__navigate"), true);

  // Activate mcp:playwright — releases both playwright tools, keeps siyuan deferred.
  const res = await searchTool.execute({ query: "mcp:playwright" }, { agent });
  assert.deepEqual(res.activated, ["mcp__playwright__click", "mcp__playwright__navigate"]);
  assert.equal(denied.has("mcp__playwright__navigate"), false);
  assert.equal(denied.has("mcp__playwright__click"), false);
  assert.equal(denied.has("mcp__siyuan__search"), true);

  // Second call reports alreadyActive (monotonic).
  const again = await searchTool.execute({ query: "mcp:playwright" }, { agent });
  assert.deepEqual(again.activated, []);
  assert.deepEqual(again.alreadyActive, ["mcp__playwright__click", "mcp__playwright__navigate"]);

  // Activate pty unlocks job_spawn via shared WeakMap state.
  assert.equal(isToolActivated(agent, "job_spawn"), false);
  await searchTool.execute({ query: "pty" }, { agent });
  assert.equal(isToolActivated(agent, "job_spawn"), true);
});

test("kagari-tool-defer records preset-scoped tools restricted via agent.ctx.tools.restrict and activated by tool_search", async () => {
  const h = makeHarness();
  applyToolGate(h.ctx);

  let deferredFacade;
  applyToolDefer({
    kagariToolGate: h.provided.get("kagariToolGate"),
    provide(name, value) {
      if (name === "tools") deferredFacade = value;
    },
  });
  assert.ok(deferredFacade);

  // Simulate official preset plugins registering inside `deferred-tools`.
  deferredFacade.register({
    name: "schedule_create",
    description: "stub",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: () => [] },
    execute: async () => "ok",
  });
  deferredFacade.register({
    name: "workflow",
    description: "stub",
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: () => [] },
    execute: async () => "ok",
  });

  const { agent, denied } = h.makeAgent("root-2");
  await h.emit("agent/created", { agent, source: "user" });

  assert.equal(h.registered.get("schedule_create").options.when, undefined);
  assert.equal(h.registered.get("workflow").options.when, undefined);
  assert.equal(denied.has("schedule_create"), true);
  assert.equal(denied.has("workflow"), true);

  const searchTool = h.registered.get("tool_search").def;
  const res = await searchTool.execute({ query: "schedule" }, { agent });
  assert.deepEqual(res.activated, ["schedule_create"]);
  assert.equal(denied.has("schedule_create"), false);
  assert.equal(denied.has("workflow"), true);
});

test("tool-gate auto-activates team_task_* for leads and lsp when workspace has source files", async () => {
  const tsDir = mkdtempSync(join(tmpdir(), "kagari-lsp-ts-"));
  const mdDir = mkdtempSync(join(tmpdir(), "kagari-lsp-md-"));
  try {
    writeFileSync(join(tsDir, "app.ts"), "export const x = 1;\n");
    writeFileSync(join(mdDir, "notes.md"), "# Notes\n");

    const hTs = makeHarness({
      globalTools: ["team_task_create", "team_task_list", "lsp"],
      teamEnabled: true,
      cwd: tsDir,
    });
    applyToolGate(hTs.ctx);

    const { agent: rootAgent, denied: rootDenied } = hTs.makeAgent("root-ts");
    const { agent: workerAgent, denied: workerDenied } = hTs.makeAgent("worker-ts", {
      parentSession: "root-ts",
      delegationDepth: 2,
    });

    await hTs.emit("agent/created", { agent: rootAgent, source: "user" });
    await hTs.emit("agent/created", { agent: workerAgent, source: "user" });

    // Step-1 readiness: serial agent/created already synced team_task_* and lsp before step 1 resolve().
    assert.equal(rootDenied.has("team_task_create"), false);
    assert.equal(rootDenied.has("lsp"), false);
    assert.equal(workerDenied.has("team_task_create"), true);
    assert.equal(workerDenied.has("lsp"), false);
    assert.equal(isToolActivated(rootAgent, "job_spawn"), false);

    // Markdown-only workspace keeps lsp deferred until explicitly searched.
    const hMd = makeHarness({ globalTools: ["lsp"], teamEnabled: false, cwd: mdDir });
    applyToolGate(hMd.ctx);
    const { agent: mdAgent, denied: mdDenied } = hMd.makeAgent("root-md");
    await hMd.emit("agent/created", { agent: mdAgent, source: "user" });
    assert.equal(mdDenied.has("lsp"), true);
  } finally {
    rmSync(tsDir, { recursive: true, force: true });
    rmSync(mdDir, { recursive: true, force: true });
  }
});

test("tool-gate restricts late-registered MCP tools on tools/change and trims L2 worker surface", async () => {
  const globalTools = ["read", "goal", "exa_search"];
  const h = makeHarness({ globalTools });
  applyToolGate(h.ctx);

  const { agent: rootAgent, denied: rootDenied } = h.makeAgent("root-late");
  const { agent: workerAgent, denied: workerDenied } = h.makeAgent("worker-late", {
    parentSession: "root-late",
    delegationDepth: 2,
  });

  await h.emit("agent/created", { agent: rootAgent, source: "user" });
  await h.emit("agent/created", { agent: workerAgent, source: "user" });

  // Root keeps goal; L2 worker restricts goal and hides root-only groups from tool_search.
  assert.equal(rootDenied.has("goal"), false);
  assert.equal(workerDenied.has("goal"), true);

  const searchTool = h.registered.get("tool_search").def;
  const workerList = await searchTool.execute({ query: "*" }, { agent: workerAgent });
  assert.equal(
    workerList.groups.some((g) => g.id === "schedule" || g.id === "workflow" || g.id === "recall"),
    false,
  );

  // Late MCP server finishes handshake AFTER agent/created -> tools/change must restrict it.
  globalTools.push(
    "mcp__siyuan__search",
    "mcp__playwright__click",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  );
  await h.emit("tools/change", {});
  assert.equal(rootDenied.has("mcp__siyuan__search"), true);
  assert.equal(rootDenied.has("mcp__playwright__click"), true);
  assert.equal(rootDenied.has("list_mcp_resources"), true);
  assert.equal(rootDenied.has("list_mcp_resource_templates"), true);
  assert.equal(rootDenied.has("read_mcp_resource"), true);

  // Activating mcp:resources unlocks all three MCP resource tools together.
  await searchTool.execute({ query: "mcp:resources" }, { agent: rootAgent });
  assert.equal(rootDenied.has("list_mcp_resources"), false);
  assert.equal(rootDenied.has("list_mcp_resource_templates"), false);
  assert.equal(rootDenied.has("read_mcp_resource"), false);

  // Activate mcp:playwright, then simulate a new tool arriving on that already-active server.
  await searchTool.execute({ query: "mcp:playwright" }, { agent: rootAgent });
  assert.equal(rootDenied.has("mcp__playwright__click"), false);
  globalTools.push("mcp__playwright__screenshot");
  await h.emit("tools/change", {});
  assert.equal(rootDenied.has("mcp__playwright__screenshot"), false);
  assert.equal(rootDenied.has("mcp__siyuan__search"), true);

  // Disposed agent stops receiving new restrictions.
  await h.emit("agent/disposed", { agent: workerAgent });
  globalTools.push("mcp__late__op");
  await h.emit("tools/change", {});
  assert.equal(rootDenied.has("mcp__late__op"), true);
  assert.equal(workerDenied.has("mcp__late__op"), false);
});

test("tool-gate trims dsh-mnemon surface on main dialogue while preserving idle/skill review and mnemon-* subagents", async () => {
  const h = makeHarness({
    globalTools: [
      "read",
      "mnemon_recall",
      "kanon_search",
      "mnemon_view_action",
      "mnemon_remember",
      "mnemon_runtime_memory",
      "mnemon_subagent_result",
      "mnemon_view_route",
      "mnemon_related",
      "mnemon_memory_bodies",
      "mnemon_status",
      "mnemon_link",
      "mnemon_forget",
      "mnemon_memory_body_create",
      "mnemon_memory_body_update",
      "mnemon_memory_body_merge",
    ],
  });
  applyToolGate(h.ctx);
  const { agent, denied } = h.makeAgent("root-mem");
  await h.emit("agent/created", { agent, source: "user" });

  // Core read tools + review admission / idle-review prerequisite tools stay visible on parent.
  assert.equal(denied.has("mnemon_recall"), false);
  assert.equal(denied.has("kanon_search"), false);
  assert.equal(denied.has("mnemon_runtime_memory"), false);
  assert.equal(denied.has("mnemon_subagent_result"), false);

  // Explicit memory-space write tools start deferred in tool_search("memory").
  assert.equal(denied.has("mnemon_view_action"), true);
  assert.equal(denied.has("mnemon_remember"), true);

  // Redundant/management tools stay hidden from main dialogue and absent from tool_search catalog.
  assert.equal(denied.has("mnemon_view_route"), true);
  assert.equal(denied.has("mnemon_memory_body_create"), true);
  assert.equal(denied.has("mnemon_status"), true);

  const searchTool = h.registered.get("tool_search").def;
  const listed = await searchTool.execute({ query: "*" }, { agent });
  const memGroup = listed.groups.find((g) => g.id === "memory");
  assert.ok(memGroup);
  assert.deepEqual(memGroup.tools, ["mnemon_view_action", "mnemon_remember"]);

  // Activating `memory` unlocks only the explicit write tools; redundant tools stay hidden.
  const act = await searchTool.execute({ query: "memory" }, { agent });
  assert.deepEqual(act.activated, ["mnemon_view_action", "mnemon_remember"]);
  assert.equal(denied.has("mnemon_remember"), false);
  assert.equal(denied.has("mnemon_memory_body_create"), true);
  assert.equal(denied.has("mnemon_view_route"), true);

  // Mnemon-managed background subagents (skill review, idle review, standalone tasks) hide only tool_search
  // and keep all mnemon/host tools unrestricted.
  const { agent: skillChild, denied: skillDenied } = h.makeAgent(
    "mnemon-run-v1-00000000-0000-4000-8000-000000000001",
    { parentSession: "root-mem", delegationDepth: 1 },
  );
  const { agent: reviewChild, denied: reviewDenied } = h.makeAgent("child-of-owner", {
    parentSession: "mnemon-review-owner-v1-00000000-0000-4000-8000-000000000002",
    delegationDepth: 1,
  });
  await h.emit("agent/created", { agent: skillChild, source: "subagent" });
  await h.emit("agent/created", { agent: reviewChild, source: "subagent" });
  assert.deepEqual([...skillDenied], ["tool_search"]);
  assert.deepEqual([...reviewDenied], ["tool_search"]);
});

test("job_bypass, job_input, and skill_index wire restrict-based gating and concurrency flags", async () => {
  const registered = new Map();
  const listeners = new Map();
  const baseCtx = {
    provide: () => {},
    get: () => undefined,
    effect: (run) => {
      const d = run();
      return typeof d === "function" ? d : () => {};
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    jobs: {
      start: () => "j1",
      wait: async () => ({ status: "completed" }),
      events: { subscribe: () => () => {} },
    },
    shell: {
      resolve: (x) => x,
      execute: async () => ({ done: Promise.resolve(), status: "done" }),
    },
    shellEnv: { collect: () => ({}) },
    workingDirectory: { ensure: async () => process.cwd() },
    subprocess: {},
    skills: { snapshot: async () => ({ skills: [], complete: true }) },
    tools: {
      register(def, options = {}) {
        registered.set(def.name, { def, options });
        return () => {};
      },
    },
  };

  applyAdmission(baseCtx);
  applyInteractive(baseCtx);
  applySkillIndex(baseCtx);

  const denied = new Set();
  const agent = {
    id: "a1",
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
  for (const fn of listeners.get("agent/created") ?? []) {
    await fn({ agent, source: "user" });
  }
  assert.equal(registered.get("job_bypass").options.when, undefined);
  assert.equal(registered.get("job_input").options.when, undefined);
  assert.equal(registered.get("job_spawn").options.when, undefined);
  assert.equal(denied.has("job_bypass"), true);
  assert.equal(denied.has("job_input"), true);
  // Without kagari-tool-gate mounted, job_spawn defaults to enabled.
  assert.equal(denied.has("job_spawn"), false);
  assert.equal(registered.get("skill_index").def.isConcurrencySafe(), true);
});

test("tool-gate grants team_task_* to explicit L1 coordinators while restricting goal, and enables Team on resumed L0 roots", async () => {
  let teamOn = false;
  const h = makeHarness({
    globalTools: ["read", "goal", "team_task_create", "team_task_list"],
    teamEnabled: false,
  });
  // Override agentTeams mock to support setEnabled auto-enable on resumed L0 root.
  const origGet = h.ctx.get;
  h.ctx.get = (name) => {
    if (name === "agentTeams") {
      return {
        isEnabled: () => teamOn,
        setEnabled: async (_agent, enabled) => {
          teamOn = enabled;
        },
      };
    }
    return origGet(name);
  };
  applyToolGate(h.ctx);

  const { agent: rootAgent, denied: rootDenied } = h.makeAgent("resumed-root");
  const { agent: coordAgent, denied: coordDenied } = h.makeAgent("coord-l1", {
    parentSession: "resumed-root",
    delegationDepth: 1,
  });
  const { agent: workerAgent, denied: workerDenied } = h.makeAgent("worker-l2", {
    parentSession: "coord-l1",
    delegationDepth: 2,
  });

  markAgentTier("coord-l1", "coordinator");
  markAgentTier("worker-l2", "worker");
  try {
    await h.emit("agent/created", { agent: rootAgent, source: "resume" });
    await h.emit("agent/created", { agent: coordAgent, source: "subagent" });
    await h.emit("agent/created", { agent: workerAgent, source: "subagent" });

    assert.equal(teamOn, true, "resumed L0 root automatically enables Agent Teams");
    assert.equal(rootDenied.has("team_task_create"), false);
    assert.equal(rootDenied.has("goal"), false);

    // L1 Coordinator gets Team tools, restricts root-only `goal`.
    assert.equal(coordDenied.has("team_task_create"), false);
    assert.equal(coordDenied.has("team_task_list"), false);
    assert.equal(coordDenied.has("goal"), true);

    // L2 Worker restricts both Team tools and `goal`.
    assert.equal(workerDenied.has("team_task_create"), true);
    assert.equal(workerDenied.has("goal"), true);
  } finally {
    clearAgentTier("coord-l1");
    clearAgentTier("worker-l2");
  }
});

test("tool-gate does not recurse when tools.restrict() synchronously emits tools/change and ignores non-preset agents", async () => {
  const globalTools = [
    "read",
    "bash",
    "exa_search",
    "exa_fetch",
    "session_recall",
    "mcp__playwright__click",
  ];
  const listeners = new Map();
  const registered = new Map();
  const liveAgents = [];

  function emitSync(event, payload) {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  }

  function makeLiveAgent(id) {
    const activeRestrictions = [];
    let restrictCalls = 0;
    const agent = {
      id,
      session: { header: {} },
      ctx: {
        tools: {
          restrict({ deny = [] }) {
            restrictCalls += 1;
            const entry = new Set(deny);
            activeRestrictions.push(entry);
            // Match real DSH ToolsService.restrict(): emit tools/change synchronously BEFORE returning dispose.
            emitSync("tools/change", {});
            return () => {
              const idx = activeRestrictions.indexOf(entry);
              if (idx !== -1) activeRestrictions.splice(idx, 1);
              emitSync("tools/change", {});
            };
          },
        },
      },
    };
    liveAgents.push(agent);
    return {
      agent,
      isDenied: (name) => activeRestrictions.some((set) => set.has(name)),
      getRestrictCalls: () => restrictCalls,
      getRestrictionCount: () => activeRestrictions.length,
    };
  }

  const ctx = {
    provide: () => {},
    get: () => undefined,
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
    agents: { list: () => [...liveAgents] },
    tools: {
      definitions: () => globalTools.map((name) => ({ name })),
      register(def, options = {}) {
        registered.set(def.name, { def, options });
        return () => registered.delete(def.name);
      },
    },
  };

  // Pre-existing non-preset (e.g. standard) agent already live before kagari mounts.
  const standardBefore = makeLiveAgent("standard-before");
  applyToolGate(ctx);
  assert.equal(
    standardBefore.getRestrictCalls(),
    0,
    "must not restrict pre-existing non-preset agents on mount",
  );

  // Kagari agent created via scoped agent/created.
  const kagari = makeLiveAgent("kagari-1");
  for (const fn of listeners.get("agent/created") ?? []) {
    await fn({ agent: kagari.agent, source: "user" });
  }

  // 4 deferred global tools + preset-deferred `job_spawn` -> exactly 5 restrict() calls, zero recursion!
  assert.equal(kagari.getRestrictCalls(), 5);
  assert.equal(kagari.getRestrictionCount(), 5);
  assert.equal(kagari.isDenied("exa_search"), true);
  assert.equal(kagari.isDenied("mcp__playwright__click"), true);
  assert.equal(kagari.isDenied("job_spawn"), true);
  assert.equal(kagari.isDenied("read"), false);

  // Another non-preset agent created later triggers a global tools/change event; must stay untouched.
  const standardAfter = makeLiveAgent("standard-after");
  emitSync("tools/change", {});
  assert.equal(standardBefore.getRestrictCalls(), 0);
  assert.equal(standardAfter.getRestrictCalls(), 0);
  assert.equal(kagari.getRestrictCalls(), 5);

  // tool_search cleanly lifts the single restriction (no leaked duplicate restrictions left behind!).
  const searchTool = registered.get("tool_search").def;
  const res = await searchTool.execute({ query: "mcp:playwright" }, { agent: kagari.agent });
  assert.deepEqual(res.activated, ["mcp__playwright__click"]);
  assert.equal(kagari.isDenied("mcp__playwright__click"), false);
  assert.equal(kagari.getRestrictionCount(), 4);

  // Late MCP tool registered later still gets restricted once on tracked kagari agent only.
  globalTools.push("mcp__siyuan__search");
  emitSync("tools/change", {});
  assert.equal(kagari.isDenied("mcp__siyuan__search"), true);
  assert.equal(kagari.getRestrictCalls(), 6);
  assert.equal(standardBefore.getRestrictCalls(), 0);
  assert.equal(standardAfter.getRestrictCalls(), 0);
});

test("tool-gate supports 0.2.3 getAll() tool listing and enter_worktree/exit_worktree in git group", async () => {
  const globalTools = ["read", "enter_worktree", "exit_worktree"];
  const listeners = new Map();
  const registered = new Map();
  const ctx = {
    provide: () => {},
    get: () => undefined,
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
    agents: { list: () => [] },
    tools: {
      // Simulate DSH 0.2.3+ ToolsService which exposes getAll() without definitions().
      getAll: () => globalTools.map((name) => ({ name })),
      register(def, options = {}) {
        registered.set(def.name, { def, options });
        return () => registered.delete(def.name);
      },
    },
  };

  applyToolGate(ctx);
  const denied = new Set();
  const agent = {
    id: "root-023",
    session: { header: {} },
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
  for (const fn of listeners.get("agent/created") ?? []) {
    await fn({ agent, source: "user" });
  }

  assert.equal(denied.has("read"), false);
  assert.equal(denied.has("enter_worktree"), true);
  assert.equal(denied.has("exit_worktree"), true);

  const searchTool = registered.get("tool_search").def;
  const res = await searchTool.execute({ query: "git" }, { agent });
  assert.deepEqual(res.activated, ["enter_worktree", "exit_worktree"]);
  assert.equal(denied.has("enter_worktree"), false);
  assert.equal(denied.has("exit_worktree"), false);
});

test("tool_search hides from mnemon-managed review subagents and sidecar:inspector mirrors parent L0 gate for KV-Cache parity", async () => {
  const { markReviewChild, clearReviewChild } =
    await import("../lib/plugins/lib/review-children.js");
  const agentsMap = new Map();
  const h = makeHarness({
    globalTools: ["read", "team_task_list", "session_recall", "exa_search"],
    teamEnabled: true,
  });
  h.ctx.agents = {
    get: (id) => agentsMap.get(id),
    list: () => agentsMap.values(),
  };

  applyToolGate(h.ctx);
  const searchEntry = h.registered.get("tool_search");
  assert.equal(searchEntry.options?.when, undefined);

  // 1. Mnemon-managed agent restricts `tool_search` on agent/created (no `{ when }` predicate).
  const mnemon = h.makeAgent("mnemon-review-1", { id: "mnemon-review-1", origin: "mnemon" });
  await h.emit("agent/created", { agent: mnemon.agent, source: "subagent" });
  assert.equal(mnemon.denied.has("tool_search"), true);

  // 2. Root L0 activates team_task_list (auto) and session_recall (via tool_search).
  const root = h.makeAgent("root-kv", { id: "root-kv" });
  agentsMap.set("root-kv", root.agent);
  await h.emit("agent/created", { agent: root.agent, source: "user" });
  await searchEntry.def.execute({ query: "recall" }, { agent: root.agent });
  assert.equal(root.denied.has("tool_search"), false);
  assert.equal(root.denied.has("team_task_list"), false);
  assert.equal(root.denied.has("session_recall"), false);
  assert.equal(root.denied.has("exa_search"), true);

  // 3. Inspector Sidecar forked from root-kv inherits the exact same visible/denied tool set.
  markReviewChild("inspector-1", "pause");
  try {
    const inspector = h.makeAgent("inspector-1", {
      id: "inspector-1",
      origin: "subagent",
      parentSession: "root-kv",
    });
    agentsMap.set("inspector-1", inspector.agent);
    await h.emit("agent/created", { agent: inspector.agent, source: "subagent" });
    assert.equal(inspector.denied.has("team_task_list"), false);
    assert.equal(inspector.denied.has("session_recall"), false);
    assert.equal(inspector.denied.has("exa_search"), true);
  } finally {
    clearReviewChild("inspector-1");
  }
});

test("tool-gate revokes prior subagent restriction and activates team tools when a child is upgraded to coordinator", async () => {
  const h = makeHarness({
    globalTools: ["read", "goal", "subagent", "team_task_create", "team_task_list"],
    teamEnabled: true,
  });
  applyToolGate(h.ctx);

  const { agent, denied } = h.makeAgent("upgraded-coord", {
    parentSession: "root-1",
    delegationDepth: 1,
  });
  try {
    // Initially created without tier mark -> treated as worker -> subagent & team_task_* restricted.
    await h.emit("agent/created", { agent, source: "subagent" });
    assert.equal(denied.has("subagent"), true);
    assert.equal(denied.has("team_task_create"), true);
    assert.equal(denied.has("goal"), true);

    // Upgrade to coordinator via markAgentTier -> tool-gate immediately reconciles and lifts restrictions.
    markAgentTier("upgraded-coord", "coordinator");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(denied.has("subagent"), false, "subagent deny disposer must be revoked");
    assert.equal(denied.has("team_task_create"), false, "team_task_* must auto-activate");
    assert.equal(denied.has("team_task_list"), false);
    assert.equal(denied.has("goal"), true, "root-only goal stays restricted on L1 coordinator");
  } finally {
    clearAgentTier("upgraded-coord");
  }
});

test("tool-gate re-syncs auto-activations on tools/post-execute so newly written source files unlock lsp before the next step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-lsp-postexec-"));
  try {
    writeFileSync(join(dir, "notes.md"), "# Empty project\n");
    const h = makeHarness({ globalTools: ["read", "write", "lsp"], cwd: dir });
    const postHandlers = [];
    const rawOn = h.ctx.on;
    h.ctx.on = (event, fn) => {
      if (event === "tools/post-execute") postHandlers.push(fn);
      return rawOn(event, fn);
    };
    applyToolGate(h.ctx);

    const { agent, denied } = h.makeAgent("root-postexec");
    await h.emit("agent/created", { agent, source: "user" });
    assert.equal(denied.has("lsp"), true, "markdown-only dir keeps lsp deferred initially");

    // Write a .ts file during step 1, then fire tools/post-execute for `write`.
    writeFileSync(join(dir, "main.ts"), "export const n = 1;\n");
    // Error result skips rescan.
    for (const fn of postHandlers) {
      await fn({ name: "write", agent }, { isError: true }, async () => ({ kind: "accept" }));
    }
    assert.equal(denied.has("lsp"), true);

    // Successful `write` triggers rescan (invalidating negative cache) -> lsp unlocked before step 2!
    for (const fn of postHandlers) {
      await fn({ name: "write", agent }, { isError: false }, async () => ({ kind: "accept" }));
    }
    assert.equal(denied.has("lsp"), false, "lsp must unlock immediately on write post-execute");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool-gate clears trackedAgents and lspScanCache on plugin disposal and bounds lspScanCache", async () => {
  const globalTools = ["read", "lsp", "exa_search"];
  const disposers = [];
  const listeners = new Map();
  let currentCwd = "";
  let ensureCount = 0;

  const ctx = {
    provide() {},
    get(name) {
      if (name === "workingDirectory") {
        return {
          ensure: async () => {
            ensureCount += 1;
            return currentCwd;
          },
        };
      }
      return undefined;
    },
    effect(run) {
      const dispose = run();
      if (typeof dispose === "function") disposers.push(dispose);
      return dispose ?? (() => {});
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
    agents: { list: () => [] },
    tools: {
      definitions: () => globalTools.map((name) => ({ name })),
      register: () => () => {},
    },
  };

  applyToolGate(ctx);

  // Exercise >256 distinct workspaces to confirm bounded LRU cache does not throw or leak.
  const baseDir = mkdtempSync(join(tmpdir(), "kagari-lsp-lru-"));
  try {
    currentCwd = baseDir;
    const denied = new Set();
    const agent = {
      id: "lru-agent",
      session: { header: {} },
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
    for (const fn of listeners.get("agent/created") ?? []) {
      await fn({ agent, source: "user" });
    }
    for (let i = 0; i < 260; i += 1) {
      currentCwd = join(baseDir, `nonexistent-${i}`);
      for (const fn of listeners.get("agent/pre-step") ?? []) {
        await fn({ agent }, async () => ({ kind: "enter" }));
      }
    }
    assert.ok(ensureCount >= 260);

    // Dispose all plugin effects -> clears trackedAgents and unsubscribes listeners.
    for (const dispose of disposers) dispose();
    globalTools.push("mcp__after_dispose__op");
    for (const fn of listeners.get("tools/change") ?? []) {
      await fn({});
    }
    assert.equal(denied.has("mcp__after_dispose__op"), false);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("tool-gate restricts deferred and tier-gated tools under a PTC root where getAll() only lists run_code", async () => {
  const h = makeHarness({ globalTools: ["run_code"] });
  h.ctx.tools.getAll = () => [{ name: "run_code" }];
  delete h.ctx.tools.definitions;

  applyToolGate(h.ctx);

  const { agent: rootAgent, denied: rootDenied } = h.makeAgent("ptc-root");
  const { agent: workerAgent, denied: workerDenied } = h.makeAgent("ptc-worker", {
    parentSession: "ptc-root",
    delegationDepth: 2,
  });

  await h.emit("agent/created", { agent: rootAgent, source: "user" });
  await h.emit("agent/created", { agent: workerAgent, source: "subagent" });

  // Reserved PTC entry must never be passed to restrict({ deny }).
  assert.equal(rootDenied.has("run_code"), false);
  assert.equal(workerDenied.has("run_code"), false);

  // Known deferred & hidden tools are still restricted even when getAll() only reports run_code.
  assert.equal(rootDenied.has("exa_search"), true);
  assert.equal(rootDenied.has("mnemon_remember"), true);
  assert.equal(rootDenied.has("mnemon_view_route"), true);
  assert.equal(rootDenied.has("job_spawn"), true);
  assert.equal(workerDenied.has("goal"), true);
  assert.equal(workerDenied.has("subagent"), true);

  // tool_search still lists and activates deferred groups under PTC.
  const searchTool = h.registered.get("tool_search").def;
  const res = await searchTool.execute({ query: "memory" }, { agent: rootAgent });
  assert.deepEqual(res.activated, ["mnemon_view_action", "mnemon_remember"]);
  assert.equal(rootDenied.has("mnemon_remember"), false);
});
