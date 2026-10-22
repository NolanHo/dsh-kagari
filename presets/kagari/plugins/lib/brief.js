/**
 * Soft brief audit shared by spawn, read, and list.
 *
 * The delegation brief is a convention (five headings), not a schema: spawn
 * records which headings were present on the first message so callers can see
 * "brief completeness" next to the terminal fact. Nothing is blocked.
 */

const SECTIONS = [
  ['goal', /\bGLOBAL\s+GOAL\s*:/i],
  ['acceptance', /\bACCEPTANCE\s*:/i],
  ['constraints', /\bCONSTRAINTS?\s*:/i],
  ['scope', /\bSCOPE\s*:/i],
  ['interaction', /\bINTERACTION\s*:/i],
]

/** childId -> { goal, acceptance, constraints, scope, interaction } */
const briefs = new Map()

/** Extract heading presence from a spawn message. */
export function briefAudit(text) {
  const source = typeof text === 'string' ? text : ''
  const audit = {}
  for (const [key, pattern] of SECTIONS) audit[key] = pattern.test(source)
  return audit
}

/** Remember the audit for a child's first message. */
export function setBrief(childId, audit) {
  if (typeof childId === 'string' && audit !== undefined) briefs.set(childId, audit)
}

/** Latest audit for a child, if any. */
export function getBrief(childId) {
  return briefs.get(childId)
}
