/**
 * Manual `/compact` summarization for kagari.
 *
 * Mirrors dsh-compaction-basic's cache-reusing `ctx.llm.stream()` call, but
 * appends the kagari manual instruction instead of the shipped one. The
 * surrounding compaction transaction (selection, lock, checkpoint, events)
 * remains the host's.
 *
 * @module dsh-kagari/manual-summary
 */

import { BlockAssembler, LlmError, contentHasImage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { manualCompactionInstruction } from './compaction-prompt.js'

/**
 * Summarize one manual compaction span with the kagari instruction.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - context providing `ctx.llm`.
 * @param {object} config - resolved BasicCompactionEngine config.
 * @param {{ messages: readonly object[], tools?: readonly object[] }} input - replayed conversation prefix.
 * @param {object} agent - live agent whose session owns the span.
 * @param {AbortSignal | undefined} signal - cancellation for this summarization call.
 * @param {object | undefined} goal - current durable goal view.
 * @returns {Promise<object>} summary content and the exact auxiliary call envelope.
 */
export async function summarizeManual(ctx, config, input, agent, signal, goal) {
  const latest = agent.session.requestHeader()?.config
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const agentTarget = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for kagari manual summarization: set both summarization fields, route one request, or set both AgentOptions fields',
    )
  }

  const assembler = new BlockAssembler()
  const messages = [
    ...input.messages,
    deepFreeze({
      role: 'user',
      content: [{ type: 'text', text: manualCompactionInstruction(goal) }],
    }),
  ]
  const options = {
    provider: target.provider,
    model: target.model,
    messages,
    toolHistory: agent.session.toolHistory(),
    ...input.tools === undefined ? {} : { tools: [...input.tools] },
    maxTokens: config.maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens: config.maxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish) {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      return new LlmError(finish.failure.message, finish.failure.code, finish.failure)
    }
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(blocks) {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter(block => block.type === 'text')
}
