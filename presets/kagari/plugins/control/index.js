/**
 * `kagari-control` — model-facing send_message and list operations.
 *
 * send_message is a thin adapter over the native continuation manager; list
 * projects the direct-child or descendant catalog. One-shot native entries are
 * hidden; external AgentPort rows stay listable with their AgentPort label.
 */

import { peekActivity, usageBrief } from '../lib/activity.js'
import { lastSettlement } from '../lib/child-log.js'
import { sharedLedger } from '../lib/wake-ledger.js'
import { briefAudit, getBrief } from '../lib/brief.js'
import { readChildName } from '../lib/name.js'
import { sharedWatches } from '../lib/watch.js'

export const name = 'kagari-control'

export const inject = ['tools', 'subagents', 'agents', 'sessionPersistence']

function statusOf(ctx, id) {
  return ctx.agents.get(id)?.status === 'running' ? 'running' : 'inactive'
}

async function project(ctx, entry, position, signal) {
  if (entry.kind === 'diagnostic') {
    return {
      kind: 'diagnostic',
      id: entry.id,
      reason: entry.reason,
      ...(position === undefined ? {} : { parent: position.parentId, depth: position.depth }),
    }
  }
  if (entry.mode !== 'continuable' && entry.source !== 'external') return undefined
  const name = entry.source === 'external' ? entry.label : await readChildName(ctx, entry.id, signal)
  const activity = await peekActivity(ctx, entry.id, signal)
  const brief = (activity?.firstUserText === undefined ? undefined : briefAudit(activity.firstUserText))
    ?? getBrief(entry.id)
  const briefText = usageBrief(activity)
  return {
    kind: 'child',
    id: entry.id,
    label: entry.label,
    ...(name === undefined ? {} : { name }),
    status: statusOf(ctx, entry.id),
    settled: statusOf(ctx, entry.id) !== 'running',
    pendingSettlements: sharedLedger().pendingCount(entry.id),
    ...(brief === undefined ? {} : { briefComplete: brief }),
    ...(activity?.lastActivityAt === undefined ? {} : { lastActivityAt: activity.lastActivityAt }),
    ...(briefText === undefined ? {} : { usageBrief: briefText }),
    ...(position === undefined ? {} : { parent: position.parentId, depth: position.depth }),
  }
}

function render(entries) {
  if (entries.length === 0) return '(no sessions)'
  return entries.map(entry => {
    const at = entry.parent === undefined ? '' : ` parent=${entry.parent} depth=${entry.depth}`
    if (entry.kind === 'pending') {
      return `${entry.childId} [${entry.status}] settled ${new Date(entry.settledAt).toISOString()} attempts=${entry.attempts}`
    }
    if (entry.kind !== 'child') return `${entry.id} [diagnostic: ${entry.reason}]${at}`
    const brief = entry.usageBrief === undefined ? '' : ` · ${entry.usageBrief}`
    const active = entry.lastActivityAt === undefined
      ? ''
      : ` · active ${Math.round((Date.now() - entry.lastActivityAt) / 1000)}s ago`
    return `${entry.id} [${entry.status}]${at} — ${entry.name === undefined || entry.name === entry.label ? entry.label : `${entry.name} (${entry.label})`}${brief}${active}`
  }).join('\n')
}

const itemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'id'],
  properties: {
    kind: { type: 'string' },
    id: { type: 'string' },
    label: { type: 'string' },
    name: { type: 'string' },
    status: { type: 'string' },
    settled: { type: 'boolean' },
    pendingSettlements: { type: 'number' },
    lastActivityAt: { type: 'number' },
    usageBrief: { type: 'string' },
    briefComplete: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: { type: 'boolean' },
        acceptance: { type: 'boolean' },
        constraints: { type: 'boolean' },
        scope: { type: 'boolean' },
        interaction: { type: 'boolean' },
      },
    },
    parent: { type: 'string' },
    depth: { type: 'number' },
    reason: { type: 'string' },
    childId: { type: 'string' },
    settledAt: { type: 'number' },
    attempts: { type: 'number' },
  },
}

function resultCard(title, text) {
  return { card: 'generic', title, content: [{ type: 'text', text }] }
}

