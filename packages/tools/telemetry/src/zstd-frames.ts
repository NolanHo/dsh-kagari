/**
 * RFC 8878 multi-frame Zstandard scanner and decoder for DSH session JSONL logs.
 *
 * DSH writes append-only `.jsonl.zstd` session logs as concatenated Zstandard
 * frames (one frame per flushed batch). Node's one-shot `zstdDecompressSync`
 * decodes only a single frame, so we locate complete frame ranges first and
 * decompress each frame independently. An incomplete (torn) final frame in a
 * live session is truncated cleanly rather than failing the whole read.
 * @module telemetry/zstd-frames
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as zlib from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;

/** Byte range occupied by one structurally complete Zstandard frame. */
export interface ZstdFrameRange {
  readonly start: number;
  readonly end: number;
  readonly skippable?: boolean;
}

/** Structural scan result for a concatenated Zstandard stream. */
export interface ZstdFrameScan {
  readonly frames: readonly ZstdFrameRange[];
  readonly tornStart?: number;
}

type ZstdDecompressFn = (buffer: Uint8Array) => Buffer;

const nativeZstdDecompress: ZstdDecompressFn | undefined = (() => {
  const candidate = (zlib as { readonly zstdDecompressSync?: unknown }).zstdDecompressSync;
  return typeof candidate === "function" ? (candidate as ZstdDecompressFn) : undefined;
})();

/**
 * Scan concatenated Zstandard frames without decompressing their blocks.
 * Tolerates a truncated final frame (`tornStart`) so active sessions remain readable.
 * @param buffer - raw bytes read from a `.jsonl.zstd` file.
 * @returns complete frame ranges and optional torn tail offset.
 */
export function scanZstdFrames(buffer: Buffer): ZstdFrameScan {
  const frames: ZstdFrameRange[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const size = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + size;
      if (end > buffer.length) return { frames, tornStart: start };
      frames.push({ start, end, skippable: true });
      offset = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      return { frames, tornStart: start };
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      return { frames, tornStart: start };
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const hasChecksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) return { frames, tornStart: start };
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (hasChecksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }

  return { frames };
}

/**
 * Decompress a concatenated Zstandard byte buffer into UTF-8 text.
 * Uses Node's built-in `zlib.zstdDecompressSync` per frame when available.
 * @param buffer - raw `.jsonl.zstd` bytes.
 * @returns decoded UTF-8 JSONL text.
 */
export function decompressZstdFrames(buffer: Buffer): string {
  if (buffer.length === 0) return "";
  if (nativeZstdDecompress === undefined) {
    throw new Error("Node runtime lacks zlib.zstdDecompressSync");
  }
  const { frames } = scanZstdFrames(buffer);
  const chunks: Buffer[] = [];
  for (const frame of frames) {
    if (frame.skippable === true) continue;
    try {
      chunks.push(nativeZstdDecompress(buffer.subarray(frame.start, frame.end)));
    } catch {
      // Stop on the first corrupt trailing frame while keeping decoded prefix.
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Read a plaintext `.jsonl` or compressed `.jsonl.zstd` session log into UTF-8 text.
 * Falls back to the system `zstd` binary only when the Node runtime lacks built-in zstd.
 * @param filePath - absolute path to the session log file.
 * @returns decoded UTF-8 JSONL text.
 */
export function readSessionJsonlText(filePath: string): string {
  if (!filePath.endsWith(".zstd")) {
    return readFileSync(filePath, "utf8");
  }
  const raw = readFileSync(filePath);
  if (nativeZstdDecompress !== undefined) {
    return decompressZstdFrames(raw);
  }
  return execFileSync("zstd", ["-dc", filePath], {
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
}
