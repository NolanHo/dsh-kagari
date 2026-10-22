import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import KagariCompaction from '../src/compaction.js'
import { manualCompactionInstruction } from '../src/compaction-prompt.js'

const goal = {
  objective: 'finish the migration',
  phase: 'active',
  roundsStarted: 2,
  maxGoalRounds: 8,
  activation: 'armed',
}

class FakeLlm extends Service {
  calls = []

  constructor(ctx) {
    super(ctx, 'llm')
  }

  async *stream(options) {
    this.calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'checkpoint text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'checkpoint text' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FakeSessions extends Service {
  constructor(ctx) {
    super(ctx, 'sessions')
  }
}

class FakeTokenMeter extends Service {
  constructor(ctx) {
    super(ctx, 'tokenMeter')
  }
}

class FakeGoals extends Service {
  constructor(ctx) {
    super(ctx, 'goals')
  }

  get() {
    return goal
  }
}

const input = {
  messages: [{ role: 'user', content: [{ type: 'text', text: 'conversation history' }] }],
}

function agentFor(agentPreset = 'kagari') {
  return {
    session: {
      header: { agentPreset },
      requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }),
      toolHistory: () => [],
      id: `session-${agentPreset}`,
    },
    options: {},
  }
}

async function engineWith(auto = false) {
  const ctx = new Context()
  await ctx.plugin(FakeLlm)
  await ctx.plugin(FakeSessions)
  await ctx.plugin(FakeTokenMeter)
  await ctx.plugin(FakeGoals)
  await ctx.plugin(KagariCompaction, { auto, maxTokens: 256 })
  return { ctx, llm: ctx.llm, engine: ctx.compaction }
}

test('manual kagari compaction uses the durable goal in the prompt', async () => {
  const { ctx, llm, engine } = await engineWith()
  const original = BasicCompactionEngine.prototype.compactNow
  BasicCompactionEngine.prototype.compactNow = async function (agent, signal) {
    return this.summarize(input, agent, signal)
  }
  try {
    const result = await engine.compactNow(agentFor('kagari'), new AbortController().signal)
    assert.ok(result)
    const prompt = llm.calls.at(-1).messages.at(-1).content[0].text
    assert.match(prompt, /## Goal/)
    assert.match(prompt, /Objective: finish the migration/)
    assert.match(prompt, /Rounds: 2\/8/)
    assert.match(prompt, /durable goal/)
  } finally {
    BasicCompactionEngine.prototype.compactNow = original
    ctx.fiber.dispose()
  }
})

test('automatic compaction keeps the shipped prompt', async () => {
  const { ctx, llm, engine } = await engineWith()
  try {
    await engine.summarize(input, agentFor('kagari'))
    const prompt = llm.calls.at(-1).messages.at(-1).content[0].text
    assert.match(prompt, /You are now acting as a compaction engine/)
    assert.doesNotMatch(prompt, /durable goal/)
    assert.doesNotMatch(prompt, /finish the migration/)
  } finally {
    ctx.fiber.dispose()
  }
})

test('manual compaction outside kagari keeps the shipped prompt', async () => {
  const { ctx, llm, engine } = await engineWith()
  const original = BasicCompactionEngine.prototype.compactNow
  BasicCompactionEngine.prototype.compactNow = async function (agent, signal) {
    return this.summarize(input, agent, signal)
  }
  try {
    await engine.compactNow(agentFor('eng'), new AbortController().signal)
    const prompt = llm.calls.at(-1).messages.at(-1).content[0].text
    assert.match(prompt, /You are now acting as a compaction engine/)
    assert.doesNotMatch(prompt, /durable goal/)
  } finally {
    BasicCompactionEngine.prototype.compactNow = original
    ctx.fiber.dispose()
  }
})

test('manual prompt renders a missing goal as none', () => {
  const prompt = manualCompactionInstruction(undefined)
  assert.match(prompt, /## Goal\n- \(none\)/)
  assert.match(prompt, /## Next Step/)
})
