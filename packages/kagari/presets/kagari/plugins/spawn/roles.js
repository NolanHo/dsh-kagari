/**
 * Role registry for `kagari-spawn`.
 *
 * A role is kagari-owned strategy: prompt text, the prompt channel it renders
 * into, and the spawn defaults (model alias, cwd, preset, skill filter, depth).
 * The role prompt is loaded once when the plugin applies; `subagent` renders it
 * into `user`, `system`, or `appendSystem` per role.
 *
 * Roles pin dispatch through the model alias catalog: `model` names a
 * configured alias, never a raw adapter model id, and `reasoningEffort`
 * overrides the alias effort. An external role without a model is a load
 * error, because an unset model would inherit the adapter default and the
 * result would misreport which product model answered.
 *
 * `allowedModels` narrows the aliases a caller may pass for that role. Every
 * entry must resolve to the role backend and the role's default model must be
 * listed; without the field any same-backend alias override is allowed.
 *
 * A role prompt may be inline or read from a file. A `source` path is absolute,
 * or relative to the kagari preset root; a directory source reads `PERSONA.md`
 * (the harness role vehicle layout).
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { INTERNAL_BACKEND, parseBackend, resolveModel } from "./models.js";

/** Preset root used to resolve relative role sources. */
const PRESET_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Prompt channels a role may render into. */
export const ROLE_CHANNELS = Object.freeze(["user", "system", "appendSystem"]);

/**
 * Base directory that relative role sources resolve against.
 *
 * An absolute `rolesRoot` in the composition is a deliberate site choice and
 * wins. A relative one is resolved against the preset root, which is precisely
 * what breaks when the preset is checked out somewhere else — a git worktree, a
 * CI clone — so in that case `KAGARI_ROLES_ROOT` takes over: the composition
 * always ships a relative default, which would otherwise make the variable
 * unreachable.
 * @param configured - the composition's `rolesRoot`, absolute or preset-relative.
 * @returns an absolute directory.
 */
function resolveRolesRoot(configured) {
  if (configured !== undefined && isAbsolute(configured)) return resolve(configured);
  const fromEnv = process.env.KAGARI_ROLES_ROOT;
  if (fromEnv !== undefined && fromEnv !== "") return resolve(fromEnv);
  return configured === undefined ? PRESET_ROOT : resolve(PRESET_ROOT, configured);
}

/** Internal roles become the child persona; external roles append by default. */
function defaultChannel(backend) {
  return backend === INTERNAL_BACKEND ? "system" : "appendSystem";
}

function roleError(id, message) {
  return new Error(`kagari-spawn role "${id}": ${message}`);
}

/** Drop the optional YAML frontmatter used by harness role vehicles. */
function stripFrontmatter(text) {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return text;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

function optionalString(id, field, value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw roleError(id, `"${field}" must be a non-empty string`);
  }
  return value.trim();
}

function readRolePrompt(id, spec, root) {
  const hasPrompt = spec.prompt !== undefined;
  const hasSource = spec.source !== undefined;
  if (hasPrompt === hasSource) {
    throw roleError(id, 'define exactly one of "prompt" or "source"');
  }
  if (hasPrompt) {
    if (typeof spec.prompt !== "string" || spec.prompt.trim() === "") {
      throw roleError(id, '"prompt" must be a non-empty string');
    }
    return spec.prompt.trim();
  }
  if (typeof spec.source !== "string" || spec.source.trim() === "") {
    throw roleError(id, '"source" must be a non-empty path');
  }
  const source = isAbsolute(spec.source) ? spec.source : resolve(root, spec.source);
  let file = source;
  try {
    if (statSync(source).isDirectory()) file = resolve(source, "PERSONA.md");
    const text = stripFrontmatter(readFileSync(file, "utf8")).trim();
    if (text === "") throw roleError(id, `source "${file}" is empty`);
    return text;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("kagari-spawn role ")) throw error;
    throw roleError(
      id,
      `cannot read source "${source}": ${error instanceof Error ? error.message : String(error)} (relative sources resolve against "${root}"; set KAGARI_ROLES_ROOT to an absolute path when the harness content lives elsewhere)`,
    );
  }
}

/**
 * Resolve one role's model alias into its dispatch entry.
 * @returns {{entry: Readonly<object> | undefined, backend: string}}
 */
