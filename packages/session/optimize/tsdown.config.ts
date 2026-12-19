import type { UserConfig } from "tsdown";

const config: UserConfig = {
  entry: {
    persistence: "src/persistence.ts",
    query: "src/query.ts",
    history: "src/history.ts",
    projcache: "src/projcache.ts",
  },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  // Keep every package entry external while inlining the internal upstream
  // `/src/*.ts` helper subpaths so plain Node.js (without tsx) can import
  // `lib/*.js` directly.
  deps: {
    neverBundle: [
      /^node:/,
      "cordis",
      /^@deepseek-ai\/(?!dsh-deque(?:\/|$))(?!.*\/src\/)/,
      /^dsh-rust-optimize(?:\/|$)/,
      /^zod(?:\/|$)/,
    ],
    alwaysBundle: [/^@deepseek-ai\/.*\/src\//, "@deepseek-ai/dsh-deque"],
    onlyBundle: false,
  },
  outputOptions: {
    entryFileNames: "[name].js",
  },
};

export default config;
