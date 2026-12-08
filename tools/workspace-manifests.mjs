import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Discover every workspace package manifest under `packages/`.
 *
 * Supports both flattened packages (`packages/kagari`) and family packages
 * (`packages/web/search`). Directories without a package.json are traversed
 * one level deep only.
 * @param root - repository root.
 * @returns `{ dir, file, manifest }` for every package.
 */
export function workspaceManifests(root) {
  const packagesRoot = join(root, "packages");
  const out = [];
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const direct = join(packagesRoot, entry.name);
    const directFile = join(direct, "package.json");
    if (existsSync(directFile)) {
      out.push({
        dir: direct,
        file: directFile,
        manifest: JSON.parse(readFileSync(directFile, "utf8")),
      });
      continue;
    }
    for (const child of readdirSync(direct, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const file = join(direct, child.name, "package.json");
      if (!existsSync(file)) continue;
      out.push({
        dir: join(direct, child.name),
        file,
        manifest: JSON.parse(readFileSync(file, "utf8")),
      });
    }
  }
  return out;
}
