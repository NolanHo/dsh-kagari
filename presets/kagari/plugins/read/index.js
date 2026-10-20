/**
 * `kagari-read` — the scheduler's read operation.
 *
 * Waits on one or more direct child sessions and returns the first terminal
 * fact plus the child's own verbatim closing message. A child that already
 * settled is read from its session log; a live child is observed through the
 * scoped `subagent/end` event. One call is bounded (default and maximum
 * 600000 ms) and returns the ids still running.
 *
 * The kagari spawn path is caller-delivered, so no settlement notification is
 * pushed; this tool is the collection point for internal and external children.
 * External terminal facts and labels come from the AgentPort catalog; the
 * AgentPort tools remain available for raw send/wait. The host's own
 * notification path remains independent and is not suppressed by this tool.
 */

import { KAGARI_NAME_EVENT, readChildName } from '../lib/name.js'
import { markRead } from '../lib/state.js'

export const name = 'kagari-read'

export const inject = ['tools', 'subagents', 'agents', 'sessionPersistence']

const MAX_WAIT_MS = 600_000
/** Upper bound on unread settlement observations held by this plugin. */
const MAX_SETTLED = 256

/** Text blocks of one message, in order. */
export function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/** Map a dsh turn-end reason to the terminal stop reason vocabulary. */
function stopReasonOf(kind) {
  if (kind === 'completed' || kind === 'error' || kind === 'max-tokens') return kind
  if (kind === 'aborted' || kind === 'interrupted') return 'aborted'
  if (kind === 'blocked') return 'refusal'
  if (kind === 'forked') return 'completed'
  return 'error'
}

/** Normalize turn/end.reason.error (LlmFailure) into a TerminalFact failure. */
function failureOf(reason) {
  const error = reason?.error
  if (error === null || typeof error !== 'object') return undefined
  const failure = { message: typeof error.message === 'string' ? error.message : String(error) }
  if (typeof error.code === 'string' && error.code !== '') failure.code = error.code
  if (typeof error.status === 'number') failure.status = error.status
  if (typeof error.requestId === 'string' && error.requestId !== '') failure.requestId = error.requestId
  return failure
}

/** Sum TokenUsage fields across one epoch. */
function mergeUsage(total, usage) {
  if (usage === null || typeof usage !== 'object') return total
  const next = { ...(total ?? {}) }
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' && Number.isFinite(value)) next[key] = (next[key] ?? 0) + value
  }
  return next
}

/** Terminal fact derived from one `subagent/end` observation (no usage/failure). */
export function factOfEnd(info) {
  const stopReason = typeof info?.stopReason === 'string' ? info.stopReason : 'unknown'
  const output = textOf(info?.lastAssistantMessage)
  return {
    sessionId: String(info?.id ?? ''),
    outcome: stopReason === 'completed' && output !== '' ? 'success' : 'failure',
    stopReason,
    output,
  }
}

/**
 * Read a child's durable log for its latest terminal turn.
 * @returns `{ found, fact }`; `found` is false when no turn has ended yet.
 */
export async function readTerminal(ctx, id, signal) {
  const handle = await ctx.sessionPersistence.open(id, 'read', { signal })
  try {
    const { events } = await handle.read(0, undefined, { signal })
    let currentStart
    let currentOutput = ''
    let currentUsage
    let lastEnd
    let lastStart
    let lastOutput = ''
    let lastUsage
    let name
    for (const event of events) {
      if (event.type === KAGARI_NAME_EVENT) {
        if (typeof event.data?.title === 'string') name = event.data.title
        continue
      }
      if (event.type === 'turn/start') {
        currentStart = event
        currentOutput = ''
        currentUsage = undefined
        continue
      }
      if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content)
        if (text !== '') currentOutput = text
        currentUsage = mergeUsage(currentUsage, event.data?.usage)
        continue
      }
      if (event.type === 'turn/end') {
        lastEnd = event
        lastStart = currentStart
        lastOutput = currentOutput
        lastUsage = currentUsage
      }
    }
    if (lastEnd === undefined) return { found: false, fact: undefined }
    const reason = lastEnd.data?.reason ?? {}
    const stopReason = stopReasonOf(typeof reason.kind === 'string' ? reason.kind : 'unknown')
    const fact = {
      sessionId: id,
      outcome: lastOutput !== '' && stopReason === 'completed' ? 'success' : 'failure',
      stopReason,
      output: lastOutput,
    }
    if (name !== undefined) fact.name = name
    if (typeof lastEnd.data?.turn === 'number') fact.turn = lastEnd.data.turn
    const failure = failureOf(reason)
    if (failure !== undefined) fact.failure = failure
    if (lastUsage !== undefined) fact.usage = lastUsage
    if (lastStart !== undefined && typeof lastStart.time === 'number' && typeof lastEnd.time === 'number') {
      fact.wallClockMs = Math.max(0, lastEnd.time - lastStart.time)
    }
    return { found: true, fact }
  } finally {
    await handle.close()
  }
}

