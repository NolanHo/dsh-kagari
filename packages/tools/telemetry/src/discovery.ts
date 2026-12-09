/**
 * Session file discovery, Zstd/JSONL reading, and safe line parsing.
 * @module telemetry/discovery
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSessionFile, SessionEventRecord } from "./types.ts";
import { readSessionJsonlText } from "./zstd-frames.ts";

/**
 * Parse a JSONL string into session event records, skipping malformed lines safely.
 * @param text - UTF-8 JSONL content.
 * @returns parsed event records and count of unparseable lines.
 */
export function parseSessionJsonl(text: string): {
  readonly events: readonly SessionEventRecord[];
  readonly badLines: number;
} {
  const events: SessionEventRecord[] = [];
  let badLines = 0;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") {
        events.push(parsed as SessionEventRecord);
      } else {
        badLines += 1;
      }
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

/**
 * Discover `.jsonl` and `.jsonl.zstd` session files under `rootDir` (max depth 3),
 * filtered by `minMtimeMs` and sorted newest-first.
 * @param rootDir - root directory to traverse.
 * @param minMtimeMs - minimum file modification timestamp in ms (`0` = no filter).
 * @returns discovered session files ordered by descending modification time.
 */
export function collectSessionFiles(rootDir: string, minMtimeMs: number): DiscoveredSessionFile[] {
  const found: DiscoveredSessionFile[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".jsonl.zstd") || entry.name.endsWith(".jsonl"))
      ) {
        try {
          const st = statSync(fullPath);
          if (minMtimeMs === 0 || st.mtimeMs >= minMtimeMs) {
            found.push({ filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // File disappeared between readdir and stat.
        }
      }
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

/**
 * Read and parse a single `.jsonl` or `.jsonl.zstd` session file.
 * @param filePath - path to a session log file.
 * @returns parsed event records and count of malformed lines.
 */
export function readSessionEvents(filePath: string): {
  readonly events: readonly SessionEventRecord[];
  readonly badLines: number;
} {
  return parseSessionJsonl(readSessionJsonlText(filePath));
}
