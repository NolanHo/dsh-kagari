/**
 * Error text shared by the plugin's log lines: one line, never a stack.
 *
 * The reactor's contract is that a broken collaborator costs a log line and
 * nothing else (SPEC §4.2 step 9), and a stack trace pasted into one log line
 * makes the line unreadable in exactly the incident it exists for. The message
 * is what an operator needs; the cause stays on the thrown value.
 * @module dsh-lark-reactor/errors
 */

/**
 * Render a thrown value as the single line a log message can carry.
 * @param error - whatever a `catch` bound.
 * @returns the error's message, or its string form for a non-Error throw.
 */
export function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