function resolveRoleModel(id, spec, backend, models, defaultModel) {
  const alias = optionalString(id, "model", spec.model);
  if (alias !== undefined) {
    const entry = resolveModel(models, alias);
    if (backend.external) {
      if (!entry.external || entry.backend !== backend.backend) {
        throw roleError(
          id,
          `"model" alias "${alias}" resolves to backend "${entry.backend}", but the role backend is "${backend.backend}"`,
        );
      }
      return { entry, backend: backend.backend };
    }
    if (entry.external) {
      if (spec.backend !== undefined) {
        throw roleError(
          id,
          `internal role uses external alias "${alias}" (backend "${entry.backend}"); omit "backend" to follow the alias or choose an internal alias`,
        );
      }
      return { entry, backend: entry.backend };
    }
    return { entry, backend: INTERNAL_BACKEND };
  }
  if (backend.external) {
    throw roleError(
      id,
      `external role must pin "model" to a configured alias whose backend is "${backend.backend}"; ` +
        "an unset model would inherit the adapter default model",
    );
  }
  if (defaultModel === undefined) return { entry: undefined, backend: INTERNAL_BACKEND };
  const entry = resolveModel(models, defaultModel);
  if (entry.external) {
    throw roleError(
      id,
      `defaultModel "${defaultModel}" resolves to an external alias; defaultModel applies only to internal roles`,
    );
  }
  return { entry, backend: INTERNAL_BACKEND };
}

/**
 * Load one role's `allowedModels` override list.
 * @returns {ReadonlyArray<string>} the trimmed alias ids.
 */
function loadAllowedModels(id, raw, backend, models) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw roleError(id, '"allowedModels" must be a non-empty array of model aliases');
  }
  const allowed = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.trim() === "") {
      throw roleError(id, '"allowedModels" entries must be non-empty strings');
    }
    const alias = value.trim();
    if (allowed.includes(alias)) {
      throw roleError(id, `duplicate "allowedModels" alias "${alias}"`);
    }
    const entry = resolveModel(models, alias);
    if (entry.backend !== backend) {
      throw roleError(
        id,
        `"allowedModels" alias "${alias}" resolves to backend "${entry.backend}", but the role backend is "${backend}"`,
      );
    }
    allowed.push(alias);
  }
  return Object.freeze(allowed);
}

/**
 * Load and validate the configured roles.
 * @param {unknown} raw - the `roles` config object.
 * @param {object} [options] - registry inputs.
 * @param {string} [options.root] - base directory for relative role sources.
 * @param {ReadonlyMap<string, object>} [options.models] - the alias catalog.
 * @param {string} [options.defaultModel] - internal default alias.
 * @returns {Map<string, Readonly<object>>} roles by id.
 */
