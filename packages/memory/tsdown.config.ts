import type { UserConfig } from "tsdown";

const config: UserConfig = {
  entry: { index: "src/index.ts" },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  external: [/^node:/, "cordis", /^@deepseek-ai\//, /^dsh-mnemon(?:\/|$)/],
  outputOptions: {
    entryFileNames: "index.js",
    codeSplitting: false,
  },
};

export default config;
