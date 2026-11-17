/**
 * tsdown build for dsh-memory-hindsight: one host-half ESM bundle.
 * `cordis` and every `@deepseek-ai/` package stay external — the profile's
 * module graph resolves them at load time — while `node:` builtins are the
 * only runtime import this plugin takes besides the global `fetch`.
 */
import type { UserConfig } from "tsdown";

const define = {
  "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env.MODE": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env": JSON.stringify({ MODE: process.env.NODE_ENV ?? "production" }),
  "import.meta.resolve": "undefined",
};

const host: UserConfig = {
  entry: { index: "src/index.ts" },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  external: [/^node:/, /^@deepseek-ai\//, "cordis"],
  define,
  outputOptions: {
    entryFileNames: "index.js",
    codeSplitting: false,
  },
};

export default host;
