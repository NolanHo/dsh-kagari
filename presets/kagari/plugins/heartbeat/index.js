/**
 * `kagari-heartbeat` — periodic fact notices for long-running children.
 *
 * A running child gets one heartbeat per interval (default 1h) when the parent
 * has not collected it recently (default quiet window 10min). The notice is
 * facts only: elapsed time, last activity, last tool, last assistant line and
 * accumulated usage. The first N notices wake the parent (followup when idle,
 * steer when running); after the wake budget they are injected without a wake.
 *
 * The plugin cannot suppress the framework's settlement notice; the heartbeat
 * covers the window before settlement.
 */

import { lastReadAt } from '../lib/state.js'

export const name = 'kagari-heartbeat'

export const inject = ['agents', 'sessionPersistence']

const DEFAULTS = {
  firstIntervalMs: 10 * 60 * 1000,
  intervalMs: 30 * 60 * 1000,
  quietMs: 10 * 60 * 1000,
  wakeBudget: 5,
  checkMs: 60 * 1000,
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

function bound(text, max = 400) {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

/** Fold the facts a heartbeat needs from a child session log. */
export function foldHeartbeat(events) {
  let lastTime
  let lastTool
  let lastAssistant = ''
  let usage
  for (const event of events) {
    if (typeof event.time === 'number') lastTime = event.time
    if (event.type === 'tool/call' && typeof event.data?.name === 'string') lastTool = event.data.name
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') lastAssistant = text
      const record = event.data?.usage
      if (record !== null && typeof record === 'object') {
        usage = { ...(usage ?? {}) }
        for (const [key, value] of Object.entries(record)) {
          if (typeof value === 'number' && Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value
        }
      }
    }
  }
  return {
    lastTime,
    lastTool,
    lastAssistant: bound(lastAssistant),
    usage,
  }
}

/** Whether this child is due for a heartbeat. */
export function heartbeatDue(record, now, config, readAt) {
  const first = !record.lastBeatAt
  const threshold = first ? (config.firstIntervalMs ?? config.intervalMs) : config.intervalMs
  if (now - record.startedAt < threshold) return false
  if (!first && now - record.lastBeatAt < config.intervalMs) return false
  if (readAt !== undefined && now - readAt < config.quietMs) return false
  return true
}

/** Build the parent-visible heartbeat message. */
export function buildHeartbeat(record, folded, now, randomId) {
  const elapsedMin = Math.max(1, Math.round((now - record.startedAt) / 60_000))
  const lines = [
    `kagari heartbeat: session ${record.childId} has been running for ${elapsedMin}m.`,
    '',
    ...folded.lastTime === undefined ? [] : [`- last activity: ${Math.max(0, Math.round((now - folded.lastTime) / 1000))}s ago`],
    ...folded.lastTool === undefined ? [] : [`- last tool: ${folded.lastTool}`],
    ...folded.lastAssistant === '' ? [] : [`- last assistant line: ${folded.lastAssistant}`],
    ...folded.usage === undefined ? [] : [
      `- usage: input=${folded.usage.inputTokens ?? 0} output=${folded.usage.outputTokens ?? 0}`
        + (folded.usage.totalTokens === undefined ? '' : ` total=${folded.usage.totalTokens}`),
    ],
    '',
    'This is a progress fact, not a request. Continue with independent work, read the child, or interrupt it.',
  ]
  const text = lines.join('\n')
  const summary = `kagari heartbeat: ${record.childId} running ${elapsedMin}m`
  return {
    role: 'user',
    id: randomId,
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:kagari-heartbeat', form: 'notice', summary },
  }
}

async function readFacts(ctx, childId, signal) {
  const handle = await ctx.sessionPersistence.open(childId, 'read', { signal })
  try {
    const { events } = await handle.read({ signal })
    return foldHeartbeat(events)
  } finally {
    await handle.close()
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  /** childId -> heartbeat record. */
  const children = new Map()
  let checking = false

  ctx.effect(() => ctx.on('subagent/start', (info) => {
    const id = info?.id
    if (typeof id !== 'string') return
    const child = ctx.agents.get(id)
    const parentId = child?.session?.header?.parentSession
    if (typeof parentId !== 'string') return
    children.set(id, {
      childId: id,
      parentId,
      startedAt: Date.now(),
      lastBeatAt: 0,
      beats: 0,
    })
  }), 'kagari-heartbeat.start')

  ctx.effect(() => ctx.on('subagent/end', (info) => {
    if (typeof info?.id === 'string') children.delete(info.id)
  }), 'kagari-heartbeat.end')

  const check = async () => {
    if (checking) return
    checking = true
    try {
      const now = Date.now()
      for (const record of [...children.values()]) {
        const child = ctx.agents.get(record.childId)
        if (child === undefined) {
          children.delete(record.childId)
          continue
        }
        const readAt = lastReadAt(record.childId)
        if (readAt !== undefined && readAt >= record.lastBeatAt) record.beats = 0
        if (!heartbeatDue(record, now, settings, readAt)) continue
        const parent = ctx.agents.get(record.parentId)
        if (parent === undefined) continue
        let folded
        try {
          folded = await readFacts(ctx, record.childId)
        } catch {
          continue
        }
        const notice = buildHeartbeat(
          record,
          folded,
          now,
          crypto.randomUUID(),
        )
        if (record.beats < settings.wakeBudget) {
          if (parent.status === 'idle') parent.followup(notice)
          else parent.steer(notice)
        } else {
          parent.inject(notice)
        }
        record.lastBeatAt = now
        record.beats += 1
      }
    } finally {
      checking = false
    }
  }

  const timer = setInterval(check, settings.checkMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer), 'kagari-heartbeat.timer')
}
