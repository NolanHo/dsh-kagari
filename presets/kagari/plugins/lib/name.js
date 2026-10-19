/**
 * Durable child names for kagari.
 *
 * A name is the child session's title, independent of the display label in the
 * subagent descriptor and of the child session id. It is appended as the
 * standard log-only `session/title` event with `source: user`, which pins the
 * title against automatic rename. `list` and `subagent_read` read the latest
 * title; no plugin record or descriptor generation change is involved.
 */

/** Standard session event carrying the child's durable name/title. */
export const KAGARI_NAME_EVENT = 'session/title'

/**
 * Append one durable name to a live child's session log.
 * @param {object | undefined} agent - the child Agent; undefined is a no-op.
 * @param {string | undefined} name - trimmed independent name.
 */
export function appendChildName(agent, name) {
  if (agent === undefined || typeof name !== 'string' || name.trim() === '') return
  try {
    agent.session.append(KAGARI_NAME_EVENT, {
      title: name.trim(),
      messageSeqs: [],
      source: { kind: 'user' },
    })
  } catch (error) {
    // A name is display metadata; a child that settled before the append must
    // not turn a successful spawn into a failure.
  }
}

/**
 * Read the latest durable name from one child's persisted log.
 * @param {object} ctx - host context carrying sessionPersistence.
 * @param {string} id - child session id.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<string | undefined>} the latest name, or undefined.
 */
export async function readChildName(ctx, id, signal) {
  try {
    const handle = await ctx.sessionPersistence.open(id, 'read', { signal })
    try {
      const { events } = await handle.read(0, undefined, { signal })
      let name
      for (const event of events) {
        if (event.type === KAGARI_NAME_EVENT && typeof event.data?.title === 'string') {
          name = event.data.title
        }
      }
      return name
    } finally {
      await handle.close()
    }
  } catch (error) {
    // A missing or unreadable child log has no name; the label remains display.
    return undefined
  }
}
