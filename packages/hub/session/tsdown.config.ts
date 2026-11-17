/**
 * tsdown build for dsh-hub-session: one node entry; framework packages stay
 * external (the profile's module graph provides them).
 */
import type { UserConfig } from "tsdown";

const config: UserConfig = {
  entry: { index: "src/index.ts" },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  external: [/^@deepseek-ai\//, /^cordis/, /^node:/],
};

export default config;
