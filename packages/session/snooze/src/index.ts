/**
 * The node half of dsh-session-snooze registers nothing.
 *
 * The Web shell's client-modules host half scans the cordis plugin tree for
 * packages declaring `dsh.client`, so this package must carry a host row for
 * its browser half to be composed into the boot graph — the row itself is a
 * no-op.
 */

export const name = "dsh-session-snooze";

/**
 * Host-half entry point: intentionally empty.
 * @param _ctx - cordis host context, unused.
 */
export function apply(_ctx: unknown): void {}