/** Convert an AgentPort catalog terminal fact into the read result shape. */
function terminalFact(terminal, id) {
  return {
    sessionId: terminal.sessionId ?? id,
    outcome: terminal.outcome,
    stopReason: terminal.stopReason,
    output: terminal.output,
    ...(terminal.failure === undefined ? {} : { failure: terminal.failure }),
    ...(terminal.turn === undefined ? {} : { turn: terminal.turn }),
    ...(terminal.usage === undefined ? {} : { usage: terminal.usage }),
    ...(terminal.wallClockMs === undefined ? {} : { wallClockMs: terminal.wallClockMs }),
  }
}

/** Terminal fact for a non-running child whose log has no readable completed turn. */
function noTerminalFact(id, error) {
  return {
    sessionId: id,
    outcome: 'failure',
    stopReason: 'error',
    output: '',
    failure: {
      message: error === undefined
        ? 'no terminal turn in the session log'
        : `session log unreadable: ${error instanceof Error ? error.message : String(error)}`,
    },
  }
}

function statusOf(ctx, id) {
  const agent = ctx.agents.get(id)
  if (agent === undefined) return 'absent'
  return agent.status === 'running' ? 'running' : 'idle'
}

function render(value) {
  const lines = []
  for (const result of value.results) {
    lines.push(`${result.sessionId}${result.name === undefined ? '' : ` (${result.name})`}: ${result.outcome} (${result.stopReason})`)
    if (result.wallClockMs !== undefined) lines.push(`wall clock: ${result.wallClockMs}ms`)
    if (result.failure !== undefined) {
      const code = result.failure.code === undefined ? '' : ` [${result.failure.code}]`
      lines.push(`failure${code}: ${result.failure.message}`)
    }
    if (result.output !== '') lines.push('', result.output)
  }
  if (value.running.length > 0) lines.push('', `still running: ${value.running.join(', ')}`)
  if (value.timedOut) lines.push('', 'read timed out; the listed sessions are still running')
  return lines.length === 0 ? 'nothing settled' : lines.join('\n')
}

