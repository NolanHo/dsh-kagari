import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolve a checkout that lives beside the kagari repository.
 *
 * Tests run from the main checkout and from `.worktrees/<name>`; walking up
 * keeps the sibling lookup independent of that extra directory depth.
 * @param {string} name - sibling checkout directory name.
 * @returns {string} absolute path to the existing sibling, or its expected path.
 */
export function findSibling(name) {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = join(dir, "..", name);
    if (existsSync(candidate)) return resolve(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(dir, "..", name);
}
