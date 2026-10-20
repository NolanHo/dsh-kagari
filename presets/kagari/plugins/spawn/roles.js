/**
 * Role registry for `kagari-spawn`.
 *
 * A role is kagari-owned strategy: prompt text, the prompt channel it renders
 * into, and the spawn defaults (model alias, cwd, preset, skill filter, depth).
 * The role prompt is loaded once when the plugin applies; `spawn` renders it
 * into `user`, `system`, or `appendSystem` per role.
 *
 * A role prompt may be inline or read from a file. A `source` path is absolute,
 * or relative to the kagari preset root; a directory source reads `PERSONA.md`
 * (the harness role vehicle layout).
 */

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Preset root used to resolve relative role sources. */
const PRESET_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** Prompt channels a role may render into. */
export const ROLE_CHANNELS = Object.freeze(['user', 'system', 'appendSystem'])

/** Internal roles become the child persona; external roles append by default. */
function defaultChannel(backend) {
  return backend === 'internal' ? 'system' : 'appendSystem'
}

function roleError(id, message) {
  return new Error(`kagari-spawn role "${id}": ${message}`)
}

/** Drop the optional YAML frontmatter used by harness role vehicles. */
function stripFrontmatter(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return text
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text)
  return match === null ? text : text.slice(match[0].length)
}

function optionalString(id, field, value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw roleError(id, `"${field}" must be a non-empty string`)
  }
  return value
}

function readRolePrompt(id, spec, root) {
  const hasPrompt = spec.prompt !== undefined
  const hasSource = spec.source !== undefined
  if (hasPrompt === hasSource) {
    throw roleError(id, 'define exactly one of "prompt" or "source"')
  }
  if (hasPrompt) {
    if (typeof spec.prompt !== 'string' || spec.prompt.trim() === '') {
      throw roleError(id, '"prompt" must be a non-empty string')
    }
    return spec.prompt.trim()
  }
  if (typeof spec.source !== 'string' || spec.source.trim() === '') {
    throw roleError(id, '"source" must be a non-empty path')
  }
  const source = isAbsolute(spec.source) ? spec.source : resolve(root, spec.source)
  let file = source
  try {
    if (statSync(source).isDirectory()) file = resolve(source, 'PERSONA.md')
    const text = stripFrontmatter(readFileSync(file, 'utf8')).trim()
    if (text === '') throw roleError(id, `source "${file}" is empty`)
    return text
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('kagari-spawn role ')) throw error
    throw roleError(id, `cannot read source "${source}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Load and validate the configured roles.
 * @param {unknown} raw - the `roles` config object.
 * @returns {Map<string, Readonly<object>>} roles by id.
 */
export function loadRoles(raw, options = {}) {
  if (raw === undefined) return new Map()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('kagari-spawn: "roles" must be an object keyed by role id')
  }
  const root = options.root === undefined ? PRESET_ROOT : resolve(PRESET_ROOT, options.root)
  const roles = new Map()
  for (const [id, spec] of Object.entries(raw)) {
    if (id.trim() === '') throw new Error('kagari-spawn: role id must be non-empty')
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw roleError(id, 'definition must be an object')
    }
    const backend = spec.backend ?? 'internal'
    if (typeof backend !== 'string' || backend === ''
      || (backend !== 'internal' && !backend.startsWith('agentport:'))) {
      throw roleError(id, '"backend" must be "internal" or "agentport:<adapter>"')
    }
    if (backend.startsWith('agentport:') && backend.length === 'agentport:'.length) {
      throw roleError(id, '"backend" must name an AgentPort adapter')
    }
    const channel = spec.channel ?? defaultChannel(backend)
    if (!ROLE_CHANNELS.includes(channel)) {
      throw roleError(id, `"channel" must be one of ${ROLE_CHANNELS.join(', ')}`)
    }
    const maxDepth = spec.maxDepth
    if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
      throw roleError(id, '"maxDepth" must be a non-negative safe integer')
    }
    const skillFilter = spec.skillFilter
    if (skillFilter !== undefined
      && (skillFilter === null || typeof skillFilter !== 'object' || Array.isArray(skillFilter))) {
      throw roleError(id, '"skillFilter" must be an object')
    }
    const externalRole = backend !== 'internal'
    if (externalRole && spec.preset !== undefined) {
      throw roleError(id, 'external roles do not use "preset"; the AgentPort harness owns the agent assembly')
    }
    if (externalRole && maxDepth !== undefined) {
      throw roleError(id, 'external roles do not use "maxDepth"; the AgentPort harness owns depth')
    }
    if (externalRole && skillFilter !== undefined && skillFilter.deny !== undefined) {
      throw roleError(id, 'external roles only support "skillFilter.allow"')
    }
    const description = optionalString(id, 'description', spec.description)
    const name = optionalString(id, 'name', spec.name)
    roles.set(id, Object.freeze({
      id,
      prompt: readRolePrompt(id, spec, root),
      channel,
      backend,
      ...(optionalString(id, 'model', spec.model) === undefined
        ? {}
        : { model: spec.model }),
      ...(optionalString(id, 'cwd', spec.cwd) === undefined ? {} : { cwd: spec.cwd }),
      ...(optionalString(id, 'preset', spec.preset) === undefined
        ? {}
        : { preset: spec.preset }),
      ...(description === undefined ? {} : { description }),
      ...(name === undefined ? {} : { name }),
      ...(maxDepth === undefined ? {} : { maxDepth }),
      ...(skillFilter === undefined ? {} : { skillFilter }),
    }))
  }
  return roles
}

/**
 * Render one role into the spawn request's prompt channels.
 * @param {Readonly<object>} role - a role from {@link loadRoles}.
 * @param {string} task - the caller's task text.
 * @param {Readonly<Record<string, unknown>>} capabilities - spawn provider caps.
 * @returns {{ prompt: string, systemPrompt?: string, appendSystemPrompt?: string }}
 */
export function renderRolePrompt(role, task, capabilities = {}) {
  if (role.channel === 'user') {
    return { prompt: `${role.prompt}\n\n${task}` }
  }
  const capability = role.channel === 'system' ? 'systemPrompt' : 'appendSystemPrompt'
  if (capabilities[capability] !== true) {
    throw new Error(
      `kagari-spawn role "${role.id}": channel "${role.channel}" requires the spawn provider to advertise "${capability}"; use channel "user" or update the host`,
    )
  }
  return role.channel === 'system'
    ? { prompt: task, systemPrompt: role.prompt }
    : { prompt: task, appendSystemPrompt: role.prompt }
}

/**
 * Describe configured roles for the spawn tool description.
 * @param {ReadonlyMap<string, object>} roles - loaded roles.
 * @returns {string} a sentence naming the available role ids.
 */
export function describeRoles(roles) {
  if (roles.size === 0) return 'No roles are configured.'
  return `Configured roles: ${[...roles.keys()].join(', ')}.`
}
