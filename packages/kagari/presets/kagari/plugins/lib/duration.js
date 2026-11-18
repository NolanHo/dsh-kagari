/**
 * Compact model-facing durations shared by the wait and job timing notes.
 */

/**
 * Render a millisecond duration compactly.
 * @param {number} ms - non-negative duration.
 * @returns {string} seconds, minutes, or hours.
 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
