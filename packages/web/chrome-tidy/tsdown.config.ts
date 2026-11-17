/**
 * tsdown build for dsh-chrome-tidy:
 * - lib/index.js — the node half (ESM); cordis and every @deepseek-ai/
 *   package stay external (resolved by the profile's module graph).
 * - lib/client.js — the browser half: a CJS closure registered with
 *   window.__ModuleLoader__.load({ id: 'dsh-chrome-tidy', factory }). This
 *   plugin requires nothing from the platform module table — the DOM
 *   decoration and its stylesheet both inline — but the closure keeps the
 *   loader contract, and the purity gates keep a later edit from quietly
 *   reaching past the table.
 */
import type { UserConfig } from "tsdown";
import { builtinModules } from "node:module";

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((id) => `node:${id}`)]);

/**
 * Platform module-table entries the client factory resolves at runtime —
 * the shell's PLATFORM_MODULES list (packages/client/web/src/platform.ts).
 * This plugin consumes none of them; the list is the purity gate's allowlist.
 */
const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
  "@deepseek-ai/dsh-client-ui-dockkit",
];

/** Every require() the emitted client bundle is allowed to keep. */
const REQUIRE_PATTERN = /\brequire\(\s*["']([^"']+)["']\s*\)/g;

/** Client-bundle purity gates: only the platform table may leave the bundle. */
const purityGate = {
  name: "dsh-chrome-tidy-client-purity",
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
  generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string }>) {
    for (const [fileName, chunk] of Object.entries(bundle)) {
      if (chunk.type !== "chunk" || chunk.code === undefined) continue;
      for (const match of chunk.code.matchAll(REQUIRE_PATTERN)) {
        const specifier = match[1] ?? "";
        if (CLIENT_EXTERNALS.includes(specifier)) continue;
        throw new Error(
          `client bundle purity: ${fileName} requires "${specifier}", which is not a platform module`,
        );
      }
    }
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
    banner: 'window.__ModuleLoader__.load({ id: "dsh-chrome-tidy", factory: (require) => {',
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
