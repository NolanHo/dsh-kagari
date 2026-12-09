import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadPreset } from "../lib/preset.js";
import { loadRoles } from "../lib/plugins/spawn/roles.js";

/** Directories under `presets/kagari/roles/`, sorted. */
const ROLES_DIR = new URL("../presets/kagari/roles/", import.meta.url);

/**
 * The shipped registry, loaded the way the plugin loads it.
 *
 * The composition ships a preset-relative `rolesRoot` (`roles`), which `roles.js`
 * resolves against the preset root of whatever checkout the preset lives in. The
 * role text now ships inside that checkout, so no sibling repository has to be
 * present; the environment is cleared here so a developer's `KAGARI_ROLES_ROOT`
 * cannot silently substitute another tree for the one under test.
 */
function shippedRoles() {
  const saved = process.env.KAGARI_ROLES_ROOT;
  delete process.env.KAGARI_ROLES_ROOT;
  try {
    const preset = loadPreset();
    const spawn = preset.plugins.find((row) => row.id === "kagari-spawn");
    const roles = loadRoles(spawn.config.roles, { root: spawn.config.rolesRoot });
    return { preset, spawn, roles };
  } finally {
    if (saved !== undefined) process.env.KAGARI_ROLES_ROOT = saved;
  }
}

test("loads the shipped role registry from the bundle", () => {
  const { spawn, roles } = shippedRoles();
  assert.equal(spawn.config.rolesRoot, "roles", "role text ships inside the preset");
  assert.equal(roles.size, 9);
  for (const role of roles.values()) assert.ok(role.prompt.length > 0, role.id);
  const reviewer = roles.get("reviewer");
  assert.equal(reviewer.channel, "appendSystem");
  assert.equal(roles.has("reviewer_claude"), false);
  assert.match(reviewer.description, /契约与正确性/);

  const consult = roles.get("consult");
  assert.equal(consult.channel, "appendSystem");
  assert.equal(consult.allowedModels, undefined);
  assert.match(consult.description, /专家顾问/);
  assert.match(consult.prompt, /只读/);
  assert.match(consult.prompt, /证据/);

  assert.throws(
    () =>
      loadRoles(
        { bad: { source: "missing", provider: "p", model: "m" } },
        { root: "/nonexistent-root" },
      ),
    /cannot read source/,
  );
});

