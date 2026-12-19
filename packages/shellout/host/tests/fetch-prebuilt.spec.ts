import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  fetchShelloutPrebuilt,
  parseSha256Sums,
  shelloutPrebuiltAssets,
  verifySha256,
} from "../scripts/fetch-prebuilt.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("shellout fetch-prebuilt", () => {
  test("maps the four Unix targets and skips Windows or Linux musl", () => {
    expect(shelloutPrebuiltAssets("linux", "x64", false)).toEqual({
      addonAsset: "dsh_shellout.linux-x64.node",
      supAsset: "dsh-runner-sup.linux-x64",
    });
    expect(shelloutPrebuiltAssets("linux", "arm64", false)).toEqual({
      addonAsset: "dsh_shellout.linux-arm64.node",
      supAsset: "dsh-runner-sup.linux-arm64",
    });
    expect(shelloutPrebuiltAssets("darwin", "arm64", false)).toEqual({
      addonAsset: "dsh_shellout.darwin-arm64.node",
      supAsset: "dsh-runner-sup.darwin-arm64",
    });
    expect(shelloutPrebuiltAssets("darwin", "x64", false)).toEqual({
      addonAsset: "dsh_shellout.darwin-x64.node",
      supAsset: "dsh-runner-sup.darwin-x64",
    });
    expect(shelloutPrebuiltAssets("win32", "x64", false)).toBeUndefined();
    expect(shelloutPrebuiltAssets("linux", "x64", true)).toBeUndefined();
  });

  test("downloads, verifies SHA-256, and writes addon + sup atomically", async () => {
    const root = makeTempDir("dsh-shellout-prebuilt-");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const nativeDir = join(root, "native");
    const addonBytes = Buffer.from("fake-shellout-addon");
    const supBytes = Buffer.from("fake-dsh-runner-sup");
    const addonHash = createHash("sha256").update(addonBytes).digest("hex");
    const supHash = createHash("sha256").update(supBytes).digest("hex");

    expect(
      parseSha256Sums(
        `${addonHash}  dsh_shellout.darwin-arm64.node\n`,
        "dsh_shellout.darwin-arm64.node",
      ),
    ).toBe(addonHash);
    expect(verifySha256(addonBytes, addonHash)).toBe(true);

    const mockFetch = async (url: string) => {
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(
          `${addonHash}  dsh_shellout.darwin-arm64.node\n${supHash}  dsh-runner-sup.darwin-arm64\n`,
          { status: 200 },
        );
      }
      if (url.endsWith("/dsh_shellout.darwin-arm64.node")) {
        return new Response(addonBytes, { status: 200 });
      }
      if (url.endsWith("/dsh-runner-sup.darwin-arm64")) {
        return new Response(supBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const result = await fetchShelloutPrebuilt({
      hostPkgRoot: root,
      nativeDir,
      platform: "darwin",
      arch: "arm64",
      isMusl: false,
      env: { DSH_SHELLOUT_QUIET: "1" },
      fetch: mockFetch,
      verifyLoad: false,
    });

    expect(result.status).toBe("installed");
    expect(readFileSync(join(nativeDir, "dsh_shellout.darwin-arm64.node"))).toEqual(addonBytes);
    expect(readFileSync(join(nativeDir, "dsh-runner-sup.darwin-arm64"))).toEqual(supBytes);
  });

  test("rejects checksum mismatch without leaving files behind", async () => {
    const root = makeTempDir("dsh-shellout-mismatch-");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const nativeDir = join(root, "native");

    const mockFetch = async (url: string) => {
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(
          `${"0".repeat(64)}  dsh_shellout.linux-x64.node\n${"1".repeat(64)}  dsh-runner-sup.linux-x64\n`,
          { status: 200 },
        );
      }
      return new Response(Buffer.from("corrupt"), { status: 200 });
    };

    const result = await fetchShelloutPrebuilt({
      hostPkgRoot: root,
      nativeDir,
      platform: "linux",
      arch: "x64",
      isMusl: false,
      env: { DSH_SHELLOUT_QUIET: "1" },
      fetch: mockFetch,
      verifyLoad: false,
    });

    expect(result.status).toBe("checksum-mismatch");
    expect(existsSync(join(nativeDir, "dsh_shellout.linux-x64.node"))).toBe(false);
    expect(existsSync(join(nativeDir, "dsh-runner-sup.linux-x64"))).toBe(false);
  });
});
