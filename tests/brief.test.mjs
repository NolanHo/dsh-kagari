import assert from 'node:assert/strict'
import test from 'node:test'
import { briefAudit } from '../presets/kagari/plugins/lib/brief.js'

test('detects the five soft-brief headings', () => {
  const text = [
    'GLOBAL GOAL: make the build green',
    'ACCEPTANCE: `npm test` exits 0',
    'CONSTRAINTS: do not change public types',
    'SCOPE: src/ and test/',
    'INTERACTION: ask with QUESTION: when blocked',
  ].join('\n')
  assert.deepEqual(briefAudit(text), {
    goal: true, acceptance: true, constraints: true, scope: true, interaction: true,
  })
})

test('reports missing headings as false without blocking', () => {
  assert.deepEqual(briefAudit('just do the thing'), {
    goal: false, acceptance: false, constraints: false, scope: false, interaction: false,
  })
  assert.equal(briefAudit(undefined).goal, false)
})
