/**
 * Kagari-owned compaction backend.
 *
 * It keeps the shipped BasicCompactionEngine for automatic pressure/overflow
 * and for manual compaction outside kagari sessions. A manual `/compact` in a
 * kagari session alone uses the kagari instruction and the session's durable
 * goal. The host's compaction transaction (lock, checkpoint, events, pruning)
 * is unchanged.
 *
 * @module dsh-kagari/compaction
 */

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { summarizeManual } from './manual-summary.js'

const manualAgents = new WeakSet()

export default class KagariCompaction extends BasicCompactionEngine {
  /** The goal service supplies the durable objective rendered into the manual prompt. */
  static inject = [...BasicCompactionEngine.inject, 'goals']

  /**
   * Mark the manual entry for the duration of one compaction, then delegate the
   * transaction itself to the shipped engine.
   * @param {object} agent - idle agent whose durable history is compacted.
   * @param {AbortSignal} signal - cancellation for this manual request.
   * @param {string | undefined} sourceCommandId - initiating command identity.
   * @returns {Promise<object | null>} the committed result, or null when no safe range exists.
   */
  async compactNow(agent, signal, sourceCommandId) {
    const alreadyManual = manualAgents.has(agent)
    manualAgents.add(agent)
    try {
      return await super.compactNow(agent, signal, sourceCommandId)
    } finally {
      if (!alreadyManual) manualAgents.delete(agent)
    }
  }

  /**
   * Route a manual kagari compaction through the kagari summarizer; every
   * other path keeps the shipped summarizer unchanged.
   * @param {object} input - replayed conversation prefix.
   * @param {object} agent - live agent whose session owns the span.
   * @param {AbortSignal | undefined} signal - summarization cancellation.
   * @returns {Promise<object>} summary content and auxiliary call envelope.
   */
  async summarize(input, agent, signal) {
    if (!manualAgents.has(agent) || agent.session.header.agentPreset !== 'kagari') {
      return super.summarize(input, agent, signal)
    }
    return summarizeManual(
      this.ctx,
      this.config,
      input,
      agent,
      signal,
      this.ctx.goals.get(agent),
    )
  }
}
