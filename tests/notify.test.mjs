import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/notify/index.js'

function harness() {
  const tools = new Map()
  const notices = []
  let eventListener
  let readResult = { chunks: [], next: 0, lossy: false }
  const job = {
    id: 'bash-1',
    kind: 'bash',
    label: 'build',
    owner: 'owner',
    status: 'running',
    output: { total: 0, earliest: 0 },
  }
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    jobs: {
      events: {
        subscribe(_filter, listener) {
          eventListener = listener
          return () => { eventListener = undefined }
        },
      },
      get(id, caller) {
        if (id !== 'bash-1' || (caller !== undefined && caller !== 'owner')) throw new Error('unknown job')
        return job
      },
      readAt() { return readResult },
      async wait() { return job },
    },
    agents: {
      get(id) {
        if (id !== 'owner') return undefined
        return {
          status: 'idle',
          followup(message) { notices.push(message) },
          steer(message) { notices.push(message) },
          inject(message) { notices.push(message) },
        }
      },
    },
    effect(run) { run(); return () => {} },
  }
  apply(ctx)
  return {
    tools,
    notices,
    fire: event => eventListener?.(event),
    setRead: value => { readResult = value },
  }
}

const exec = { agent: { id: 'owner' } }

test('attaches a policy and notifies on the output threshold', async () => {
  const h = harness()
  const out = await h.tools.get('job_notify').execute({ job_id: 'bash-1' }, exec)
  assert.deepEqual(out, { accepted: true, jobId: 'bash-1', target: 'owner' })
  h.setRead({ chunks: [{ text: 'x'.repeat(300), channel: 'stdout' }], next: 300, lossy: false })
  h.fire({ type: 'output', id: 'bash-1', owner: 'owner', total: 300 })
  assert.equal(h.notices.length, 1)
  const text = h.notices[0].content[0].text
  assert.match(text, /kagari job bash-1/)
  assert.match(text, /output threshold/)
  assert.equal(h.notices[0].source.kind, 'plugin:kagari-notify')
})

test('keyword triggers fire immediately', async () => {
  const h = harness()
  await h.tools.get('job_notify').execute({ job_id: 'bash-1', keywords: ['ERROR'] }, exec)
  h.setRead({ chunks: [{ text: 'ERROR: failed', channel: 'stderr' }], next: 13, lossy: false })
  h.fire({ type: 'output', id: 'bash-1', owner: 'owner', total: 13 })
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].content[0].text, /keyword "ERROR"/)
})

test('redirection and unknown jobs are handled', async () => {
  const h = harness()
  const out = await h.tools.get('job_notify').execute({ job_id: 'bash-1', notify_target: 'monitor' }, exec)
  assert.equal(out.target, 'monitor')
  const missing = await h.tools.get('job_notify').execute({ job_id: 'bash-404' }, exec)
  assert.deepEqual(missing, { accepted: false, jobId: 'bash-404', target: '' })
})

test('delivers the final settlement notice and releases the waiter', async () => {
  const h = harness()
  await h.tools.get('job_notify').execute({ job_id: 'bash-1' }, exec)
  h.fire({ type: 'settled', job: { id: 'bash-1', kind: 'bash', label: 'build', owner: 'owner', status: 'completed' }, cause: 'producer', awaited: false })
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].content[0].text, /trigger: settled/)
  assert.match(h.notices[0].content[0].text, /bash-1.*completed/)
})
