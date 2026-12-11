/**
 * tsdown build for dsh-session-snooze:
 * - lib/index.js — the node half (ESM): a minimal cordis plugin row. It
 *   exists only so the client-modules host scan composes this package's
 *   `dsh.client` declaration into the web boot graph.
 * - lib/client.js — the browser half: a CJS closure registered with
 *   window.__ModuleLoader__.load({ id: 'dsh-session-snooze', factory }),
 *   whose require resolves only platform module-table entries (React, and the
 *   ui-primitives atoms the menu rows and the dialog render). Every client
 *   service it needs (slots, sessions, locale) arrives through Cordis
 *   injection, and the purity gate fails the build if any other
 *   @deepseek-ai/ specifier enters the bundle.
 */
import type { UserConfig } from "tsdown";
import { builtinModules } from "node:module";

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((id) => `node:${id}`)]);

/** Platform module-table entries the client factory resolves at runtime. */
const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/dsh-client-ui-primitives",
  "@deepseek-ai/dsh-client-ui-primitives/client",
];

/** Client-bundle purity gate: @deepseek-ai value imports outside the table are forbidden. */
const purityGate = {
  name: "dsh-session-snooze-client-purity",
  resolveId(source: string) {
    if (NODE_BUILTINS.has(source)) {
      throw new Error(
        `client bundle purity: Node builtin "${source}" cannot run in the browser module table`,
      );
    }
    if (!source.startsWith("@deepseek-ai/")) return null;
    if (CLIENT_EXTERNALS.includes(source)) return null;
    throw new Error(
      `client bundle purity: "${source}" is not a platform module (CLIENT_EXTERNALS) — value imports are forbidden; collaborate through cordis services`,
    );
  },
};

const define = {
  "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env.MODE": JSON.stringify(process.env.NODE_ENV ?? "production"),
  "import.meta.env": JSON.stringify({ MODE: process.env.NODE_ENV ?? "production" }),
  "import.meta.resolve": "undefined",
};

const client: UserConfig = {
  entry: { client: "src/client/index.tsx" },
  outDir: "lib",
  format: "cjs",
  platform: "browser",
  dts: false,
  sourcemap: true,
  clean: false,
  external: [...CLIENT_EXTERNALS],
  define,
  inputOptions: {
    resolve: { conditionNames: ["browser", "import", "require", "default"] },
  },
  noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
  plugins: [purityGate],
  outputOptions: {
    entryFileNames: "client.js",
    banner: 'window.__ModuleLoader__.load({ id: "dsh-session-snooze", factory: (require) => {',
    footer: "return module.exports; } });",
    intro: "var module = { exports: {} }; var exports = module.exports;",
    codeSplitting: false,
  },
};

const host: UserConfig = {
  entry: { index: "src/index.ts" },
  outDir: "lib",
  format: "esm",
  platform: "node",
  dts: false,
  sourcemap: true,
  clean: false,
  external: [/^node:/, "cordis", /^@deepseek-ai\//],
  define,
  outputOptions: {
    entryFileNames: "index.js",
    codeSplitting: false,
  },
};

export default [host, client];