export function loadRoles(raw, options = {}) {
  if (raw === undefined) return new Map();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "roles" must be an object keyed by role id');
  }
  const root = resolveRolesRoot(options.root);
  const models = options.models === undefined ? new Map() : options.models;
  const roles = new Map();
  for (const [id, spec] of Object.entries(raw)) {
    if (id.trim() === "") throw new Error("kagari-spawn: role id must be non-empty");
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      throw roleError(id, "definition must be an object");
    }
    const backendSpec = parseBackend(spec.backend, `role "${id}"`);
    const selected = resolveRoleModel(id, spec, backendSpec, models, options.defaultModel);
    const backend = selected.backend;
    const externalRole = backend !== INTERNAL_BACKEND;
    let allowedModels;
    if (spec.allowedModels !== undefined) {
      if (selected.entry === undefined) {
        throw roleError(
          id,
          '"allowedModels" requires a default "model" alias (or an internal defaultModel)',
        );
      }
      allowedModels = loadAllowedModels(id, spec.allowedModels, backend, models);
      if (!allowedModels.includes(selected.entry.alias)) {
        throw roleError(
          id,
          `default model alias "${selected.entry.alias}" is not in "allowedModels" (${allowedModels.join(", ")})`,
        );
      }
    }
    const channel = spec.channel ?? defaultChannel(backend);
    if (!ROLE_CHANNELS.includes(channel)) {
      throw roleError(id, `"channel" must be one of ${ROLE_CHANNELS.join(", ")}`);
    }
    const maxDepth = spec.maxDepth;
    if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
      throw roleError(id, '"maxDepth" must be a non-negative safe integer');
    }
    const skillFilter = spec.skillFilter;
    if (
      skillFilter !== undefined &&
      (skillFilter === null || typeof skillFilter !== "object" || Array.isArray(skillFilter))
    ) {
      throw roleError(id, '"skillFilter" must be an object');
    }
    if (externalRole && spec.preset !== undefined) {
      throw roleError(
        id,
        'external roles do not use "preset"; the AgentPort harness owns the agent assembly',
      );
    }
    if (externalRole && maxDepth !== undefined) {
      throw roleError(id, 'external roles do not use "maxDepth"; the AgentPort harness owns depth');
    }
    if (externalRole && skillFilter !== undefined && skillFilter.deny !== undefined) {
      throw roleError(id, 'external roles only support "skillFilter.allow"');
    }
    const requestedEffort = optionalString(id, "reasoningEffort", spec.reasoningEffort);
    if (requestedEffort !== undefined && selected.entry === undefined) {
      throw roleError(
        id,
        '"reasoningEffort" requires a "model" alias (or an internal defaultModel)',
      );
    }
    const reasoningEffort = requestedEffort ?? selected.entry?.reasoningEffort;
    const description = optionalString(id, "description", spec.description);
    const name = optionalString(id, "name", spec.name);
    const cwd = optionalString(id, "cwd", spec.cwd);
    const preset = optionalString(id, "preset", spec.preset);
    roles.set(
      id,
      Object.freeze({
        id,
        prompt: readRolePrompt(id, spec, root),
        channel,
        backend,
        ...(selected.entry === undefined
          ? {}
          : {
              alias: selected.entry.alias,
              model: selected.entry.model,
              modelEntry: selected.entry,
            }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(allowedModels === undefined ? {} : { allowedModels }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { preset }),
        ...(description === undefined ? {} : { description }),
        ...(name === undefined ? {} : { name }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        ...(skillFilter === undefined ? {} : { skillFilter }),
      }),
    );
  }
  return roles;
}

/**
 * Render one role into the spawn request's prompt channels.
 * @param {Readonly<object>} role - a role from {@link loadRoles}.
 * @param {string} task - the caller's task text.
 * @param {Readonly<Record<string, unknown>>} capabilities - spawn provider caps.
 * @returns {{ prompt: string, systemPrompt?: string, appendSystemPrompt?: string }}
 */
export function renderRolePrompt(role, task, capabilities = {}) {
  if (role.channel === "user") {
    return { prompt: `${role.prompt}\n\n${task}` };
  }
  const capability = role.channel === "system" ? "systemPrompt" : "appendSystemPrompt";
  if (capabilities[capability] !== true) {
    throw new Error(
      `kagari-spawn role "${role.id}": channel "${role.channel}" requires the spawn provider to advertise "${capability}"; use channel "user" or update the host`,
    );
  }
  return role.channel === "system"
    ? { prompt: task, systemPrompt: role.prompt }
    : { prompt: task, appendSystemPrompt: role.prompt };
}

/**
 * Describe configured roles for the spawn tool description.
 *
 * Each row states the resolved dispatch the caller gets without an override:
 * backend, product model id, and reasoning effort.
 * @param {ReadonlyMap<string, object>} roles - loaded roles.
 * @returns {string} the role list plus the override rule.
 */
export function describeRoles(roles) {
  if (roles.size === 0) return "No roles are configured.";
  const rows = [...roles.values()].map((role) => {
    const model = role.model ?? "(provider default)";
    const effort = role.reasoningEffort === undefined ? "" : `, effort ${role.reasoningEffort}`;
    const overrides =
      role.allowedModels === undefined
        ? ""
        : `; overrides: ${role.allowedModels.filter((alias) => alias !== role.alias).join(", ") || "none"}`;
    return `${role.id} — ${role.backend} ${model}${effort}${overrides}`;
  });
  return (
    `Configured roles (role — backend model, effort; overrides): ${rows.join("; ")}. ` +
    "A role is the normal selection: it pins the backend, model, and effort. " +
    "`model` overrides the role's alias and must resolve to the same backend; " +
    "when the role declares `allowedModels`, the override must be one of its listed aliases."
  );
}
