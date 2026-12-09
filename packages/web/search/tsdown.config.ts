/**
 * tsdown build for dsh-web-search: four host-half ESM entries (academic, brave,
 * zhihu providers + channel-aware web_search tool). `cordis` and
 * every `@deepseek-ai/` package stay external — the profile's module graph
 * resolves them at load time — so each provider registers into the `ctx.web`
 * seam the host already owns. `fast-xml-parser` is inlined for the academic
 * entry only.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "tsdown";

/**
 * `tsc --emitDeclarationOnly` keeps the source's `.ts` specifiers in the
 * declaration output; NodeNext consumers cannot resolve those. Rewrite them to
 * `.js`, which TypeScript resolves to the sibling `.d.ts`.
 */
const declarationSpecifiers = {
  name: "dsh-web-search-declaration-specifiers",
  writeBundle() {
    const root = fileURLToPath(new URL("./lib/types/", import.meta.url));
    const rewrite = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          rewrite(path);
          continue;
        }
        if (!entry.name.endsWith(".d.ts")) continue;
        const source = readFileSync(path, "utf8");
        const rewritten = source
          .replace(/(from\s+['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, "$1$2.js$3")
          .replace(/(import\(\s*['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, "$1$2.js$3");
        if (rewritten !== source) writeFileSync(path, rewritten);
      }
    };
    rewrite(root);
  },
};

const define = {
  "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env.MODE": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env": JSON.stringify({ MODE: process.env.NODE_ENV ?? "production" }),
  "import.meta.resolve": "undefined",
};

const host = (name: "academic" | "brave" | "zhihu" | "tool"): UserConfig => ({
  entry: { [name]: `src/${name}/index.ts` },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  external: [/^node:/, "cordis", /^@deepseek-ai\//],
  define,
  plugins: [declarationSpecifiers],
  outputOptions: {
    entryFileNames: `${name}.js`,
    codeSplitting: false,
  },
});

export default [host("academic"), host("brave"), host("zhihu"), host("tool")];
