/**
 * tsdown build for the `dsh-kagari` browser client bundle (`lib/client.js`).
 *
 * The Node host and preset plugins are compiled by `tsc -p tsconfig.build.json`
 * into `lib/*.js` and `lib/plugins/**\/*.js`. This config bundles the browser
 * half into a single CJS closure registered with
 * `window.__ModuleLoader__.load({ id: "dsh-kagari", factory })` and enforces
 * the platform module-table purity gate.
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
];

/** Client-bundle purity gate: Node builtins and non-platform `@deepseek-ai/*` imports are forbidden. */
const purityGate = {
  name: "dsh-kagari-client-purity",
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
    banner: 'window.__ModuleLoader__.load({ id: "dsh-kagari", factory: (require) => {',
    footer: "return module.exports; } });",
    intro: "var module = { exports: {} }; var exports = module.exports;",
    codeSplitting: false,
  },
};

export default [client];
