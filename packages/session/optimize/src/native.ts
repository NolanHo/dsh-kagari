/**
 * Optional Rust N-API acceleration bridge for `dsh-session-optimize`.
 *
 * Loads `../native/dsh_session_optimize_native.node` when built for the host
 * platform and transparently returns `undefined` (triggering the pure-TS
 * implementation) when unavailable or disabled via `DSH_SESSION_OPTIMIZE_DISABLE_NATIVE=1`.
 * @module native
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeCorpusEntry {
  readonly id: string;
  readonly size: number;
  readonly mtime: number;
}

export interface NativeFrameSpanRow {
  readonly start: number;
  readonly end: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export interface NativeFrameRangeInput {
  readonly start: number;
  readonly end: number;
}

interface NativeBinding {
  scanCorpusAsync(root: string): Promise<NativeCorpusEntry[]>;
  scanZstdFrameSpansAsync(
    bytes: Buffer,
    baseOffset: number,
    skipFirstFrame: boolean,
    expectedFirstSeq?: number | null,
  ): Promise<NativeFrameSpanRow[] | null>;
  decodeZstdFramesAsync(bytes: Buffer, ranges: readonly NativeFrameRangeInput[]): Promise<Buffer[]>;
}

let cachedBinding: NativeBinding | null | undefined;

function loadBinding(): NativeBinding | undefined {
  if (process.env.DSH_SESSION_OPTIMIZE_DISABLE_NATIVE === "1") return undefined;
  if (cachedBinding !== undefined) return cachedBinding ?? undefined;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const require = createRequire(import.meta.url);
    const addonPath = join(here, "..", "native", "dsh_session_optimize_native.node");
    const loaded = require(addonPath) as Partial<NativeBinding>;
    if (
      typeof loaded.scanCorpusAsync === "function" &&
      typeof loaded.scanZstdFrameSpansAsync === "function" &&
      typeof loaded.decodeZstdFramesAsync === "function"
    ) {
      cachedBinding = loaded as NativeBinding;
      return cachedBinding;
    }
  } catch {
    // Native addon is optional; fall back cleanly to the pure-TS path.
  }
  cachedBinding = null;
  return undefined;
}

/** @returns whether the compiled Rust N-API addon is currently loaded. */
export function isNativeLoaded(): boolean {
  return loadBinding() !== undefined;
}

/**
 * Walk a session corpus root off the Node.js event loop via the Rust addon.
 * @returns corpus entries, or undefined when the native addon is unavailable.
 */
export async function nativeScanCorpus(
  root: string,
): Promise<readonly NativeCorpusEntry[] | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.scanCorpusAsync(root);
}

/**
 * Scan and decode Zstandard frame sequence spans off the Node.js event loop via the Rust addon.
 * @returns `{ used: false }` when native is unavailable, or `{ used: true, rows }` with the validated spans (or `undefined` if torn/invalid).
 */
export async function nativeScanZstdFrameSpans(
  bytes: Buffer,
  baseOffset: number,
  skipFirstFrame: boolean,
  expectedFirstSeq?: number,
): Promise<
  | { readonly used: false }
  | { readonly used: true; readonly rows: NativeFrameSpanRow[] | undefined }
> {
  const binding = loadBinding();
  if (binding === undefined) return { used: false };
  const rows = await binding.scanZstdFrameSpansAsync(
    bytes,
    baseOffset,
    skipFirstFrame,
    expectedFirstSeq ?? null,
  );
  return { used: true, rows: rows ?? undefined };
}

/**
 * Batch-decompress Zstandard frame ranges in parallel off the Node.js event loop.
 * @returns decompressed buffers in matching order, or undefined when native is unavailable.
 */
export async function nativeDecodeZstdFrames(
  bytes: Buffer,
  ranges: readonly NativeFrameRangeInput[],
): Promise<Buffer[] | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.decodeZstdFramesAsync(bytes, ranges);
}
