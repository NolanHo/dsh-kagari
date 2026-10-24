import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../presets/kagari/plugins/wait/index.js'

const agent = { id: 'agent-1', session: { header: { id: 'session-1' } } }
const exec = signal => ({ agent, callId: 'call-1', signal: signal ?? new AbortController().signal })

function harness(options = {}) {
  const tools = new Map()
  const jobs = []
  const runs = []
  let index = 0
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    workingDirectory: { ensure: async () => options.cwd ?? process.cwd() },
    shellEnv: { collect: () => ({}) },
    get(name) {
      return name === 'jobs' ? { start() { jobs.push('start') } } : undefined
    },
    shell: {
      resolve(request) {
        return { ...request, timeoutMs: request.timeoutMs ?? 120_000, workdir: request.workdir ?? process.cwd() }
      },
      async execute(spec) {
        runs.push(spec)
        const planned = options.results?.[Math.min(index, options.results.length - 1)]
        index += 1
        if (options.throwOnExecute === true) throw new Error('probe failed to start')
        const value = planned ?? { exitCode: 0, stdout: '', stderr: '' }
        return {
          result: async () => ({
            exitCode: value.exitCode ?? 0,
            signal: value.signal ?? null,
            timedOut: value.timedOut ?? false,
            aborted: value.aborted ?? false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: value.stdout ?? '', truncated: false },
            stderr: { text: value.stderr ?? '', truncated: false },
          }),
        }
      },
    },
  }
  apply(ctx)
  return { tools, jobs, runs }
}

test('waits for a file to reach a line count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kagari-wait-'))
  try {
    writeFileSync(join(dir, 'run.log'), 'step: 1\n')
    const h = harness({ cwd: dir })
    const pending = h.tools.get('wait_for').execute({
      condition: { kind: 'file', path: 'run.log', minLines: 3 },
      timeout_ms: 5_000,
      interval_ms: 250,
    }, exec())
    setTimeout(() => appendFileSync(join(dir, 'run.log'), 'step: 2\nstep: 3\n'), 100)
    const out = await pending
    assert.equal(out.satisfied, true)
    assert.equal(out.timedOut, false)
    assert.equal(out.aborted, false)
    assert.equal(out.kind, 'file')
    assert.ok(out.attempts >= 2)
    assert.ok(out.waitedMs >= 0)
    assert.equal(out.last.exists, true)
    assert.ok(out.last.lineCount >= 3)
    assert.match(h.tools.get('wait_for').output.render({}, out)[0].text, /satisfied/)
    assert.deepEqual(h.jobs, [], 'wait_for must not create a job')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waits for a literal substring and an absolute path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kagari-wait-'))
  try {
    const file = join(dir, 'probe.txt')
    writeFileSync(file, 'warming up\n')
    const h = harness({ cwd: tmpdir() })
    const pending = h.tools.get('wait_for').execute({
      condition: { kind: 'file', path: file, contains: 'READY' },
      timeout_ms: 5_000,
      interval_ms: 250,
    }, exec())
    setTimeout(() => appendFileSync(file, 'READY\n'), 100)
    const out = await pending
    assert.equal(out.satisfied, true)
    assert.equal(out.last.path, file)
    assert.ok(out.last.bytes >= 'warming up\nREADY\n'.length)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waits for a path to disappear', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kagari-wait-'))
  try {
    const file = join(dir, 'lock')
    writeFileSync(file, '')
    const h = harness({ cwd: dir })
    const pending = h.tools.get('wait_for').execute({
      condition: { kind: 'file', path: 'lock', exists: false },
      timeout_ms: 5_000,
      interval_ms: 250,
    }, exec())
    setTimeout(() => unlinkSync(file), 100)
    const out = await pending
    assert.equal(out.satisfied, true)
    assert.equal(out.last.exists, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports a timeout for a file that never appears', async () => {
  const h = harness({ cwd: tmpdir() })
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'file', path: 'kagari-wait-definitely-missing.log' },
    timeout_ms: 300,
    interval_ms: 250,
  }, exec())
  assert.equal(out.satisfied, false)
  assert.equal(out.timedOut, true)
  assert.equal(out.aborted, false)
  assert.ok(out.attempts >= 1)
  assert.equal(out.last.exists, false)
  assert.match(h.tools.get('wait_for').output.render({}, out)[0].text, /timed out/)
})

test('aborts a wait through the execution signal', async () => {
  const h = harness({ cwd: tmpdir() })
  const controller = new AbortController()
  const pending = h.tools.get('wait_for').execute({
    condition: { kind: 'file', path: 'kagari-wait-missing.log' },
    timeout_ms: 5_000,
    interval_ms: 250,
  }, exec(controller.signal))
  setTimeout(() => controller.abort(), 60)
  const out = await pending
  assert.equal(out.satisfied, false)
  assert.equal(out.aborted, true)
  assert.equal(out.timedOut, false)
})

