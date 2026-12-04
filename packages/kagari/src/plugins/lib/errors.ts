/**
 * Error formatting helpers shared across `dsh-kagari` plugins.
 * @module plugins/lib/errors
 */

/**
 * Extract a concise human-readable message from an unknown thrown value.
 * @param error - caught exception value.
 * @returns the error's message string.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Extract a Node.js `ErrnoException` code (e.g. `"ENOENT"`) if present.
 * @param error - caught exception value.
 * @returns the string error code, or undefined.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