test("the bundle carries every role source and no deployment hardcoding", () => {
  const { roles } = shippedRoles();
  const composition = readFileSync(
    new URL("../presets/kagari/agent.cordis.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(composition, /nolanho-harness/, "the composition names the sibling");
  assert.doesNotMatch(composition, /\bmagpie\b/, "the composition hardcodes a private gateway");
  assert.doesNotMatch(composition, /\/root\/code/, "the composition hardcodes a local workspace");
  assert.doesNotMatch(composition, /\/root\/\.dsh\/lark-agent/, "the composition hardcodes lark");
  const shipped = readdirSync(ROLES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(shipped, [
    "code-quality-reviewer",
    "consult",
    "coordinator",
    "implementer",
    "researcher",
    "reviewer",
    "roundtable",
    "scout",
    "tdd-tester",
  ]);
  for (const name of shipped) {
    const text = readFileSync(new URL(`${name}/PERSONA.md`, ROLES_DIR), "utf8");
    assert.ok(text.trim().length > 500, `${name} carries a usable persona`);
    assert.doesNotMatch(text, /nolanho-harness/, `${name} names the sibling repository`);
  }
  for (const name of shipped) {
    const file = readFileSync(new URL(`${name}/PERSONA.md`, ROLES_DIR), "utf8").trim();
    assert.equal(roles.get(name).prompt, file, `${name} renders the shipped file`);
  }
});

test("bundle config overlays deployment routes, roles, persona note, and interpreters", async () => {
  const { loadPresets } = await import("../lib/preset.js");
  const [base, ptc] = loadPresets({
    persona: { appendPrefix: "Model dispatch: default reviewer to gpt-6.1-sol." },
    spawn: {
      defaultProvider: "gateway",
      defaultModel: "group/fast",
      modelRoutes: { "group/strong": { provider: "gateway-alt", reasoningEffort: "high" } },
      roles: {
        researcher: { cwd: "/srv/code" },
        ops: { prompt: "You run ops.", channel: "system", description: "Ops role" },
        roundtable: false,
      },
    },
    bash: { interpreters: { python: "/opt/venv/bin/python" } },
    officeSkills: { assets: "/opt/dsh/office/assets" },
  });
  for (const def of [base, ptc]) {
    const persona = def.plugins.find((row) => row.id === "persona");
    assert.match(persona.config.prefix, /Model dispatch: default reviewer to gpt-6\.1-sol\./);
    const spawn = def.plugins.find((row) => row.id === "kagari-spawn");
    assert.equal(spawn.config.defaultProvider, "gateway");
    assert.equal(spawn.config.defaultModel, "group/fast");
    assert.equal(spawn.config.modelRoutes["group/strong"].provider, "gateway-alt");
    assert.equal(spawn.config.roles.researcher.cwd, "/srv/code");
    assert.equal(spawn.config.roles.researcher.source, "researcher");
    assert.equal(spawn.config.roles.ops.prompt, "You run ops.");
    assert.equal(spawn.config.roles.roundtable, undefined);
    const bash = def.plugins.find((row) => row.id === "kagari-bash");
    assert.equal(bash.config.interpreters.python, "/opt/venv/bin/python");
    const office = def.plugins.find((row) => row.id === "office-skills");
    assert.equal(office.config.assets, "/opt/dsh/office/assets");
  }
});

test("loads the kagari preset definition from the YAML sources", () => {
  const preset = loadPreset();
  assert.equal(preset.id, "kagari");
  assert.equal(preset.name, "篝火模式");
  assert.equal(preset.order, 12);
  assert.ok(preset.plugins.length > 10);

  const persona = preset.plugins.find((row) => row.id === "persona");
  assert.ok(persona, "persona row is required");
  assert.match(persona.config.prefix, /kagari/);
  assert.match(persona.config.prefix, /open-ended time and free token budget with no deadline/);
  assert.match(persona.config.prefix, /reversible setup needed for the goal is pre-authorized/);
  assert.ok(
    Buffer.byteLength(persona.config.prefix) <= 600,
    `base persona.prefix grew to ${Buffer.byteLength(persona.config.prefix)} bytes (anti-rot cap 600 B)`,
  );

  const spawn = preset.plugins.find((row) => row.id === "kagari-spawn");
  assert.ok(spawn);
  assert.match(spawn.name, /plugins\/spawn\/index\.js$/);
  assert.equal(spawn.config.maxDepth, 3);

  const jobsRow = preset.plugins.find((row) => row.id === "kagari-jobs");
  assert.ok(jobsRow);
  assert.equal(jobsRow.config.maxConsecutiveWakes, 8);
  assert.deepEqual(spawn.config.delegation, { waitByDefault: true });
  assert.match(spawn.config.externalAppendSystemPrompt, /L2 \(Leaf Worker\) teammate/);
  assert.match(
    spawn.config.externalAppendSystemPrompt,
    /never a reason to trade the task for an easier substitute/,
  );
  assert.match(spawn.config.externalAppendSystemPrompt, /PARALLEL_SUGGESTION:/);
  assert.equal(spawn.config.roles.coordinator.tier, "coordinator");
  assert.equal(
    preset.plugins.some((row) => row.id === "kagari-discipline"),
    false,
    "kagari-discipline was merged into kagari-constitution",
  );

  const ids = preset.plugins.map((row) => row.id);
  // The goal domain is host-plane (dsh-better-goal): the preset contributes no
  // goal row and no resume adapter, only the round-line rewriter.
  assert.equal(ids.includes("command-goal"), false);
  assert.equal(ids.includes("tool-goal"), false);
  assert.equal(ids.includes("kagari-goal-resume"), false);
  assert.ok(ids.includes("kagari-goal-prompt"));

  const planning = preset.plugins.find((row) => row.id === "planning");
  assert.ok(planning);
  assert.equal(planning.name, "cordis:group");
  const planModeRow = planning.config.find((row) => row.id === "plan-mode");
  assert.ok(planModeRow);
  assert.match(planModeRow.config.section, /Minimize owner attention cost/);
  assert.match(
    planModeRow.config.section,
    /Never grill the owner on anything you can check yourself/,
  );
  // The owner-only exit lives in the same isolation realm as planMode; a
  // consumer mounted outside it resolves an absent service.
  assert.deepEqual(planning.isolate, { planMode: true });
  assert.ok(planning.config.some((row) => row.id === "kagari-plan"));
  assert.ok(
    planning.config.some(
      (row) => row.id === "kagari-plan" && row.name.endsWith("/plugins/plan/index.js"),
    ),
  );

  const toolGate = preset.plugins.find((row) => row.id === "tool-gate");
  assert.ok(toolGate);
  assert.equal(toolGate.name, "cordis:group");
  assert.deepEqual(toolGate.isolate, { kagariToolGate: true });
  const deferredTools = toolGate.config.find((row) => row.id === "deferred-tools");
  assert.ok(deferredTools);
  assert.deepEqual(deferredTools.isolate, { tools: true });
  const workflows = deferredTools.config.find((row) => row.id === "workflows");
  assert.ok(workflows);
  assert.equal(workflows.name, "cordis:group");
  assert.ok(workflows.config.some((row) => row.id === "workflow-ptc"));
  assert.ok(workflows.config.some((row) => row.id === "tool-workflow"));
  assert.ok(workflows.config.some((row) => row.id === "tool-ralph"));

  const text = JSON.stringify(preset);
  assert.doesNotMatch(text, /\{\{cwd\}\}/);
  assert.doesNotMatch(text, /backgroundMode/);
});

test("resolves the local constitution, discipline, and scheduler plugins to existing files", () => {
  const preset = loadPreset();
  const local = [];
  const walk = (rows) => {
    for (const row of rows) {
      if (typeof row.name === "string" && row.name.startsWith("file://")) local.push(row.name);
      if (Array.isArray(row.config)) walk(row.config);
    }
  };
  walk(preset.plugins);
  assert.equal(new Set(local).size, local.length, "a plugin row is listed twice");
  for (const url of local) assert.ok(existsSync(fileURLToPath(url)), url);
  assert.ok(local.some((url) => url.endsWith("/plugins/constitution/index.js")));
  assert.equal(
    local.some((url) => url.endsWith("/plugins/discipline/index.js")),
    false,
    "discipline plugin was merged into constitution",
  );
  assert.ok(local.some((url) => url.endsWith("/plugins/team-compaction/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/goal-review/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/jobs/index.js")));
  assert.ok(local.some((url) => url.endsWith("/lib/tool.js")));
  assert.ok(local.some((url) => url.endsWith("/code-structure/lib/index.js")));
  assert.ok(local.some((url) => url.endsWith("/micro-compact/lib/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/agent-wait/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/admission/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/bash/index.js")));
  // The watchdog is a preset row again (job + stalled policies). The subagent
  // reminder, the progress heartbeat and the wake rows are gone: the turn guard
  // holds the parent and the settlement notice carries the result.
  assert.ok(local.some((url) => url.endsWith("/plugins/watchdog/index.js")));
  const host = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
  assert.doesNotMatch(host, /id: kagari-wake\b/);
  assert.doesNotMatch(host, /id: kagari-wake-supervisor\b/);
  assert.ok(local.some((url) => url.endsWith("/plugins/goal-prompt/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/worklog-guard/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/spawn/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/control/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/plan/index.js")));
  assert.equal(
    local.some((url) => url.endsWith("/plugins/goal-resume/index.js")),
    false,
    "the human-turn resume adapter retired with the native goal rows",
  );
});

test("evaluates !!js scalars in the preset source", () => {
  const preset = loadPreset();
  const disabled = [];
  const walk = (rows) => {
    for (const row of rows) {
      if (typeof row.disabled === "boolean") disabled.push(row.disabled);
      if (Array.isArray(row.config)) walk(row.config);
    }
  };
  walk(preset.plugins);
  assert.ok(disabled.length > 0, "platform-conditional rows should become booleans");
  assert.ok(disabled.every((value) => typeof value === "boolean"));
});

test("local plugins import and declare their names", async () => {
  const constitution = await import("../lib/plugins/constitution/index.js");
  assert.equal(constitution.name, "kagari-constitution");
  assert.deepEqual(constitution.inject, ["systemPrompt"]);
  const agentWait = await import("../lib/plugins/agent-wait/index.js");
  assert.equal(agentWait.name, "kagari-agent-wait");
  assert.ok(agentWait.inject.includes("subagents"));
  assert.equal(typeof agentWait.apply, "function");
  const plan = await import("../lib/plugins/plan/index.js");
  assert.equal(plan.name, "kagari-plan");
  assert.ok(plan.inject.includes("tools"));
  assert.ok(plan.inject.includes("planMode"));
  assert.equal(typeof plan.apply, "function");
  const bash = await import("../lib/plugins/bash/index.js");
  assert.equal(bash.name, "kagari-bash");
  assert.ok(bash.inject.includes("tools"));
  assert.ok(bash.inject.includes("jobs"));
  assert.ok(bash.inject.includes("shell"));
  assert.equal(typeof bash.apply, "function");
});

test("mounts the admission provider and its consumer in one isolation realm", () => {
  // The agent-preset registry refuses a preset whose plugin publishes a service
  // outside an isolation realm, and that one row then fails every session
  // resume for the preset (dsh-kagari#3). Provider and consumer must therefore
  // be sibling rows of the same isolated group.
  const preset = loadPreset();
  const group = preset.plugins.find(
    (row) =>
      Array.isArray(row.config) && row.config.some((child) => child.id === "kagari-admission"),
  );
  assert.ok(group, "kagari-admission must live inside a group");
  assert.equal(group.group, true);
  assert.equal(group.name, "cordis:group");
  assert.deepEqual(group.isolate, { kagariAdmission: true });
  const ids = group.config.map((child) => child.id);
  assert.ok(ids.includes("kagari-admission"), "the provider is a member of the group");
});

test("repository text carries no derived-package references", () => {
  const files = [
    "README.md",
    "package.json",
    "cordis.patch.yml",
    "presets/kagari/agent.cordis.yml",
    "presets/kagari/preset.yml",
    "src/plugins/constitution/index.ts",
    "src/plugins/constitution/sections.ts",
    "src/plugins/agent-wait/index.ts",
    "src/plugins/bash/index.ts",
    "src/plugins/jobs/index.ts",
    "src/plugins/admission/index.ts",
    "src/plugins/job-watchdog/index.ts",
    "src/plugins/watchdog/index.ts",
    "src/plugins/spawn/index.ts",
    "src/plugins/spawn/roles.ts",
    "src/plugins/control/index.ts",
    "src/plugins/plan/index.ts",
  ];
  for (const rel of files) {
    const text = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    // README documents the sibling project; code and config must not carry
    // derived-package implementation references.
    if (rel !== "README.md") assert.doesNotMatch(text, /apollo/i, rel);
    assert.doesNotMatch(text, /工程模式/, rel);
  }
});

test("KAGARI_ROLES_ROOT relocates the harness content for a worktree or CI checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-roles-"));
  mkdirSync(join(dir, "roles", "probe"), { recursive: true });
  writeFileSync(join(dir, "roles", "probe", "PERSONA.md"), "---\nname: probe\n---\nprobe prompt\n");
  const saved = process.env.KAGARI_ROLES_ROOT;
  process.env.KAGARI_ROLES_ROOT = join(dir, "roles");
  try {
    const roles = loadRoles({ probe: { source: "probe", provider: "p", model: "m" } });
    assert.equal(roles.get("probe").prompt, "probe prompt");
  } finally {
    if (saved === undefined) delete process.env.KAGARI_ROLES_ROOT;
    else process.env.KAGARI_ROLES_ROOT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an absolute rolesRoot wins over KAGARI_ROLES_ROOT", () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-roles-"));
  mkdirSync(join(dir, "roles", "probe"), { recursive: true });
  writeFileSync(
    join(dir, "roles", "probe", "PERSONA.md"),
    "---\nname: probe\n---\nexplicit root prompt\n",
  );
  const saved = process.env.KAGARI_ROLES_ROOT;
  process.env.KAGARI_ROLES_ROOT = "/nonexistent-from-env";
  try {
    const roles = loadRoles(
      { probe: { source: "probe", provider: "p", model: "m" } },
      { root: join(dir, "roles") },
    );
    assert.equal(roles.get("probe").prompt, "explicit root prompt");
  } finally {
    if (saved === undefined) delete process.env.KAGARI_ROLES_ROOT;
    else process.env.KAGARI_ROLES_ROOT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mounts the goal-aware compaction engine", () => {
  const preset = loadPreset();
  const compaction = preset.plugins.find((row) => row.id === "compaction");
  assert.ok(compaction);
  const backend = compaction.config.find((row) => row.id === "dsh-better-compact-engine");
  assert.ok(backend, "the compaction group mounts dsh-better-compact/engine");
  assert.equal(backend.name, "dsh-better-compact/engine");
  // The engine reads its configuration from the host companion row, so the
  // threshold policy lives in the profile patch, not here. Asserting it from
  // this repo would only ever test a copy.
  assert.equal(
    compaction.config.some((row) => row.id === "compaction-basic"),
    false,
    "the native backend must not also be mounted",
  );
});

