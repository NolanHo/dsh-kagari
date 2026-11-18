/**
 * Temp file paths for tests, removed when the test process exits.
 *
 * The plugin stores (ledger, watches, scan index) write real files; a test that
 * points them at `tmpdir()` without cleanup leaves thousands of files behind
 * across runs.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs = [];

/** A file path inside a fresh temp directory owned by this process. */
export function tempPath(name) {
  const dir = mkdtempSync(join(tmpdir(), "kagari-test-"));
  dirs.push(dir);
  return join(dir, name);
}

process.on("exit", () => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: the temp directory is disposable.
    }
  }
});
