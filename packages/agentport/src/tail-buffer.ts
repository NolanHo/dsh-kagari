/**
 * Bounded UTF-8 character tail ring buffer for live progress snapshots.
 * @module agentport/tail-buffer
 */

export const LIVE_TAIL_CHARS = 4_000;
const TAIL_COMPACT_CHARS = LIVE_TAIL_CHARS * 2;
const TAIL_HEAD_COMPACT = 64;

/** Mutable ring-like buffer retaining at least the newest {@link LIVE_TAIL_CHARS} characters. */
export interface TailBuffer {
  chunks: string[];
  head: number;
  chars: number;
}

/** Create an empty tail buffer. */
export function createTailBuffer(): TailBuffer {
  return { chunks: [], head: 0, chars: 0 };
}

/**
 * Append a text delta to `buf`, compacting old chunks once buffered length exceeds the threshold.
 * @param buf - target tail buffer.
 * @param delta - streamed text chunk.
 */
export function appendTail(buf: TailBuffer, delta: string): void {
  if (delta.length === 0) return;
  buf.chunks.push(delta);
  buf.chars += delta.length;
  if (buf.chars > TAIL_COMPACT_CHARS) {
    while (buf.head < buf.chunks.length - 1) {
      const headChunk = buf.chunks[buf.head];
      if (headChunk === undefined || buf.chars - headChunk.length < LIVE_TAIL_CHARS) break;
      buf.chars -= headChunk.length;
      buf.chunks[buf.head] = "";
      buf.head += 1;
    }
    if (buf.head >= TAIL_HEAD_COMPACT) {
      buf.chunks = buf.chunks.slice(buf.head);
      buf.head = 0;
    }
  }
}

/**
 * Read up to the newest {@link LIVE_TAIL_CHARS} characters from `buf`.
 * @param buf - source tail buffer.
 * @returns trailing window of buffered text.
 */
export function readTail(buf: TailBuffer): string {
  if (buf.chars === 0) return "";
  const joined = buf.head === 0 ? buf.chunks.join("") : buf.chunks.slice(buf.head).join("");
  return joined.length <= LIVE_TAIL_CHARS ? joined : joined.slice(joined.length - LIVE_TAIL_CHARS);
}