export function apply(ctx) {
  /** Baseline captured before an AgentPort follow-up is delivered. */
  const sendBaselines = new Map()

  // A follow-up must be measured before delivery: the new turn can finish
  // before a post-execute hook runs, and its settlement would become the
  // baseline that excludes it.
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'agentport_send') {
      const childId = exec.arguments?.childId
      if (typeof childId === 'string') {
        const baseline = await lastSettlement(ctx, childId).catch(() => undefined)
        sendBaselines.set(exec.callId, baseline)
        while (sendBaselines.size > 100) sendBaselines.delete(sendBaselines.keys().next().value)
      }
    }
    return next()
  }), 'kagari-control.agentport-baseline')

  // The AgentPort tools create or continue an external child without going
  // through kagari's spawn, so nothing else would observe those turns. Their
  // results carry the child id; watch it like a spawned child.
  ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision
    if (exec.name !== 'agentport_delegate' && exec.name !== 'agentport_send') return decision
    const childId = decision.value?.childId ?? result?.value?.childId
    const parent = exec.agent
    if (typeof childId !== 'string' || parent === undefined) return decision
    try {
      const baseline = sendBaselines.get(exec.callId)
      sendBaselines.delete(exec.callId)
      const watches = sharedWatches()
      const watched = watches.get(childId)
      const settledSinceEpoch = watched !== undefined
        && baseline !== undefined
        && baseline.settledAt > (watched.since ?? 0)
      if (watched !== undefined && watched.settledAt === undefined && !settledSinceEpoch) {
        // The child is mid-turn; the follow-up joins it and the record covers it.
      } else if (watched !== undefined) {
        // The observed settlement must reach the ledger before its epoch moves.
        const observedAt = watched.settledAt ?? baseline.settledAt
        const observedTurn = watched.settledTurn ?? baseline?.turn
        const observedStop = watched.settledStopReason ?? baseline?.stopReason
        try {
          sharedLedger().recordPending({
            parentId: watched.parentId,
            childId: watched.childId,
            settledAt: observedAt,
            ...(observedTurn === undefined ? {} : { turn: observedTurn }),
            outcome: observedStop === 'completed' ? 'success' : observedStop === undefined ? 'unknown' : 'failure',
            stopReason: observedStop,
          })
          sharedLedger().flush()
          watches.open({ parentId: parent.id, childId, startedAt: Date.now(), since: observedAt, restart: true })
        } catch {
          // Keep the settled record; the wake tick retries the write.
        }
      } else {
        watches.open({ parentId: parent.id, childId, startedAt: Date.now(), since: baseline?.settledAt ?? 0 })
      }
    } catch {
      // Observation is best effort; the wake scan still covers the settlement.
    }
    return decision
  }), 'kagari-control.agentport-watch')

  ctx.tools.register({
    name: 'send_message',
    description:
      'Send a message to a session by id. A working session receives it at its next step; an idle session starts a new turn. Returns delivery confirmation, not the answer.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Direct child session id (or the parent for a resident child).' },
        message: { type: 'string', description: 'Message to deliver.' },
      },
      required: ['agent_id', 'message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['messageId'],
        properties: { messageId: { type: 'string' } },
      },
      render: (args, value) => [{ type: 'text', text: `message ${value.messageId} delivered to ${args.agent_id}` }],
    },
    presentCall(args) {
      return { card: 'generic', title: `Send to ${args.agent_id}` }
    },
    presentResult(args, value) {
      return resultCard('Message delivered', `${value.messageId} → ${args.agent_id}`)
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sender = exec.agent
      if (sender === undefined) throw new Error('send_message requires a calling agent')
      // Read the child's last settlement before delivering: everything at or
      // before it belongs to an earlier turn, and the new epoch must wait for a
      // newer one.
      const baseline = await lastSettlement(ctx, args.agent_id).catch(() => undefined)
      const messageId = await ctx.subagents.sendMessage(
        sender,
        args.agent_id,
        [{ type: 'text', text: args.message }],
        { signal: exec.signal },
      )
      // A follow-up message opens a new turn on the same continuable child, and
      // that turn publishes no manager lifecycle edge. Watch it from this
      // delivery. Only a direct child is watched: a resident child may message
      // its parent, and that direction has no settlement to observe.
      try {
        const target = await ctx.sessionPersistence.open(args.agent_id, 'read')
        try {
          if (target.header?.parentSession === sender.id) {
            const watches = sharedWatches()
            const watched = watches.get(args.agent_id)
            const settledSinceEpoch = watched !== undefined
              && baseline !== undefined
              && baseline.settledAt > (watched.since ?? 0)
            if (watched !== undefined && watched.settledAt === undefined && !settledSinceEpoch) {
              // The child is mid-turn: the message joins that turn and the
              // existing watch already covers it.
            } else if (watched !== undefined) {
              // A settlement the observers saw but the ledger has not recorded
              // yet must survive the epoch change; otherwise it is lost with
              // the replaced record.
              let preserved = true
              const observedAt = watched.settledAt ?? baseline.settledAt
              const observedTurn = watched.settledTurn ?? baseline?.turn
              const observedStop = watched.settledStopReason ?? baseline?.stopReason
              try {
                sharedLedger().recordPending({
                  parentId: watched.parentId,
                  childId: watched.childId,
                  settledAt: observedAt,
                  ...(observedTurn === undefined ? {} : { turn: observedTurn }),
                  outcome: observedStop === 'completed' ? 'success' : observedStop === undefined ? 'unknown' : 'failure',
                  stopReason: observedStop,
                })
                sharedLedger().flush()
              } catch {
                preserved = false
              }
              if (preserved) {
                watches.open({
                  parentId: sender.id,
                  childId: args.agent_id,
                  startedAt: Date.now(),
                  since: watched.settledAt ?? baseline?.settledAt ?? 0,
                  restart: true,
                })
              }
            } else {
              watches.open({
                parentId: sender.id,
                childId: args.agent_id,
                startedAt: Date.now(),
                since: baseline?.settledAt ?? 0,
              })
            }
          }
        } finally {
          await target.close()
        }
      } catch (error) {
        ctx.logger?.warn?.('kagari-control: child watch not persisted', error)
      }
      return { messageId }
    },
  })

  ctx.tools.register({
    name: 'list',
    description:
      'List the sessions you started: ids, durable names, labels, and running/inactive status. children (default) lists direct children; descendants lists the whole tree with parent and depth.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['children', 'descendants'],
          description: 'children (default) or descendants.',
        },
        status: {
          type: 'string',
          enum: ['running', 'inactive', 'dormant', 'settled'],
          description: 'Optional status filter; dormant/settled are aliases for inactive.',
        },
        include: {
          type: 'string',
          enum: ['pending'],
          description: 'include=pending returns your uncollected settlements instead of session rows.',
        },
      },
    },
    output: {
      schema: {
        type: 'array',
        items: itemSchema,
      },
      render: (_args, entries) => [{ type: 'text', text: render(entries) }],
    },
    presentCall() {
      return { card: 'generic', title: 'List sessions' }
    },
    presentResult(_args, entries) {
      return resultCard('Sessions', render(entries))
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('list requires a calling agent')
      if (args.include === 'pending') {
        return sharedLedger().entriesFor(parent.id).map(entry => ({
          kind: 'pending',
          id: entry.childId,
          childId: entry.childId,
          settledAt: entry.settledAt,
          status: entry.status,
          attempts: entry.attempts,
        }))
      }
      if (args.scope === 'descendants') {
        const entries = await ctx.subagents.listDescendants(parent.id, exec.signal)
        return (await Promise.all(entries.map(entry => project(ctx, entry, entry, exec.signal))))
          .filter(entry => entry !== undefined)
          .filter(entry => args.status === undefined
        || entry.status === args.status
        || (entry.status === 'inactive' && (args.status === 'dormant' || args.status === 'settled')))
      }
      const entries = await ctx.subagents.listChildren(parent.id, exec.signal)
      return (await Promise.all(entries.map(entry => project(ctx, entry, undefined, exec.signal))))
        .filter(entry => entry !== undefined)
        .filter(entry => args.status === undefined
        || entry.status === args.status
        || (entry.status === 'inactive' && (args.status === 'dormant' || args.status === 'settled')))
    },
  })
}
