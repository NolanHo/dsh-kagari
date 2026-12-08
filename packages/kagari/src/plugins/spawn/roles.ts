/**
 * Role registry for `kagari-spawn`.
 *
 * A role is kagari-owned strategy and nothing else: the persona text, the
 * prompt channel it renders into, and the spawn defaults that are not routing
 * (cwd, preset, depth). **A role does not pin a provider or a model** — the
 * dispatch names those, or the composition's default route applies. Keeping the
 * route out of the role is what leaves exactly one place that decides who
 * answers: the call site.
 *
 * A role prompt may be inline or read from a file. A `source` path is absolute,
 * or relative to the kagari preset root; a directory source reads `PERSONA.md`
 * (the harness role vehicle layout).
 * @module plugins/spawn/roles
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRESET_ROOT } from "../../preset.ts";
import { errorMessage } from "../lib/errors.ts";

/** Preset root directory used to resolve relative role sources. */
const PRESET_ROOT_DIR = fileURLToPath(PRESET_ROOT);

/** Prompt channels a role may render into. */
export const ROLE_CHANNELS = Object.freeze(["user", "system", "appendSystem"] as const);
export type RoleChannel = (typeof ROLE_CHANNELS)[number];

/** Task tiers a spawned role may declare (`worker` = L2 default, `coordinator` = L1). */
export const ROLE_TIERS = Object.freeze(["coordinator", "worker"] as const);
export type RoleTier = (typeof ROLE_TIERS)[number];

export interface RoleDefinition {
  readonly id: string;
  readonly prompt: string;
  readonly channel: RoleChannel;
  readonly tier: RoleTier;
  readonly cwd?: string;
  readonly preset?: string;
  readonly description?: string;
  readonly name?: string;
  readonly maxDepth?: number;
}

export interface RenderedRolePrompt {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
}

export interface LoadRolesOptions {
  readonly root?: string;
}

function isRoleChannel(value: unknown): value is RoleChannel {
  return typeof value === "string" && (ROLE_CHANNELS as readonly string[]).includes(value);
}

function isRoleTier(value: unknown): value is RoleTier {
  return typeof value === "string" && (ROLE_TIERS as readonly string[]).includes(value);
}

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
function resolveRolesRoot(configured?: string): string {
  if (configured !== undefined && isAbsolute(configured)) return resolve(configured);
  const fromEnv = process.env.KAGARI_ROLES_ROOT;
  if (fromEnv !== undefined && fromEnv !== "") return resolve(fromEnv);
  return configured === undefined ? PRESET_ROOT_DIR : resolve(PRESET_ROOT_DIR, configured);
}

function roleError(id: string, message: string): Error {
  return new Error(`kagari-spawn role "${id}": ${message}`);
}

/** Drop the optional YAML frontmatter used by harness role vehicles. */
function stripFrontmatter(text: string): string {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return text;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

function optionalString(id: string, field: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw roleError(id, `"${field}" must be a non-empty string`);
  }
  return value.trim();
}

function readRolePrompt(id: string, spec: Record<string, unknown>, root: string): string {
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
      `cannot read source "${source}": ${errorMessage(error)} (relative sources resolve against "${root}"; set KAGARI_ROLES_ROOT to an absolute path when the harness content lives elsewhere)`,
    );
  }
}

/**
 * Load and validate the configured roles.
 * @param raw - the `roles` config object.
 * @param options - registry inputs.
 * @returns roles by id.
 */
export function loadRoles(
  raw: unknown,
  options: LoadRolesOptions = {},
): Map<string, Readonly<RoleDefinition>> {
  if (raw === undefined) return new Map();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "roles" must be an object keyed by role id');
  }
  const root = resolveRolesRoot(options.root);
  const roles = new Map<string, Readonly<RoleDefinition>>();
  for (const [id, rawSpec] of Object.entries(raw)) {
    if (id.trim() === "") throw new Error("kagari-spawn: role id must be non-empty");
    if (rawSpec === null || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw roleError(id, "definition must be an object");
    }
    const spec = rawSpec as Record<string, unknown>;
    const channel: unknown = spec.channel ?? "system";
    if (!isRoleChannel(channel)) {
      throw roleError(id, `"channel" must be one of ${ROLE_CHANNELS.join(", ")}`);
    }
    const maxDepth = spec.maxDepth;
    if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || (maxDepth as number) < 0)) {
      throw roleError(id, '"maxDepth" must be a non-negative safe integer');
    }
    const tier: unknown = spec.tier ?? "worker";
    if (!isRoleTier(tier)) {
      throw roleError(id, `"tier" must be one of ${ROLE_TIERS.join(", ")}`);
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
        tier,
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { preset }),
        ...(description === undefined ? {} : { description }),
        ...(name === undefined ? {} : { name }),
        ...(typeof maxDepth === "number" ? { maxDepth } : {}),
      }),
    );
  }
  return roles;
}

/**
 * Render one role into the spawn request's prompt channels.
 * @param role - a role from {@link loadRoles}.
 * @param task - the caller's task text.
 * @param capabilities - spawn provider caps.
 * @returns prompt channel payload.
 */
export function renderRolePrompt(
  role: Readonly<RoleDefinition>,
  task: string,
  capabilities: Readonly<Record<string, unknown>> = {},
): RenderedRolePrompt {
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
 * A role supplies the persona; it does not decide who answers, so the row
 * states the channel and the working directory instead of a route.
 * @param roles - loaded roles.
 * @returns the role list.
 */
export function describeRoles(roles: ReadonlyMap<string, Readonly<RoleDefinition>>): string {
  if (roles.size === 0) return "No roles are configured.";
  const rows = [...roles.values()].map((role) => {
    const cwd = role.cwd === undefined ? "" : `, cwd ${role.cwd}`;
    const tierTag = role.tier === "coordinator" ? " [L1]" : "";
    return `${role.id}${tierTag} — persona via ${role.channel}${cwd}`;
  });
  // 中文：角色清单只列事实（persona 首选 channel，原生 provider 无对应槽位时回落 user prompt，以及 cwd）。
  // 「role 不定路由」那句已经写在工具描述里，这里不再重复。
  return `Configured roles (role — preferred persona channel, falls back to user prompt on native providers without the slot; cwd): ${rows.join("; ")}.`;
}
