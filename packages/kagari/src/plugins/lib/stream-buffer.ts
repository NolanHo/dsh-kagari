/**
 * Bounded tail ring buffer for streaming job output (stdout / stderr).
 *
 * Keeps at most `maxChars` trailing characters in memory while tracking the
 * logical character offset (`baseOffset`), so callers reading from an offset
 * behind the retained window observe `lossy: true` and advance cleanly without
 * unbounded host memory growth.
 * @module plugins/lib/stream-buffer
 */

/** Default per-channel retained tail cap (1 MiB of characters). */
export const MAX_STREAM_BUFFER_CHARS = 1024 * 1024;

export interface StreamReadResult {
  readonly text: string;
  readonly nextOffset: number;
  readonly lossy: boolean;
}

export class BoundedStreamBuffer {
  readonly #maxChars: number;
  #text = "";
  #baseOffset = 0;

  constructor(maxChars = MAX_STREAM_BUFFER_CHARS) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
      throw new RangeError(`BoundedStreamBuffer: maxChars (${maxChars}) must be a positive integer`);
    }
    this.#maxChars = maxChars;
  }

  /** Retained tail text (length <= maxChars). */
  get text(): string {
    return this.#text;
  }

  /** Number of leading characters evicted past the ring cap. */
  get baseOffset(): number {
    return this.#baseOffset;
  }

  /** Total logical characters appended since creation. */
  get totalChars(): number {
    return this.#baseOffset + this.#text.length;
  }

  /** Whether any leading output was dropped to stay within `maxChars`. */
  get truncated(): boolean {
    return this.#baseOffset > 0;
  }

  /** Append decoded text, keeping only the trailing `maxChars` characters. */
  append(chunk: string): void {
    if (chunk.length === 0) return;
    const combinedLen = this.#text.length + chunk.length;
    if (combinedLen <= this.#maxChars) {
      this.#text += chunk;
      return;
    }
    const dropped = combinedLen - this.#maxChars;
    this.#baseOffset += dropped;
    if (chunk.length >= this.#maxChars) {
      this.#text = chunk.slice(chunk.length - this.#maxChars);
    } else {
      this.#text = this.#text.slice(dropped) + chunk;
    }
  }

  /** Read unread output from logical character offset `from`. */
  read(from: number): StreamReadResult {
    const endOffset = this.#baseOffset + this.#text.length;
    const lossy = from < this.#baseOffset;
    const start = Math.max(0, from - this.#baseOffset);
    return {
      text: this.#text.slice(start),
      nextOffset: endOffset,
      lossy,
    };
  }
}
