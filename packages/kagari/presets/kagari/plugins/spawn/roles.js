/**
 * Role registry for `kagari-spawn`.
 *
 * A role is kagari-owned strategy: prompt text, the prompt channel it renders
 * into, and the route it pins — `provider`, `model`, and optionally
 * `reasoningEffort`. There is no alias table: a provider name is the host's own
 * (`pai-ds`, `agentport:codex`, ...), and a model is the product model id the
 * provider accepts. The provider a role pins cannot be changed by a caller; the
 * model can, because it stays inside that provider.
 *
 * A role prompt may be inline or read from a file. A `source` path is absolute,
 * or relative to the kagari preset root; a directory source reads `PERSONA.md`
 * (the harness role vehicle layout).
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

/** A provider name in the AgentPort namespace marks an external child. */
export function isExternalProvider(provider) {
  return typeof provider === "string" && provider.startsWith("agentport:");
}

/** Native roles become the child persona; external roles append by default. */
function defaultChannel(provider) {
  return isExternalProvider(provider) ? "appendSystem" : "system";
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
 * Load and validate the configured roles.
 * @param {unknown} raw - the `roles` config object.
 * @param {object} [options] - registry inputs.
 * @param {string} [options.root] - base directory for relative role sources.
 * @returns {Map<string, Readonly<object>>} roles by id.
 */
export function loadRoles(raw, options = {}) {
  if (raw === undefined) return new Map();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "roles" must be an object keyed by role id');
  }
  const root = resolveRolesRoot(options.root);
  const roles = new Map();
  for (const [id, spec] of Object.entries(raw)) {
    if (id.trim() === "") throw new Error("kagari-spawn: role id must be non-empty");
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      throw roleError(id, "definition must be an object");
    }
    const provider = optionalString(id, "provider", spec.provider);
    if (provider === undefined) {
      throw roleError(
        id,
        '"provider" is required: name the host provider the role dispatches through',
      );
    }
    const model = optionalString(id, "model", spec.model);
    if (model === undefined) {
      throw roleError(
        id,
        '"model" is required: an unset model would inherit the provider default and the result would misreport which product model answered',
      );
    }
    const externalRole = isExternalProvider(provider);
    const channel = spec.channel ?? defaultChannel(provider);
    if (!ROLE_CHANNELS.includes(channel)) {
      throw roleError(id, `"channel" must be one of ${ROLE_CHANNELS.join(", ")}`);
    }
    const maxDepth = spec.maxDepth;
    if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
      throw roleError(id, '"maxDepth" must be a non-negative safe integer');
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
    if (spec.skillFilter !== undefined) {
      // The host has no per-child skill filter: the start request carries none
      // and the child inherits the preset's skill surface. Accepting the field
      // would promise narrowing that never happens.
      throw roleError(
        id,
        '"skillFilter" was removed: a child inherits the preset skill surface, so a role cannot narrow it',
      );
    }
    const reasoningEffort = optionalString(id, "reasoningEffort", spec.reasoningEffort);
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
        provider,
        model,
        external: externalRole,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { preset }),
        ...(description === undefined ? {} : { description }),
        ...(name === undefined ? {} : { name }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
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
 * Each row states the route the caller gets without an override: provider,
 * product model id, and reasoning effort.
 * @param {ReadonlyMap<string, object>} roles - loaded roles.
 * @returns {string} the role list plus the override rule.
 */
export function describeRoles(roles) {
  if (roles.size === 0) return "No roles are configured.";
  const rows = [...roles.values()].map((role) => {
    const effort = role.reasoningEffort === undefined ? "" : `, effort ${role.reasoningEffort}`;
    return `${role.id} — ${role.provider} ${role.model}${effort}`;
  });
  return (
    `Configured roles (role — provider model, effort): ${rows.join("; ")}. ` +
    "A role is the normal selection: it pins the provider, model, and effort. " +
    "`model` may override the role's product model id; `provider` may not, " +
    "because moving a role to another provider would change what answers."
  );
}
