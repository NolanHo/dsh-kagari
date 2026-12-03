/**
 * Host adapters for the subagent surface.
 *
 * The plugins in this preset were written against a host whose activation call took a
 * nested start request and whose service exposed `listChildren`. The current host
 * flattens the request into the activation spec and answers `listDescendants`, with the
 * direct children at depth 1. Both call shapes keep the same meaning, so each helper
 * prefers the host method that exists and otherwise falls back to the other spelling.
 * @module lib/subagents
 */

/**
 * One direct-child catalog entry.
 *
 * Only the fields these helpers read are described: the host catalog carries
 * more, and a wider type here would have to be kept in step with the host for
 * no gain.
 * @typedef {object} SubagentEntry
 * @property {string} id
 * @property {number} [depth]
 * @property {string} [parentId]
 * @property {string} [mode]
 * @property {string} [source]
 * @property {string} [activity]
 * @property {string} [label]
 * @property {string} [name]
 * @property {string} [path]
 */

/**
 * The slice of the preset context these helpers use.
 *
 * @typedef {object} LiveAgent
 * @property {string} [status]
 */

/**
 * @typedef {object} SubagentContext
 * @property {{ get?: (id: string) => LiveAgent | undefined }} [agents] live Agent registry
 * @property {any} [subagents] host subagent service
 */

/**
 * The cancellation primitive these helpers accept.
 *
 * `@types/node` is not part of this package's typecheck (the preset runs against
 * the host's globals), so the shape is described rather than imported.
 * @typedef {{ readonly aborted: boolean }} Cancellation
 */

import { isMnemonAgentId } from './mnemon.js'

/** Request keys this preset renders that only a host advertising them may receive. */
const CAPABILITY_KEYS = [
  ['systemPrompt', 'systemPrompt'],
  ['appendSystemPrompt', 'appendSystemPrompt'],
  ['maxDepth', 'depthLimit'],
]

/**
 * Flatten a nested start request into the activation spec the host expects.
 * @param {any} ctx - context carrying the subagent service.
 * @param {any} spec - provider, label, request, signal, and delivery.
 * @returns {any} the activation result.
 */
export function startActivation(ctx, spec) {
  const { request, ...rest } = spec
  if (request === undefined) return ctx.subagents.startActivation(rest)
  const capabilities = ctx.subagents.getProvider?.(spec.provider)?.capabilities ?? {}
  const flat = { ...rest, ...request }
  for (const [key, capability] of CAPABILITY_KEYS) {
    if (capabilities[capability] !== true) delete flat[key]
  }
  return ctx.subagents.startActivation(flat)
}

/**
 * Whether one direct child is running, decided the same way everywhere.
 *
 * Three surfaces asked this question with three different rules: the turn guard
 * OR-ed a live Agent with the catalog's stale `activity`, `list_agents` let the
 * live Agent win and fell back to activity only for an external child, and
 * `wait_agent` consulted the live Agent alone. A parent could therefore be held
 * in a turn by a child that `list_agents` called inactive — the "waiting, but
 * the list is empty" report.
 *
 * The live Agent is authoritative when it exists: it is the object whose status
 * the host actually updates, and the catalog's `activity` only says a Session
 * exists, not that a turn is open. Only an external child between turns has no
 * resident Agent, and there the catalog row is the only fact left — a native row
 * with no live Agent is inactive whatever its `activity` says.
 * @param {SubagentContext} ctx - context carrying `agents`.
 * @param {SubagentEntry} child - one direct-child catalog entry.
 * @returns {"running" | "inactive"} the shared answer.
 */
export function childStatus(ctx, child) {
  const live = ctx.agents?.get?.(child.id)
  if (live !== undefined) return live.status === 'running' ? 'running' : 'inactive'
  const external = child.mode === 'external' || child.source === 'external'
  return external && child.activity === 'running' ? 'running' : 'inactive'
}

/**
 * List a parent's direct children under either host surface.
 * @param {any} ctx - context carrying the subagent service.
 * @param {string} parentId - parent Session id.
 * @param {Cancellation} [signal] - optional cancellation.
 * @returns {Promise<SubagentEntry[]>} direct-child entries in catalog order.
 */
export async function directChildren(ctx, parentId, signal) {
  const descendants = ctx.subagents?.listDescendants
  if (typeof descendants === 'function') {
    const entries = await descendants.call(ctx.subagents, parentId, signal)
    return /** @type {SubagentEntry[]} */ (entries).filter(
      (entry) => entry.depth === 1 && entry.parentId === parentId && !isMnemonAgentId(entry.id),
    )
  }
  const entries = await ctx.subagents.listChildren(parentId, signal)
  return /** @type {SubagentEntry[]} */ (entries).filter((entry) => !isMnemonAgentId(entry.id))
}

/**
 * Resolve one caller-supplied child reference (durable session id, host agent
 * name, or unique catalog name/label) against a parent's direct children.
 *
 * Shared by `wait_agent`, `interrupt_agent`, and `send_message` so every
 * scheduler operation speaks the exact same addressing rules.
 * @param {any} ctx - context carrying `subagents`.
 * @param {any} caller - calling Agent.
 * @param {string} ref - session id or name.
 * @param {SubagentEntry[]} entries - caller's direct children.
 * @param {Cancellation} [signal] - optional cancellation.
 * @returns {Promise<string | undefined>} matched child session id, or undefined.
 */
export async function resolveChildRef(ctx, caller, ref, entries, signal) {
  const trimmed = typeof ref === 'string' ? ref.trim() : ''
  if (trimmed === '') return undefined
  const known = new Set(entries.map((entry) => entry.id))
  if (known.has(trimmed)) return trimmed
  if (typeof ctx.subagents?.resolveName === 'function') {
    try {
      const resolved = await ctx.subagents.resolveName(caller, trimmed, signal)
      if (typeof resolved === 'string' && known.has(resolved)) return resolved
    } catch {
      // Fall back to catalog name/label matching below.
    }
  }
  const byName = entries.filter((entry) => entry.name === trimmed || entry.path === trimmed)
  if (byName.length === 1) return byName[0].id
  if (byName.length > 1) {
    throw new Error(`ambiguous child name "${trimmed}" matches multiple direct children`)
  }
  const byLabel = entries.filter((entry) => entry.label === trimmed)
  if (byLabel.length === 1) return byLabel[0].id
  if (byLabel.length > 1) {
    throw new Error(`ambiguous child label "${trimmed}" matches multiple direct children`)
  }
  return undefined
}
