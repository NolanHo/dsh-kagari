/**
 * Error text shared by the plugin's log lines: one line, never a stack.
 * @module dsh-memory-hindsight/errors
 */

/**
 * Render a thrown value as the single line a log message can carry.
 * @param error - whatever a `catch` bound.
 * @returns the error's message, or its string form for a non-Error throw.
 */
export function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
