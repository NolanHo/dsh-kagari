/**
 * Pins the built client bundle's runtime requests to the platform module
 * table. Runs only when `lib/` exists, so `pnpm test` stays green on a clean
 * checkout; the acceptance command builds first.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CLIENT_PATH = fileURLToPath(new URL("../lib/client.js", import.meta.url));
const HOST_PATH = fileURLToPath(new URL("../lib/index.js", import.meta.url));
const CLIENT_BUILT = existsSync(CLIENT_PATH);
const HOST_BUILT = existsSync(HOST_PATH);

/** The shell's platform module table (boot seed) — the only legal externals. */
const PLATFORM_MODULES = new Set([
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "zod",
  "@tanstack/react-virtual",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
  "@deepseek-ai/dsh-client-ui-primitives/client",
  "@deepseek-ai/dsh-client-ui-dockkit",
]);

/** Every synchronous module request in one bundle. */
function requiresOf(code: string): Set<string> {
  const requested = new Set<string>();
  for (const match of code.matchAll(/require\("([^"]+)"\)/g)) {
    const specifier = match[1];
    if (specifier !== undefined) requested.add(specifier);
  }
  return requested;
}

describe.skipIf(!CLIENT_BUILT)("built client bundle", () => {
  it("registers the CJS closure under the dsh-session-recall id", () => {
    const code = readFileSync(CLIENT_PATH, "utf8");
    expect(code).toMatch(/window\.__ModuleLoader__\.load\(\{\s*id: "dsh-session-recall"/);
    expect(code).toContain("factory: (require) =>");
    expect(requiresOf(code).size).toBeGreaterThan(0);
  });

  it("requests only platform module-table entries and no Node builtins", () => {
    const code = readFileSync(CLIENT_PATH, "utf8");
    const requested = [...requiresOf(code)];
    for (const specifier of requested) {
      expect(PLATFORM_MODULES.has(specifier), `unexpected external ${specifier}`).toBe(true);
      expect(specifier.startsWith("node:")).toBe(false);
    }
    // The three the source actually value-imports must be there; the bare
    // `cordis` key is not part of the platform table.
    expect(requested.sort()).toEqual([
      "@deepseek-ai/dsh-client-ui-primitives/client",
      "react",
      "react/jsx-runtime",
    ]);
  });
});

describe.skipIf(!HOST_BUILT)("built host half", () => {
  it("stays an empty ESM plugin row", () => {
    const code = readFileSync(HOST_PATH, "utf8");
    expect(code).toContain("dsh-session-recall");
    expect(code).toContain("apply");
    // The host row delegates everything to the client half.
    expect(code).not.toContain("client.js");
  });
});