export function apply(ctx) {
  /** Latest terminal observation received while this plugin has been mounted. */
  const settled = new Map()
  /** Mark only the children whose terminal fact this call actually returns. */
  const collected = (value) => {
    for (const result of value.results) markRead(result.sessionId)
    return value
  }

  ctx.effect(() => ctx.on('subagent/end', (info) => {
    const id = info?.id
    if (typeof id !== 'string') return
    settled.set(id, factOfEnd(info))
    while (settled.size > MAX_SETTLED) {
      const oldest = settled.keys().next().value
      if (oldest === undefined) break
      settled.delete(oldest)
    }
  }), 'kagari-read.settlement')

  ctx.tools.register({
    name: 'subagent_read',
    description:
      'Read one or more direct child sessions. Waits until ANY target settles, then returns the terminal reason and the child\'s own verbatim closing message; ids still running are listed so another call can wait for them. A target that is running a later turn is waited on rather than returning its previous settlement. One call is bounded (default and maximum 600000 ms). The caller-delivered kagari spawn pushes no settlement notice; this tool is the collection point.',
    parameters: {
      type: 'object',
      properties: {
        subagent_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Direct child session ids to read; watched concurrently, first settlement returns.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional maximum wait in milliseconds, capped at 600000; omit for the ceiling.',
        },
      },
      required: ['subagent_ids'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['results', 'running', 'timedOut'],
        properties: {
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['sessionId', 'outcome', 'stopReason', 'output'],
              properties: {
                sessionId: { type: 'string' },
                name: { type: 'string' },
                turn: { type: 'integer' },
                outcome: { type: 'string' },
                stopReason: { type: 'string' },
                output: { type: 'string' },
                failure: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    message: { type: 'string' },
                    code: { type: 'string' },
                    status: { type: 'number' },
                    requestId: { type: 'string' },
                  },
                },
                usage: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    inputTokens: { type: 'number' },
                    outputTokens: { type: 'number' },
                    totalTokens: { type: 'number' },
                    cacheReadTokens: { type: 'number' },
                    cacheWriteTokens: { type: 'number' },
                    reasoningTokens: { type: 'number' },
                  },
                },
                wallClockMs: { type: 'integer' },
              },
            },
          },
          running: { type: 'array', items: { type: 'string' } },
          timedOut: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Read ${Array.isArray(args?.subagent_ids) ? args.subagent_ids.length : 0} subagent(s)`,
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      return { card: 'generic', title: 'Subagent results', content: result.content }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ids = [...new Set(Array.isArray(args.subagent_ids) ? args.subagent_ids : [])]
      if (ids.length === 0) throw new Error('subagent_read requires a non-empty subagent_ids array')
      const parent = exec.agent
      if (parent === undefined) throw new Error('subagent_read requires a calling agent')

      const children = await ctx.subagents.listChildren(parent.id, exec.signal)
      const entries = new Map(children.map(entry => [entry.id, entry]))
      const known = new Set(entries.keys())
      const unknown = ids.filter(id => !known.has(id))
      if (unknown.length > 0) {
        throw new Error(`subagent_read: not a direct child of this agent: ${unknown.join(', ')}`)
      }
      /** Catalog terminal fact for an external AgentPort child, if present. */
      const catalogFact = (id) => {
        const terminal = entries.get(id)?.terminal
        return terminal === undefined ? undefined : terminalFact(terminal, id)
      }

      const results = []
      const pending = new Set()
      for (const id of ids) {
        if (statusOf(ctx, id) === 'running') {
          pending.add(id)
          continue
        }
        const catalog = catalogFact(id)
        if (catalog !== undefined) {
          results.push(catalog)
          settled.delete(id)
          continue
        }
        const observed = settled.get(id)
        if (observed !== undefined) {
          const terminal = await readTerminal(ctx, id, exec.signal).catch(() => ({ found: false }))
          results.push(terminal.found ? terminal.fact : observed)
          settled.delete(id)
          continue
        }
        const terminal = await readTerminal(ctx, id, exec.signal).catch(error => ({ found: false, error }))
        if (terminal.found) results.push(terminal.fact)
        else results.push(noTerminalFact(id, terminal.error))
      }

      if (results.length > 0 || pending.size === 0) {
        for (const result of results) {
          if (result.name === undefined) {
            const name = entries.get(result.sessionId)?.label
              ?? await readChildName(ctx, result.sessionId, exec.signal)
            if (name !== undefined) result.name = name
          }
        }
        return collected({ results, running: [...pending], timedOut: false })
      }

      const timeoutMs = typeof args.timeout_ms === 'number' && args.timeout_ms > 0
        ? Math.min(args.timeout_ms, MAX_WAIT_MS)
        : MAX_WAIT_MS

      return await new Promise(async (resolve) => {
        let finished = false
        let timer
        let off
        const onAbort = () => finish({ results: [], running: [...pending], timedOut: false })
        const finish = (value) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          off?.()
          exec.signal?.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const onEnd = (info) => {
          const id = info?.id
          if (typeof id !== 'string' || !pending.has(id)) return
          pending.delete(id)
          clearTimeout(timer)
          const catalog = catalogFact(id)
          const factPromise = catalog === undefined
            ? readTerminal(ctx, id, exec.signal)
                .then(terminal => terminal.found ? terminal.fact : factOfEnd(info))
                .catch(() => factOfEnd(info))
            : Promise.resolve(catalog)
          factPromise.then(fact => {
            settled.delete(id)
            results.push(fact)
            finish(collected({ results, running: [...pending], timedOut: false }))
          })
        }

        // The event may have landed between the initial scan and this listener.
        // A running child has started another turn, so its previous settlement
        // is stale and must not be returned.
        for (const id of [...pending]) {
          if (statusOf(ctx, id) === 'running') continue
          const catalog = catalogFact(id)
          if (catalog !== undefined) {
            pending.delete(id)
            settled.delete(id)
            results.push(catalog)
            continue
          }
          const observed = settled.get(id)
          if (observed === undefined) continue
          const terminal = await readTerminal(ctx, id, exec.signal).catch(() => ({ found: false }))
          pending.delete(id)
          settled.delete(id)
          results.push(terminal.found ? terminal.fact : observed)
        }
        if (results.length > 0 || pending.size === 0) {
          finish(collected({ results, running: [...pending], timedOut: false }))
          return
        }

        off = ctx.on('subagent/end', onEnd)
        timer = setTimeout(() => finish({ results: [], running: [...pending], timedOut: true }), timeoutMs)
        if (exec.signal !== undefined) {
          if (exec.signal.aborted) {
            onAbort()
            return
          }
          exec.signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
  })
}
