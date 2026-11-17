/**
 * tsdown build for dsh-deployment-skin:
 * - lib/index.js — the node half (ESM): a cordis plugin row that contributes
 *   the palette stylesheet and the pre-plugin boot script to every index
 *   render, and exists so the client-modules host scan composes this
 *   package's `dsh.client` declaration into the web boot graph.
 * - lib/client.js — the browser half: a CJS closure registered with
 *   window.__ModuleLoader__.load({ id: 'dsh-deployment-skin', factory }). It
 *   has no platform module dependencies at all; the theme service arrives
 *   through Cordis injection, so the purity gate fails the build if any
 *   `@deepseek-ai/*` value import enters the bundle (type-only imports are
 *   erased before resolution, which is how the emitted `.d.ts` keeps exact
 *   theme types).
 */
import type { UserConfig } from "tsdown";
import { builtinModules } from "node:module";

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((id) => `node:${id}`)]);

/** Platform module-table entries the client factory resolves at runtime (none). */
const CLIENT_EXTERNALS: readonly string[] = [];

/** Client-bundle purity gate: no upstream value import may enter the bundle. */
const purityGate = {
  name: "dsh-deployment-skin-client-purity",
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
  entry: { client: "src/client/index.ts" },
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
    banner: 'window.__ModuleLoader__.load({ id: "dsh-deployment-skin", factory: (require) => {',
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
