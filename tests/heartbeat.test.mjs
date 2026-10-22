import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildHeartbeat,
  foldHeartbeat,
  heartbeatDue,
} from '../presets/kagari/plugins/heartbeat/index.js'

const config = {
  firstIntervalMs: 600_000,
  intervalMs: 1_800_000,
  quietMs: 600_000,
  wakeBudget: 5,
}

test('folds the facts used by a heartbeat notice', () => {
  const folded = foldHeartbeat([
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'tool/call', time: 2000, data: { name: 'bash' } },
    {
      type: 'assistant/message',
      time: 3000,
      data: {
        message: { content: [{ type: 'text', text: 'working on it' }] },
        usage: { inputTokens: 10, outputTokens: 4 },
      },
    },
    { type: 'tool/call', time: 4000, data: { name: 'read' } },
  ])
  assert.equal(folded.lastTime, 4000)
  assert.equal(folded.lastTool, 'read')
  assert.equal(folded.lastAssistant, 'working on it')
  assert.deepEqual(folded.usage, { inputTokens: 10, outputTokens: 4 })
})

test('heartbeat due follows interval, previous beat, and quiet window', () => {
  const record = { startedAt: 0, lastBeatAt: 0 }
  assert.equal(heartbeatDue(record, config.firstIntervalMs, config, undefined), true)
  assert.equal(heartbeatDue(record, config.firstIntervalMs - 1, config, undefined), false)
  assert.equal(
    heartbeatDue({ startedAt: 0, lastBeatAt: config.intervalMs - 1 }, config.intervalMs, config, undefined),
    false,
  )
  assert.equal(
    heartbeatDue(record, config.firstIntervalMs, config, config.firstIntervalMs - config.quietMs + 1),
    false,
  )
  assert.equal(
    heartbeatDue(record, config.firstIntervalMs, config, config.firstIntervalMs - config.quietMs - 1),
    true,
  )
})

test('builds a facts-only notice with elapsed time and usage', () => {
  const notice = buildHeartbeat(
    { childId: 'child-1', startedAt: 0 },
    {
      lastTime: 3_500_000,
      lastTool: 'bash',
      lastAssistant: 'still running',
      usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
    },
    3_600_000,
    'notice-1',
  )
  assert.equal(notice.role, 'user')
  assert.equal(notice.id, 'notice-1')
  assert.equal(notice.source.kind, 'plugin:kagari-heartbeat')
  const text = notice.content[0].text
  assert.match(text, /running for 60m/)
  assert.match(text, /last tool: bash/)
  assert.match(text, /still running/)
  assert.match(text, /input=7 output=2 total=9/)
})