test("hands the goal domain to dsh-better-goal", () => {
  const patch = parse(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"));
  const disabled = patch.filter((row) => row.disabled === true).map((row) => row.id);
  for (const id of ["goal", "goal-round-driver", "command-goal", "tool-goal", "ui-goal"]) {
    // The plugin refuses to mount beside the native goal service, so a missing
    // disable is a start-up failure, not a degraded mode.
    assert.ok(disabled.includes(id), `the native goal row ${id} must stay disabled`);
  }

  const inserted = patch.flatMap((row) => row.insert ?? []);
  const goal = inserted.find((row) => row.id === "dsh-better-goal");
  assert.ok(goal, "the bundle inserts the better-goal row");
  assert.equal(goal.name, "dsh-better-goal");
  assert.equal(goal.config.implementation, "enhanced");
  // Fixed resolution keeps `max_goal_rounds` out of the model's schema: the cap
  // stays scheduler state, which is the property kagari's posture needs.
  assert.equal(goal.config.roundLimitMode, "fixed");
  assert.equal(goal.config.roundLimit, 1024);
  // The driver must not serialize goal rounds behind the background jobs every
  // long kagari command leaves running; a minute covers the short tail only.
  assert.equal(goal.config.jobWaitSeconds, 60);
});

test("mounts dsh-better-ptc and dsh-better-ask-user with canonical row IDs and 24/7 defaults", () => {
  const patch = parse(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"));
  const disabled = patch.filter((row) => row.disabled === true).map((row) => row.id);
  // dsh-better-ask-user replaces the official Web question card; DSH does not
  // apply transitive bundle patches, so kagari disables ui-user-questions here.
  assert.ok(disabled.includes("ui-user-questions"), "ui-user-questions must be disabled");

  const inserted = patch.flatMap((row) => row.insert ?? []);
  const ptc = inserted.find((row) => row.id === "dsh-better-ptc");
  assert.ok(ptc, "the bundle inserts the canonical dsh-better-ptc row");
  assert.equal(ptc.name, "dsh-better-ptc");

  const ask = inserted.find((row) => row.id === "dsh-better-ask-user");
  assert.ok(ask, "the bundle inserts the canonical dsh-better-ask-user row");
  assert.equal(ask.name, "dsh-better-ask-user");
  assert.equal(ask.config.questionTimeoutSeconds, 120);
  assert.equal(ask.config.timeoutBehavior, "native");
  assert.equal(ask.config.goalTimeoutBehavior, "default");

  // dsh-better-ask-user shadows the preset's base ask_user_question tool; the
  // base tool-ask-user row must remain enabled as the shadow probe point.
  const preset = loadPreset();
  const baseAsk = preset.plugins.find((row) => row.id === "tool-ask-user");
  assert.ok(baseAsk, "tool-ask-user must stay mounted for dsh-better-ask-user to shadow");
  assert.equal(baseAsk.disabled, undefined);
});

test("a relative rolesRoot yields to KAGARI_ROLES_ROOT", () => {
  // The composition always ships a relative default, so without this the
  // variable could never take effect — and a worktree checkout is exactly the
  // case it exists for.
  const dir = mkdtempSync(join(tmpdir(), "kagari-roles-"));
  mkdirSync(join(dir, "roles", "probe"), { recursive: true });
  writeFileSync(
    join(dir, "roles", "probe", "PERSONA.md"),
    "---\nname: probe\n---\nenv root prompt\n",
  );
  const saved = process.env.KAGARI_ROLES_ROOT;
  process.env.KAGARI_ROLES_ROOT = join(dir, "roles");
  try {
    const roles = loadRoles(
      { probe: { source: "probe", provider: "p", model: "m" } },
      { root: "../../../does-not-exist" },
    );
    assert.equal(roles.get("probe").prompt, "env root prompt");
  } finally {
    if (saved === undefined) delete process.env.KAGARI_ROLES_ROOT;
    else process.env.KAGARI_ROLES_ROOT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the PTC variant is the same preset with the executor swapped", async () => {
  const { loadPresets } = await import("../lib/preset.js");
  const [base, variant] = loadPresets();
  assert.equal(base.id, "kagari");
  assert.equal(variant.id, "kagari-ptc");
  assert.notEqual(variant.order, base.order, "the picker orders them deterministically");

  const ids = (rows) => rows.map((row) => row.id);
  // The nearest scoped executor wins, so naming PTC here is enough; a disabled
  // native row would be noise in a list that never had one.
  const ptcRow = variant.plugins.find((row) => row.id === "tool-executor-ptc");
  assert.equal(ptcRow.name, "@deepseek-ai/dsh-tool-executor-ptc");
  assert.equal(ptcRow.disabled, undefined);

  // Everything else is shared, not duplicated: the variant adds exactly the two
  // executor rows and keeps the base order for the rest.
  const added = ids(variant.plugins).filter((id) => !ids(base.plugins).includes(id));
  assert.deepEqual(added, ["tool-executor-ptc"]);
  const shared = ids(base.plugins);
  for (const id of shared) assert.ok(ids(variant.plugins).includes(id), `${id} survives`);
  assert.ok(!ids(base.plugins).includes("tool-executor-ptc"), "the base preset stays native");
});

test("applyDeploymentConfig recurses into cordis:group rows, forwards all configurable plugins, and survives PTC variant merging", async () => {
  const { loadPresets } = await import("../lib/preset.js");
  const [base, variant] = loadPresets({
    jobs: { maxConsecutiveWakes: 4 },
    watchdog: { job: { quietMs: 90_000 }, stalled: { streamStallMs: 120_000 } },
    admission: { heldTtlMs: 300_000 },
    toolGate: { maxActivatePerCall: 8 },
    microCompact: { keepRecentTurns: 5, idleMicroCompactMs: 600_000 },
    webSearch: { maxResults: 5 },
    codeStructure: { exploreHintThreshold: 0 },
    plan: { codexPrimaryModel: "custom-codex" },
    plugins: { "kagari-turn-guard": { graceMs: 5000 } },
  });

  const findRow = (rows, id) => {
    for (const row of rows) {
      if (row.id === id) return row;
      if (Array.isArray(row.config)) {
        const nested = findRow(row.config, id);
        if (nested !== undefined) return nested;
      }
    }
    return undefined;
  };

  for (const preset of [base, variant]) {
    assert.equal(findRow(preset.plugins, "kagari-jobs").config.maxConsecutiveWakes, 4);
    assert.equal(findRow(preset.plugins, "kagari-watchdog").config.job.quietMs, 90_000);
    assert.equal(findRow(preset.plugins, "kagari-watchdog").config.job.deadlineMs, 600_000);
    assert.equal(findRow(preset.plugins, "kagari-watchdog").config.stalled.streamStallMs, 120_000);
    assert.equal(findRow(preset.plugins, "kagari-admission").config.heldTtlMs, 300_000);
    assert.equal(findRow(preset.plugins, "kagari-tool-gate").config.maxActivatePerCall, 8);
    assert.equal(findRow(preset.plugins, "tool-result-pruner").config.keepRecentTurns, 5);
    assert.equal(findRow(preset.plugins, "tool-result-pruner").config.idleMicroCompactMs, 600_000);
    assert.equal(findRow(preset.plugins, "kagari-web-search").config.maxResults, 5);
    assert.equal(findRow(preset.plugins, "kagari-code-structure").config.exploreHintThreshold, 0);
    assert.equal(findRow(preset.plugins, "kagari-plan").config.codexPrimaryModel, "custom-codex");
    assert.equal(findRow(preset.plugins, "kagari-turn-guard").config.graceMs, 5000);
  }
});
