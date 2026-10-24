import assert from 'node:assert/strict'
import test from 'node:test'
import {
  describeEntry,
  externalModelOptions,
  internalModelOptions,
  loadModelCatalog,
  parseBackend,
  resolveModel,
} from '../presets/kagari/plugins/spawn/models.js'

test('loads internal and external aliases with backend, model, and effort', () => {
  const catalog = loadModelCatalog([
    { alias: 'fast', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high', maxTokens: 4096 },
    { alias: 'gpt', backend: 'agentport:omp', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    { alias: 'gpt-review', backend: 'agentport:omp:reviewer', model: 'gpt-6.1-sol' },
    { alias: 'plain', backend: 'internal', provider: 'p', model: 'm' },
  ])
  assert.equal(catalog.size, 4)
  assert.deepEqual(catalog.get('fast'), {
    alias: 'fast',
    external: false,
    backend: 'internal',
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
    maxTokens: 4096,
  })
  assert.deepEqual(catalog.get('gpt'), {
    alias: 'gpt',
    external: true,
    backend: 'agentport:omp',
    adapter: 'omp',
    model: 'gpt-6.1-sol',
    reasoningEffort: 'high',
  })
  assert.equal(catalog.get('gpt-review').harness, 'reviewer')
  assert.equal(catalog.get('plain').backend, 'internal')

  const resolved = resolveModel(catalog, 'gpt')
  assert.equal(resolved.model, 'gpt-6.1-sol')
  assert.throws(
    () => resolveModel(catalog, 'missing'),
    /unknown model alias "missing" \(allowed: fast, gpt, gpt-review, plain\)/,
  )
})

test('rejects malformed alias tables at load', () => {
  assert.throws(() => loadModelCatalog('nope'), /"models" must be an array/)
  assert.throws(() => loadModelCatalog([null]), /each "models" entry must be an object/)
  assert.throws(() => loadModelCatalog([{ provider: 'p', model: 'm' }]), /non-empty "alias"/)
  assert.throws(
    () => loadModelCatalog([{ alias: 'broken', provider: 'p' }]),
    /each "models" entry must define non-empty "alias", "provider", and "model"/,
  )
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', backend: 'agentport:omp', provider: 'p', model: 'm' }]),
    /external aliases must not set "provider"/,
  )
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', backend: 'agentport:omp' }]),
    /external aliases must define a non-empty "model"/,
  )
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', backend: 'agentport:omp', model: 'm', maxTokens: 100 }]),
    /external aliases do not set "maxTokens"/,
  )
  assert.throws(
    () => loadModelCatalog([
      { alias: 'dup', provider: 'p', model: 'm' },
      { alias: 'dup', provider: 'p', model: 'm' },
    ]),
    /duplicate model alias "dup"/,
  )
})

test('validates backend syntax and effort values', () => {
  assert.deepEqual(parseBackend(undefined, 'test'), { backend: 'internal', external: false })
  assert.deepEqual(parseBackend('internal', 'test'), { backend: 'internal', external: false })
  assert.deepEqual(parseBackend('agentport:omp', 'test'), {
    backend: 'agentport:omp',
    external: true,
    adapter: 'omp',
  })
  assert.deepEqual(parseBackend('agentport:omp:reviewer', 'test'), {
    backend: 'agentport:omp:reviewer',
    external: true,
    adapter: 'omp',
    harness: 'reviewer',
  })

  for (const backend of ['bogus', 'internal:extra', 'agentport:', 'agentport:omp:', 'agentport:o mp']) {
    assert.throws(
      () => loadModelCatalog([{ alias: 'x', backend, provider: 'p', model: 'm' }]),
      /"backend" must be "internal" or "agentport:<adapter>\[:<harness>\]"|must name an AgentPort adapter|invalid external backend/,
      backend,
    )
  }
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', provider: 'p', model: 'm', reasoningEffort: 3 }]),
    /"reasoningEffort" must be a non-empty string/,
  )
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', provider: 'p', model: 'm', reasoningEffort: '  ' }]),
    /"reasoningEffort" must be a non-empty string/,
  )
  assert.throws(
    () => loadModelCatalog([{ alias: 'x', provider: 'p', model: 'm', maxTokens: 0 }]),
    /"maxTokens" must be a positive safe integer/,
  )
})

test('shapes internal and external options with the effective effort', () => {
  const catalog = loadModelCatalog([
    { alias: 'fast', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high', maxTokens: 2048 },
    { alias: 'gpt', backend: 'agentport:omp', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
  ])
  const internal = catalog.get('fast')
  assert.deepEqual(internalModelOptions(internal), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
    maxTokens: 2048,
  })
  assert.deepEqual(internalModelOptions(internal, 'low'), {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'low',
    maxTokens: 2048,
  })
  const external = catalog.get('gpt')
  assert.deepEqual(externalModelOptions(external), {
    model: 'gpt-6.1-sol',
    reasoningEffort: 'high',
  })
  assert.deepEqual(externalModelOptions(external, 'low'), {
    model: 'gpt-6.1-sol',
    reasoningEffort: 'low',
  })
  assert.equal(describeEntry(undefined), 'internal (provider default)')
  assert.equal(describeEntry(external), 'agentport:omp gpt-6.1-sol, effort high')
  assert.equal(describeEntry(internal, 'low'), 'internal model-a, effort low')
})
