/**
 * tsdown build for dsh-hub-github: one node entry; framework packages stay
 * external (the profile's module graph provides them).
 */
import type { UserConfig } from "tsdown";

const config: UserConfig = {
  entry: { index: "src/index.ts" },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  clean: false,
  external: [/^@deepseek-ai\//, /^cordis/, /^node:/],
  outputOptions: {
    entryFileNames: "index.js",
    codeSplitting: false,
  },
};

export default config;
