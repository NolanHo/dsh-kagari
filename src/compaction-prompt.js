/**
 * The manual `/compact` summarization directive for kagari sessions.
 *
 * The automatic pressure path keeps the shipped dsh-compaction-basic prompt;
 * only a manual compaction uses this goal-aware checkpoint. The durable goal
 * lives in the host goal service, never in the conversation, so the summarizer
 * must be told about it explicitly.
 *
 * @param {{
 *   objective: string,
 *   phase: string,
 *   roundsStarted: number,
 *   maxGoalRounds: number,
 *   activation: string,
 *   blockedReason?: { code: string, message: string },
 * } | undefined} goal - current goal view, or undefined when none is current.
 * @returns {string} the final user instruction for the manual summarization call.
 */
export function manualCompactionInstruction(goal) {
  const goalLines = goal === undefined
    ? ['- (none)']
    : [
        `- Objective: ${goal.objective}`,
        `- Phase: ${goal.phase}`,
        `- Rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`,
        `- Activation: ${goal.activation}`,
        ...(goal.blockedReason === undefined
          ? []
          : [`- Blocked: ${goal.blockedReason.code}: ${goal.blockedReason.message}`]),
      ]

  return [
    'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
    '',
    'This session has a durable goal. Preserve the goal exactly, and make the next step serve it. The goal state is:',
    '',
    '## Goal',
    ...goalLines,
    '',
    'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
    '',
    '## Primary Request and Intent',
    '- [the user\'s original and evolving goals; quote verbatim where the exact wording matters]',
    '',
    '## Key Technical Concepts',
    '- [technologies, frameworks, patterns, and conventions in play]',
    '',
    '## Files and Code',
    '- [exact path: why it matters, key changes or snippets]',
    '',
    '## Errors and Fixes',
    '- [error: how it was resolved, plus any related user feedback]',
    '',
    '## Pending Jobs',
    '- [explicitly requested work not yet completed]',
    '',
    '## Current Work',
    '- [precisely what was in progress at this checkpoint]',
    '',
    '## Next Step',
    '- [the single next action, directly in line with the durable goal and the most recent request, or "(none)"]',
    '',
    '## Critical Context',
    '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
    '',
    'Rules:',
    '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
    '- Capture user feedback and explicit instructions faithfully, especially corrections.',
    '- Preserve the durable goal wording exactly; do not invent a replacement objective.',
    '- Do NOT mention this summarization request or that the context was compacted.',
    '- Output only the checkpoint text: do not call any tool or take any other action.',
    '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
  ].join('\n')
}