test('waits for a probe command exit code and reports its output', async () => {
  const results = [
    { exitCode: 1, stdout: 'step: 1\n' },
    { exitCode: 1, stdout: 'step: 2\n' },
    { exitCode: 0, stdout: 'step: 3\n' },
  ]
  const h = harness({ results })
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'command', command: 'grep -c step: /tmp/run.log', expectExit: 0 },
    timeout_ms: 5_000,
    interval_ms: 250,
  }, exec())
  assert.equal(out.satisfied, true)
  assert.equal(out.attempts, 3)
  assert.equal(out.last.exitCode, 0)
  assert.match(out.last.stdoutTail, /step: 3/)
  assert.equal(h.runs.length, 3)
  assert.equal(h.runs[0].timeoutMs, 30_000, 'each probe command has its own bounded timeout')
  assert.deepEqual(h.jobs, [])
})

test('waits for a probe command stdout regex', async () => {
  const h = harness({
    results: [
      { exitCode: 1, stdout: 'waiting\n' },
      { exitCode: 3, stdout: 'ready now\n' },
    ],
  })
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'command', command: 'cat state', expectRegex: '^ready' },
    timeout_ms: 5_000,
    interval_ms: 250,
  }, exec())
  assert.equal(out.satisfied, true)
  assert.equal(out.attempts, 2)
  assert.equal(out.last.exitCode, 3)
})

test('requires every stated command clause to hold', async () => {
  const h = harness({ results: [{ exitCode: 1, stdout: 'ready\n' }] })
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'command', command: 'cat state', expectExit: 0, expectRegex: '^ready' },
    timeout_ms: 300,
    interval_ms: 250,
  }, exec())
  assert.equal(out.satisfied, false)
  assert.equal(out.timedOut, true)
  assert.equal(out.last.exitCode, 1)
  assert.match(out.last.stdoutTail, /ready/)
})

test('keeps polling when a probe command cannot start', async () => {
  const h = harness({ throwOnExecute: true })
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'command', command: 'missing-binary' },
    timeout_ms: 300,
    interval_ms: 250,
  }, exec())
  assert.equal(out.satisfied, false)
  assert.equal(out.timedOut, true)
  assert.match(out.last.stderrTail, /probe failed to start/)
})

test('waits for a pid to exit and times out on a live pid', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)'], { stdio: 'ignore' })
  await new Promise(resolve => child.once('exit', resolve))
  const exited = harness()
  const goneOut = await exited.tools.get('wait_for').execute({
    condition: { kind: 'pid', pid: child.pid },
    timeout_ms: 5_000,
    interval_ms: 250,
  }, exec())
  assert.equal(goneOut.satisfied, true)
  assert.equal(goneOut.last.pid, child.pid)
  assert.equal(goneOut.last.alive, false)

  const live = harness()
  const liveOut = await live.tools.get('wait_for').execute({
    condition: { kind: 'pid', pid: process.pid },
    timeout_ms: 300,
    interval_ms: 250,
  }, exec())
  assert.equal(liveOut.satisfied, false)
  assert.equal(liveOut.timedOut, true)
  assert.equal(liveOut.last.alive, true)
})

test('sleeps through a scheduler-owned delay', async () => {
  const h = harness()
  const out = await h.tools.get('wait_for').execute({
    condition: { kind: 'sleep', ms: 150 },
    timeout_ms: 5_000,
  }, exec())
  assert.equal(out.satisfied, true)
  assert.equal(out.attempts, 1)
  assert.ok(out.waitedMs >= 150)
  assert.equal(out.last.ms, 150)

  const bounded = harness()
  const boundedOut = await bounded.tools.get('wait_for').execute({
    condition: { kind: 'sleep', ms: 5_000 },
    timeout_ms: 200,
  }, exec())
  assert.equal(boundedOut.satisfied, false)
  assert.equal(boundedOut.timedOut, true)
  assert.ok(boundedOut.waitedMs < 1_000)
})

test('rejects malformed conditions and options before polling', async () => {
  const h = harness({ cwd: tmpdir() })
  const wait = h.tools.get('wait_for')
  await assert.rejects(wait.execute({ condition: { kind: 'bogus' } }, exec()), /condition.kind" must be one of/)
  await assert.rejects(wait.execute({ condition: { kind: 'file' } }, exec()), /condition.path must be a non-empty string/)
  await assert.rejects(
    wait.execute({ condition: { kind: 'file', path: 'x', exists: false, minLines: 2 } }, exec()),
    /cannot be combined with "minLines" or "contains"/,
  )
  await assert.rejects(
    wait.execute({ condition: { kind: 'command', command: 'true', expectRegex: '(' } }, exec()),
    /not a valid regular expression/,
  )
  await assert.rejects(wait.execute({ condition: { kind: 'pid', pid: 0 } }, exec()), /condition.pid/)
  await assert.rejects(wait.execute({ condition: { kind: 'sleep', ms: -1 } }, exec()), /condition.ms/)
  await assert.rejects(
    wait.execute({ condition: { kind: 'file', path: 'x' }, timeout_ms: -1 }, exec()),
    /"timeout_ms" must be a non-negative integer/,
  )
  const clamped = await wait.execute({
    condition: { kind: 'sleep', ms: 0 },
    interval_ms: 10,
    timeout_ms: 1_000,
  }, exec())
  assert.equal(clamped.satisfied, true)
  assert.deepEqual(h.runs, [])
})
