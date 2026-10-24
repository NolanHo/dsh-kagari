/**
 * Model alias catalog for `kagari-spawn`.
 *
 * An alias pins the dispatch backend, the product model id, and the reasoning
 * effort. Callers select a role or an alias; they never select a backend.
 *
 * - No `backend` (or `backend: internal`) is an internal alias: it requires the
 *   native LLM `provider` and feeds `agentOptions.{provider,model}`.
 * - `backend: agentport:<adapter>[:<harness>]` is an external alias: it names
 *   the AgentPort adapter product model id, never a `provider`, and its effort
 *   rides in the per-call AgentPort envelope.
 *
 * Validation runs once when the preset loads, so an omitted or misspelled
 * value fails the composition instead of inheriting a provider default.
 */

/** Backend string used when an alias or role declares no backend. */
export const INTERNAL_BACKEND = 'internal'

/** Characters allowed in an AgentPort adapter or harness id. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function optionError(label, message) {
  return new Error(`kagari-spawn ${label}: ${message}`)
}

/**
 * Parse and validate a backend reference.
 * @param {unknown} raw - the configured `backend` value.
 * @param {string} label - the owner ("model alias \"x\"" or "role \"x\"") for diagnostics.
 * @returns {{backend: string, external: boolean, adapter?: string, harness?: string}}
 */
export function parseBackend(raw, label) {
  if (raw === undefined) return { backend: INTERNAL_BACKEND, external: false }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw optionError(label, '"backend" must be "internal" or "agentport:<adapter>[:<harness>]"')
  }
  const value = raw.trim()
  if (value === INTERNAL_BACKEND) return { backend: INTERNAL_BACKEND, external: false }
  const parts = value.split(':')
  if (parts[0] !== 'agentport') {
    throw optionError(label, '"backend" must be "internal" or "agentport:<adapter>[:<harness>]"')
  }
  const adapter = parts[1]
  if (adapter === undefined || adapter === '') {
    throw optionError(label, '"backend" must name an AgentPort adapter')
  }
  const harnessParts = parts.slice(2)
  if (adapter.trim() !== adapter || !SEGMENT.test(adapter)
    || harnessParts.some(segment => segment.trim() !== segment || !SEGMENT.test(segment))) {
    throw optionError(label, `invalid external backend "${value}"`)
  }
  return {
    backend: value,
    external: true,
    adapter,
    ...(harnessParts.length === 0 ? {} : { harness: harnessParts.join(':') }),
  }
}

function optionalEffort(raw, label) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw optionError(label, '"reasoningEffort" must be a non-empty string')
  }
  return raw.trim()
}

function optionalMaxTokens(raw, label) {
  if (raw === undefined) return undefined
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw optionError(label, '"maxTokens" must be a positive safe integer')
  }
  return raw
}

/**
 * Load and validate the `models` alias table.
 * @param {unknown} raw - the configured `models` list.
 * @returns {Map<string, Readonly<object>>} resolved aliases by alias id.
 */
export function loadModelCatalog(raw) {
  const catalog = new Map()
  if (raw === undefined) return catalog
  if (!Array.isArray(raw)) throw new Error('kagari-spawn: "models" must be an array of alias entries')
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('kagari-spawn: each "models" entry must be an object')
    }
    if (typeof entry.alias !== 'string' || entry.alias.trim() === '') {
      throw new Error('kagari-spawn: each "models" entry must define a non-empty "alias"')
    }
    const alias = entry.alias.trim()
    const label = `model alias "${alias}"`
    const backend = parseBackend(entry.backend, label)
    if (backend.external) {
      if (entry.provider !== undefined) {
        throw optionError(label, `external aliases must not set "provider"; backend "${backend.backend}" owns routing`)
      }
      if (typeof entry.model !== 'string' || entry.model.trim() === '') {
        throw optionError(label, 'external aliases must define a non-empty "model" (product model id)')
      }
      if (entry.maxTokens !== undefined) {
        throw optionError(label, 'external aliases do not set "maxTokens"; the harness owns output limits')
      }
    } else if (typeof entry.provider !== 'string' || entry.provider.trim() === ''
      || typeof entry.model !== 'string' || entry.model.trim() === '') {
      throw new Error('kagari-spawn: each "models" entry must define non-empty "alias", "provider", and "model"')
    }
    if (catalog.has(alias)) throw new Error(`kagari-spawn: duplicate model alias "${alias}"`)
    const reasoningEffort = optionalEffort(entry.reasoningEffort, label)
    const maxTokens = optionalMaxTokens(entry.maxTokens, label)
    catalog.set(alias, Object.freeze({
      alias,
      external: backend.external,
      backend: backend.backend,
      ...(backend.external
        ? { adapter: backend.adapter, ...(backend.harness === undefined ? {} : { harness: backend.harness }) }
        : { provider: entry.provider.trim() }),
      model: entry.model.trim(),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    }))
  }
  return catalog
}

/**
 * Resolve one alias, failing loud with the configured alternatives.
 * @param {ReadonlyMap<string, object>} catalog - a catalog from {@link loadModelCatalog}.
 * @param {string} alias - the requested alias.
 * @returns {Readonly<object>} the resolved alias entry.
 */
export function resolveModel(catalog, alias) {
  const entry = catalog.get(alias)
  if (entry !== undefined) return entry
  const allowed = [...catalog.keys()].join(', ')
  throw new Error(`unknown model alias "${alias}" (allowed: ${allowed === '' ? '(none configured)' : allowed})`)
}

/**
 * Shape a resolved alias into native `agentOptions`.
 * @param {Readonly<object>} entry - an internal alias entry.
 * @param {string | undefined} reasoningEffort - effective effort; defaults to the alias effort.
 * @returns {{provider: string, model: string, reasoningEffort?: string, maxTokens?: number}}
 */
export function internalModelOptions(entry, reasoningEffort = entry.reasoningEffort) {
  return {
    provider: entry.provider,
    model: entry.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
  }
}

/**
 * Shape a resolved alias into the per-call AgentPort model envelope.
 * @param {Readonly<object>} entry - an external alias entry.
 * @param {string | undefined} reasoningEffort - effective effort; defaults to the alias effort.
 * @returns {{model: string, reasoningEffort?: string}}
 */
export function externalModelOptions(entry, reasoningEffort = entry.reasoningEffort) {
  return {
    model: entry.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/**
 * Render one resolved dispatch as `backend model, effort <id>`.
 * @param {Readonly<object> | undefined} entry - a resolved alias entry.
 * @param {string | undefined} reasoningEffort - effective effort; defaults to the alias effort.
 * @returns {string} a one-line dispatch description.
 */
export function describeEntry(entry, reasoningEffort = entry?.reasoningEffort) {
  if (entry === undefined) return `${INTERNAL_BACKEND} (provider default)`
  const effort = reasoningEffort === undefined ? '' : `, effort ${reasoningEffort}`
  return `${entry.backend} ${entry.model}${effort}`
}
