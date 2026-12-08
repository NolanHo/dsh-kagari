/**
 * tsdown build for dsh-hub:
 * - lib/index.js + lib/shared.js — the node half (ESM). cordis and every
 *   @deepseek-ai/ package stay external; the profile's module graph provides
 *   them at runtime.
 * - lib/client.js — the browser half, a CJS closure registered with
 *   window.__ModuleLoader__.load({ id: 'dsh-hub', factory }), whose require
 *   resolves only platform module-table entries (react, cordis, the client
 *   primitives). Everything else inlines; the purity gate rejects any value
 *   import outside that table.
 */
import type { UserConfig } from "tsdown";

/** Platform module-table entries the client factory resolves at runtime. */
const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@deepseek-ai/dsh-client-ui-primitives",
  "@deepseek-ai/dsh-client-runtime/client",
];

const define = {
  "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env.MODE": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env": JSON.stringify({ MODE: process.env.NODE_ENV ?? "production" }),
  "import.meta.resolve": "undefined",
};

/** Client-bundle purity gate: a value import outside the platform table is a runtime lie. */
const purityGate = {
  name: "dsh-hub-client-purity",
  resolveId(source: string) {
    if (source.startsWith("node:")) {
      throw new Error(`client bundle purity: node builtin "${source}" cannot run in the browser`);
    }
    if (!source.startsWith("@deepseek-ai/")) return null;
    if (CLIENT_EXTERNALS.includes(source)) return null;
    throw new Error(
      `client bundle purity: "${source}" is not a platform module — use type-only imports and cordis services`,
    );
  },
};

const hostCommon = {
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  clean: false,
  external: [/^@deepseek-ai\//, /^node:/],
  define,
} as const;

const hostIndex: UserConfig = {
  ...hostCommon,
  entry: { index: "src/index.ts" },
  outputOptions: { entryFileNames: "index.js", codeSplitting: false },
};

const hostShared: UserConfig = {
  ...hostCommon,
  entry: { shared: "src/shared.ts" },
  outputOptions: { entryFileNames: "shared.js", codeSplitting: false },
};

const hostSession: UserConfig = {
  ...hostCommon,
  entry: { session: "src/session/index.ts" },
  outputOptions: { entryFileNames: "session.js", codeSplitting: false },
};

const client: UserConfig = {
  entry: { client: "src/client/index.tsx" },
  outDir: "lib",
  format: "cjs",
  platform: "browser",
  dts: false,
  sourcemap: true,
  clean: false,
  external: CLIENT_EXTERNALS,
  define,
  inputOptions: { resolve: { conditionNames: ["browser", "import", "require", "default"] } },
  noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
  plugins: [purityGate],
  outputOptions: {
    entryFileNames: "client.js",
    banner: 'window.__ModuleLoader__.load({ id: "dsh-hub", factory: (require) => {',
    footer: "return module.exports; } });",
    intro: "var module = { exports: {} }; var exports = module.exports;",
    codeSplitting: false,
  },
};

export default [hostIndex, hostShared, hostSession, client];
