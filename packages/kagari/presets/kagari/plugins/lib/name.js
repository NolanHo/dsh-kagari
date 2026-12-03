/**
 * Durable child names for kagari.
 *
 * A name is the child session's title, independent of the display label in the
 * subagent descriptor and of the child session id. It is appended as the
 * standard log-only `session/title` event with `source: user`, which pins the
 * title against automatic rename. `list_agents` and `wait_agent` read the latest
 * title; no plugin record or descriptor generation change is involved.
 */

/**
 * @typedef {{ readonly aborted?: boolean }} SignalLike
 * @typedef {{ type?: string, data?: { title?: unknown } }} TitleEventLike
 * @typedef {{
 *   read(from?: number, limit?: number, options?: { signal?: SignalLike }): Promise<{ events: readonly TitleEventLike[] }>,
 *   close(): Promise<void> | void,
 * }} TitleLogHandleLike
 * @typedef {{
 *   rename?(session: unknown, title: string): { title?: string },
 * }} SessionTitleServiceLike
 * @typedef {{
 *   append(type: string, data: Record<string, unknown>): unknown,
 * }} AppendableSessionLike
 * @typedef {{
 *   session: AppendableSessionLike,
 * }} NamedAgentLike
 * @typedef {{
 *   get?(name: string): SessionTitleServiceLike | undefined,
 *   sessionPersistence?: {
 *     open(id: string, mode: "read", options?: { signal?: SignalLike }): Promise<TitleLogHandleLike>,
 *   },
 * }} NameContextLike
 */

/** Standard session event carrying the child's durable name/title. */
export const KAGARI_NAME_EVENT = "session/title";

/** UTF-8 byte budget for the old-host fallback path. */
const FALLBACK_MAX_TITLE_BYTES = 120;

/**
 * UTF-8 byte length of one iterated JS character (code point or lone surrogate).
 * @param {string} character
 * @returns {number}
 */
function utf8CharBytes(character) {
  const code = character.codePointAt(0) ?? 0;
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

/**
 * Minimal fallback normalization for hosts without the title service.
 * Mirrors the host's trim/whitespace/UTF-8 truncation; it does not strip
 * terminal escape controls, which only the host title service guarantees.
 * @param {string} name
 * @returns {string}
 */
function normalizeFallbackTitle(name) {
  const text = name.replace(/\s+/gu, " ").trim();
  let used = 0;
  let output = "";
  let truncated = false;
  for (const character of text) {
    const bytes = utf8CharBytes(character);
    if (used + bytes > FALLBACK_MAX_TITLE_BYTES) {
      truncated = true;
      break;
    }
    output += character;
    used += bytes;
  }
  return truncated ? output.trimEnd() : text;
}

/**
 * Persist one durable name through the host title service when available.
 * @param {NameContextLike | undefined} ctx - host context carrying the optional sessionTitle service.
 * @param {NamedAgentLike | undefined} agent - the live child Agent; undefined is a no-op.
 * @param {string | undefined} name - independent name.
 * @returns {string | undefined} the persisted title, or undefined when the name was not persisted.
 */
export function appendChildName(ctx, agent, name) {
  if (agent === undefined || typeof name !== "string" || name.trim() === "") return undefined;
  const title = name.trim();
  const sessionTitle = typeof ctx?.get === "function" ? ctx.get("sessionTitle") : undefined;
  if (sessionTitle !== undefined && typeof sessionTitle.rename === "function") {
    try {
      return sessionTitle.rename(agent.session, title).title;
    } catch {
      // A rejected rename falls through to the raw title record; the caller
      // reports a name only when one of the two paths returns a title.
    }
  }
  const fallbackTitle = normalizeFallbackTitle(title);
  if (fallbackTitle === "") return undefined;
  try {
    agent.session.append(KAGARI_NAME_EVENT, {
      title: fallbackTitle,
      messageSeqs: [],
      source: { kind: "user" },
    });
    return fallbackTitle;
  } catch {
    // A child that settled before the append is not a spawn failure; the name
    // is simply not reported as persisted.
    return undefined;
  }
}

/**
 * Read the latest durable name from one child's persisted log.
 * @param {NameContextLike} ctx - host context carrying sessionPersistence.
 * @param {string} id - child session id.
 * @param {SignalLike} [signal] - caller cancellation.
 * @returns {Promise<string | undefined>} the latest name, or undefined.
 */
export async function readChildName(ctx, id, signal) {
  try {
    if (ctx.sessionPersistence === undefined) return undefined;
    const handle = await ctx.sessionPersistence.open(id, "read", { signal });
    try {
      const { events } = await handle.read(0, undefined, { signal });
      /** @type {string | undefined} */
      let name;
      for (const event of events) {
        if (event.type === KAGARI_NAME_EVENT && typeof event.data?.title === "string") {
          name = event.data.title;
        }
      }
      return name;
    } finally {
      await handle.close();
    }
  } catch {
    // A missing or unreadable child log has no name; the label remains display.
    return undefined;
  }
}
