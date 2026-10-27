import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, name } from '../presets/kagari/plugins/discipline/index.js'

function section() {
  let registered
  apply({
    effect(run) {
      run()
      return () => {}
    },
    systemPrompt: {
      section(config) {
        registered = config
      },
    },
  })
  return registered
}

test('registers one scheduler-discipline prompt section', () => {
  const registered = section()
  assert.equal(name, 'kagari-discipline')
  assert.deepEqual(inject, ['systemPrompt'])
  assert.equal(registered.name, 'kagari:discipline')
  assert.equal(registered.order, 1)
  assert.ok(registered.text.length > 0)
})

test('states the independence-first parallelism policy', () => {
  // The prompt is hard-wrapped; compare against one line of prose.
  const body = section().text.replace(/\s+/g, ' ')
  // Roles that only work when the caller stays out of them.
  for (const token of ['tdd-tester', 'subagent review', '`scout`']) {
    assert.ok(body.includes(token), `missing independent role: ${token}`)
  }
  // Two or more pieces of work: delegate both, or keep the high-loss one.
  assert.match(body, /delegate both/i)
  assert.match(body, /information loss/i)
  // One piece of work: fill the waiting time with non-blocking work.
  assert.match(body, /advance research/i)
  // The lead still works; delegation is not relaying.
  assert.match(body, /never become a relay/i)
  assert.match(body, /do it yourself/i)
})
