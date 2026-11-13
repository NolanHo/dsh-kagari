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

/** Request keys this preset renders that only a host advertising them may receive. */
const CAPABILITY_KEYS = [
  ['systemPrompt', 'systemPrompt'],
  ['appendSystemPrompt', 'appendSystemPrompt'],
  ['skillFilter', 'skillFilter'],
  ['maxDepth', 'depthLimit'],
]

/**
 * Flatten a nested start request into the activation spec the host expects.
 * @param ctx - context carrying the subagent service.
 * @param spec - provider, label, request, signal, and delivery.
 * @returns the activation result.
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
 * List a parent's direct children under either host surface.
 * @param ctx - context carrying the subagent service.
 * @param parentId - parent Session id.
 * @param signal - optional cancellation.
 * @returns direct-child entries in catalog order.
 */
export async function directChildren(ctx, parentId, signal) {
  const descendants = ctx.subagents?.listDescendants
  if (typeof descendants === 'function') {
    const entries = await descendants.call(ctx.subagents, parentId, signal)
    return entries.filter((entry) => entry.depth === 1 && entry.parentId === parentId)
  }
  return ctx.subagents.listChildren(parentId, signal)
}
