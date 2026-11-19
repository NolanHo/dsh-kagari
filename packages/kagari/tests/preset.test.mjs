import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadPreset } from "../src/preset.js";
import { loadModelCatalog } from "../presets/kagari/plugins/spawn/models.js";
import { loadRoles } from "../presets/kagari/plugins/spawn/roles.js";
import { findSibling } from "./paths.mjs";

/** The roles root a caller named, or undefined. An empty value counts as unset,
 * exactly as `roles.js` reads the variable. */
function namedRolesRoot() {
  const configured = process.env.KAGARI_ROLES_ROOT;
  return configured === undefined || configured === "" ? undefined : configured;
}

/**
 * Roles root for the shipped registry.
 *
 * The composition ships a preset-relative `rolesRoot`, which `roles.js` resolves
 * against the preset root inside whatever checkout the preset lives in: from a
 * nested worktree that is a sibling of the worktree, where no harness content
 * exists. The roles therefore load from the sibling checkout beside this repo —
 * `findSibling` walks up, so the lookup does not depend on how deep the worktree
 * sits. `KAGARI_ROLES_ROOT` keeps its documented precedence over that default.
 *
 * A function rather than a constant: `roles.js` resolves the variable on every
 * `loadRoles` call, so the test reads it the same way instead of freezing an
 * import-time snapshot with a different lifetime from the code that owns it.
 * @returns the directory relative role sources resolve against.
 */
function rolesRoot() {
  return namedRolesRoot() ?? findSibling("nolanho-harness");
}

function shippedRoles() {
  const preset = loadPreset();
  const spawn = preset.plugins.find((row) => row.id === "kagari-spawn");
  const models = loadModelCatalog(spawn.config.models);
  const roles = loadRoles(spawn.config.roles, {
    root: rolesRoot(),
    models,
    defaultModel: spawn.config.defaultModel,
  });
  return { preset, spawn, models, roles };
}

// The skip admits one honest absence: nobody named a root and no sibling
// checkout is here. A named `KAGARI_ROLES_ROOT` claims where that content lives,
// so a wrong claim fails the test loudly instead of quietly skipping the
// registry it was meant to validate.
test(
  "loads the shipped role registry from relative sources",
  { skip: namedRolesRoot() === undefined && !existsSync(findSibling("nolanho-harness")) },
  () => {
    const { roles, models } = shippedRoles();
    assert.equal(roles.size, 9);
    for (const role of roles.values()) assert.ok(role.prompt.length > 0, role.id);
    const reviewer = roles.get("reviewer");
    assert.equal(reviewer.backend, "agentport:codex");
    assert.equal(reviewer.channel, "appendSystem");
    assert.equal(reviewer.model, "gpt-6.1-sol");
    assert.equal(reviewer.reasoningEffort, "high");
    assert.equal(roles.has("reviewer_claude"), false);

    assert.equal(reviewer.allowedModels, undefined);
    assert.match(reviewer.description, /gpt-6\.1-sol/);
    assert.match(reviewer.description, /两塔并行/);

    const consult = roles.get("consult");
    assert.equal(consult.backend, "agentport:codex");
    assert.equal(consult.channel, "appendSystem");
    assert.equal(consult.model, "gpt-6.1-sol");
    assert.equal(consult.reasoningEffort, "high");
    assert.equal(consult.allowedModels, undefined);
    assert.match(consult.description, /gpt-6\.1-sol/);
    assert.match(consult.description, /两塔并行/);
    assert.match(consult.prompt, /只读/);
    assert.match(consult.prompt, /证据/);

    assert.equal(models.get("gpt-6.1-sol").backend, "agentport:codex");
    assert.equal(models.get("gpt-6-astra").backend, "agentport:codex");
    assert.equal(models.has("claude-opus-5.5"), false);
    assert.equal(roles.get("roundtable").model, "glm-5.3");

    assert.throws(
      () => loadRoles({ bad: { source: "subagents/missing" } }, { root: "/nonexistent-root" }),
      /cannot read source/,
    );
  },
);

