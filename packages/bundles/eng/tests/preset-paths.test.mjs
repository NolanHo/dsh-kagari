import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'

const presetUrl = new URL('../preset.patch.yml', import.meta.url)
const localPlugins = [
  'plugins/wait-subagent/index.js',
  'plugins/subagent-failure-notice/index.js',
  'plugins/exit-guard/index.js',
  'plugins/mode-instructions/index.js',
]

test('local plugin rows resolve from the bundle, not the deployment home', async () => {
  const text = readFileSync(presetUrl, 'utf8')
  assert.doesNotMatch(text, /file:\/\/\/root\/\.dsh\/local-bundles/)
  for (const relative of localPlugins) {
    assert.match(text, new RegExp(`name: dsh-preset-eng/${relative.replaceAll('/', '\\/')}`))
    assert.ok(existsSync(new URL(`../${relative}`, import.meta.url)), relative)
    const module = await import(`dsh-preset-eng/${relative}`)
    assert.equal(typeof module.apply, 'function', relative)
  }
})
