/**
 * `kagari-read` — the scheduler's read operation.
 *
 * Waits on one or more direct child sessions and returns the first terminal
 * fact plus the child's own verbatim closing message. A child that already
 * settled is read from its session log; a live child is observed through the
 * scoped `subagent/end` event. One call is bounded (default and maximum
 * 600000 ms) and returns the ids still running.
 *
 * The host's settlement notification remains independent: this tool returns
 * the same facts, it does not suppress the notice. That suppression is a
 * later scheduler seam, not a property of this plugin.
 */

export const name = 'kagari-read'

export const inject = ['tools', 'subagents', 'agents', 'sessionPersistence']

const MAX_WAIT_MS = 600_000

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

/** Terminal fact derived from one `subagent/end` observation. */
export function factOfEnd(info) {
  const stopReason = typeof info?.stopReason === 'string' ? info.stopReason : 'unknown'
  return {
    sessionId: String(info?.id ?? ''),
    outcome: stopReason === 'completed' ? 'success' : 'failure',
    stopReason,
    output: textOf(info?.lastAssistantMessage),
  }
}

/**
 * Read a child's durable log for its latest terminal turn.
 * @returns `{ found, fact }`; `found` is false when no turn has ended yet.
 */
export async function readTerminal(ctx, id, signal) {
  const handle = await ctx.sessionPersistence.open(id, 'read', { signal })
  try {
    const { events } = await handle.read({ signal })
    let output = ''
    let lastEnd
    for (const event of events) {
      if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content)
        if (text !== '') output = text
      } else if (event.type === 'turn/end') {
        lastEnd = event.data
      }
    }
    if (lastEnd === undefined) return { found: false, fact: undefined }
    const reason = lastEnd.reason ?? {}
    const stopReason = typeof reason.kind === 'string' ? reason.kind : 'unknown'
    const fact = {
      sessionId: id,
      outcome: stopReason === 'completed' ? 'success' : 'failure',
      stopReason,
      output,
    }
    if (reason.kind === 'error' && reason.error !== null && typeof reason.error === 'object') {
      const message = typeof reason.error.message === 'string' ? reason.error.message : String(reason.error)
      fact.diagnostic = message
    }
    return { found: true, fact }
  } finally {
    await handle.close()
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
    lines.push(`${result.sessionId}: ${result.outcome} (${result.stopReason})`)
    if (result.diagnostic !== undefined) lines.push(`diagnostic: ${result.diagnostic}`)
    if (result.output !== '') lines.push('', result.output)
  }
  if (value.running.length > 0) lines.push('', `still running: ${value.running.join(', ')}`)
  if (value.timedOut) lines.push('', 'read timed out; the listed sessions are still running')
  return lines.length === 0 ? 'nothing settled' : lines.join('\n')
}

export function apply(ctx) {
  /** Latest terminal observation received while this plugin has been mounted. */
  const settled = new Map()

  ctx.effect(() => ctx.on('subagent/end', (info) => {
    const id = info?.id
    if (typeof id === 'string') settled.set(id, factOfEnd(info))
  }), 'kagari-read.settlement')

  ctx.tools.register({
    name: 'subagent_read',
    description:
      'Read one or more direct child sessions. Waits until ANY target settles, then returns the terminal reason and the child\'s own verbatim closing message; ids still running are listed so another call can wait for them. Also returns immediately for targets that already settled. One call is bounded (default and maximum 600000 ms). The scheduler\'s settlement notification is independent; this tool does not suppress it.',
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
                outcome: { type: 'string' },
                stopReason: { type: 'string' },
                output: { type: 'string' },
                diagnostic: { type: 'string' },
              },
            },
          },
          running: { type: 'array', items: { type: 'string' } },
          timedOut: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ids = [...new Set(Array.isArray(args.subagent_ids) ? args.subagent_ids : [])]
      if (ids.length === 0) throw new Error('subagent_read requires a non-empty subagent_ids array')
      const parent = exec.agent
      if (parent === undefined) throw new Error('subagent_read requires a calling agent')

      const children = await ctx.subagents.listChildren(parent.id, exec.signal)
      const known = new Set(children.map(entry => entry.id))
      const unknown = ids.filter(id => !known.has(id))
      if (unknown.length > 0) {
        throw new Error(`subagent_read: not a direct child of this agent: ${unknown.join(', ')}`)
      }

      const results = []
      const pending = new Set()
      for (const id of ids) {
        const observed = settled.get(id)
        if (observed !== undefined) {
          results.push(observed)
          continue
        }
        if (statusOf(ctx, id) === 'running') {
          pending.add(id)
          continue
        }
        const terminal = await readTerminal(ctx, id, exec.signal)
        if (terminal.found) results.push(terminal.fact)
        else pending.add(id)
      }

      if (results.length > 0 || pending.size === 0) {
        return { results, running: [...pending], timedOut: false }
      }

      const timeoutMs = typeof args.timeout_ms === 'number' && args.timeout_ms > 0
        ? Math.min(args.timeout_ms, MAX_WAIT_MS)
        : MAX_WAIT_MS

      return await new Promise((resolve) => {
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
          results.push(factOfEnd(info))
          finish({ results, running: [...pending], timedOut: false })
        }

        // The event may have landed between the initial scan and this listener.
        for (const id of [...pending]) {
          const observed = settled.get(id)
          if (observed === undefined) continue
          pending.delete(id)
          results.push(observed)
        }
        if (results.length > 0 || pending.size === 0) {
          finish({ results, running: [...pending], timedOut: false })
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
