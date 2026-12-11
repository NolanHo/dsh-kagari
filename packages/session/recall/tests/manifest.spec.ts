/**
 * Pins the plugin manifest fields the shell reads: the bundle patch row, the
 * client-face declaration, the compatibility range, and the exported build
 * artifacts. These are deployment contract, not packaging preference.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface Manifest {
  name?: string;
  engines?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  exports?: Record<string, unknown>;
  files?: readonly string[];
  dsh?: {
    bundle?: { patch?: string };
    client?: { platform?: string; inject?: readonly string[]; external?: readonly string[] };
    compatibility?: { dsh?: string; dshReleases?: Record<string, string> };
  };
}

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
) as Manifest;

describe("plugin manifest", () => {
  it("is the dsh-session-recall bundle with a host row patch", () => {
    expect(manifest.name).toBe("dsh-session-recall");
    expect(manifest.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
  });

  it("declares the web client face and only the conversation package dependency", () => {
    expect(manifest.dsh?.client?.platform).toBe("web");
    expect(manifest.dsh?.client?.inject).toEqual(["@deepseek-ai/dsh-client-ui-conversation"]);
    expect(manifest.dsh?.client?.external).toBeUndefined();
  });

  it("targets the deployed dsh release", () => {
    expect(manifest.engines?.dsh).toBe(">=0.3.0-alpha.1 <0.3.1");
    expect(manifest.engines?.node).toBe("^24.22.3 || >=26.13.1");
    expect(manifest.peerDependencies?.["@deepseek-ai/dsh-client-ui-primitives"]).toBe(
      ">=0.3.0-alpha.1 <0.3.1",
    );
  });

  it("exports the built client bundle and keeps it in the package files", () => {
    expect(manifest.exports?.["./client"]).toEqual({
      types: "./lib/types/client/index.d.ts",
      default: "./lib/client.js",
    });
    expect(manifest.files).toContain("lib/client.js");
    expect(manifest.files).toContain("lib/index.js");
  });
});