test("loads the kagari preset definition from the YAML sources", () => {
  const preset = loadPreset();
  assert.equal(preset.id, "kagari");
  assert.equal(preset.name, "篝火模式");
  assert.equal(preset.order, 12);
  assert.ok(preset.plugins.length > 10);

  const persona = preset.plugins.find((row) => row.id === "persona");
  assert.ok(persona, "persona row is required");
  assert.match(persona.config.prefix, /kagari/);

  const spawn = preset.plugins.find((row) => row.id === "kagari-spawn");
  assert.ok(spawn);
  assert.match(spawn.name, /plugins\/spawn\/index\.js$/);
  assert.equal(spawn.config.maxDepth, 3);
  assert.deepEqual(spawn.config.delegation, { waitByDefault: true });
  const discipline = preset.plugins.find((row) => row.id === "kagari-discipline");
  assert.equal("config" in discipline, false, "the posture lives on the spawn row only");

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
  assert.ok(planning.config.some((row) => row.id === "plan-mode"));
  // The owner-only exit lives in the same isolation realm as planMode; a
  // consumer mounted outside it resolves an absent service.
  assert.deepEqual(planning.isolate, { planMode: true });
  assert.ok(planning.config.some((row) => row.id === "kagari-plan"));
  assert.ok(
    planning.config.some(
      (row) => row.id === "kagari-plan" && row.name.endsWith("/plugins/plan/index.js"),
    ),
  );

  const workflows = preset.plugins.find((row) => row.id === "workflows");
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
  assert.ok(local.some((url) => url.endsWith("/plugins/discipline/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/team-compaction/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/goal-review/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/job-wait/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/web-search/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/agent-wait/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/runner/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/admission/index.js")));
  assert.ok(local.some((url) => url.endsWith("/plugins/wait/index.js")));
  // The job watchdog is a process-wide host row, not a per-Agent preset row.
  // The subagent watchdog, the progress heartbeat and the wake rows are gone:
  // the turn guard holds the parent and the settlement notice carries the result.
  assert.equal(
    local.some((url) => url.endsWith("/plugins/watchdog/index.js")),
    false,
  );
  const host = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
  assert.match(host, /id: kagari-watchdog\b/);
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
  const discipline = await import("../presets/kagari/plugins/discipline/index.js");
  assert.equal(discipline.name, "kagari-discipline");
  assert.deepEqual(discipline.inject, ["systemPrompt"]);
  const agentWait = await import("../presets/kagari/plugins/agent-wait/index.js");
  assert.equal(agentWait.name, "kagari-agent-wait");
  assert.ok(agentWait.inject.includes("subagents"));
  assert.equal(typeof agentWait.apply, "function");
  const plan = await import("../presets/kagari/plugins/plan/index.js");
  assert.equal(plan.name, "kagari-plan");
  assert.ok(plan.inject.includes("tools"));
  assert.ok(plan.inject.includes("planMode"));
  assert.equal(typeof plan.apply, "function");
  const wait = await import("../presets/kagari/plugins/wait/index.js");
  assert.equal(wait.name, "kagari-wait");
  assert.ok(wait.inject.includes("tools"));
  assert.ok(wait.inject.includes("shell"));
  assert.ok(wait.inject.includes("kagariAdmission"));
  assert.equal(typeof wait.apply, "function");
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
  assert.ok(ids.includes("kagari-wait"), "the consumer is a member of the group");
});

test("repository text carries no derived-package references", () => {
  const files = [
    "README.md",
    "package.json",
    "cordis.patch.yml",
    "presets/kagari/agent.cordis.yml",
    "presets/kagari/preset.yml",
    "presets/kagari/plugins/discipline/index.js",
    "presets/kagari/plugins/agent-wait/index.js",
    "presets/kagari/plugins/runner/index.js",
    "presets/kagari/plugins/admission/index.js",
    "presets/kagari/plugins/job-watchdog/index.js",
    "presets/kagari/plugins/watchdog/index.js",
    "presets/kagari/plugins/wait/index.js",
    "presets/kagari/plugins/spawn/index.js",
    "presets/kagari/plugins/spawn/models.js",
    "presets/kagari/plugins/spawn/roles.js",
    "presets/kagari/plugins/control/index.js",
    "presets/kagari/plugins/plan/index.js",
    "presets/kagari/plugins/lib/state.js",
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
    const roles = loadRoles({ probe: { source: "probe" } });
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
    const roles = loadRoles({ probe: { source: "probe" } }, { root: join(dir, "roles") });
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
  assert.equal(goal.config.roundLimit, 256);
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
    const roles = loadRoles({ probe: { source: "probe" } }, { root: "../../../does-not-exist" });
    assert.equal(roles.get("probe").prompt, "env root prompt");
  } finally {
    if (saved === undefined) delete process.env.KAGARI_ROLES_ROOT;
    else process.env.KAGARI_ROLES_ROOT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
