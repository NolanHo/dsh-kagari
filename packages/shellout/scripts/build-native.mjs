/**
 * Cross-platform builder for `dsh-shellout-native` (`.node`) and `dsh-runner-sup`.
 *
 * Compiles the Rust N-API cdylib and supervisor binary in release mode and
 * copies them to `packages/shellout/native/` (or explicit `--out-addon` / `--out-sup`).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const shelloutRoot = resolve(here, "..");
const nativeDir = join(shelloutRoot, "native");
const runnerDir = join(shelloutRoot, "runner-rs");

const args = process.argv.slice(2);
const targetIdx = args.indexOf("--target");
const targetTriple =
  targetIdx >= 0 && typeof args[targetIdx + 1] === "string" ? args[targetIdx + 1] : undefined;
const outAddonIdx = args.indexOf("--out-addon");
const explicitAddon =
  outAddonIdx >= 0 && typeof args[outAddonIdx + 1] === "string" ? args[outAddonIdx + 1] : undefined;
const outSupIdx = args.indexOf("--out-sup");
const explicitSup =
  outSupIdx >= 0 && typeof args[outSupIdx + 1] === "string" ? args[outSupIdx + 1] : undefined;

const targetArgs = targetTriple !== undefined ? ["--target", targetTriple] : [];

execFileSync("cargo", ["build", "--release", ...targetArgs], {
  cwd: nativeDir,
  stdio: "inherit",
});
execFileSync("cargo", ["build", "--release", "--bin", "dsh-runner-sup", ...targetArgs], {
  cwd: runnerDir,
  stdio: "inherit",
});

function resolveTargetBase(crateDir) {
  const envDir = process.env.CARGO_TARGET_DIR;
  if (envDir !== undefined && envDir.length > 0) {
    return isAbsolute(envDir) ? envDir : resolve(crateDir, envDir);
  }
  return join(crateDir, "target");
}

function artifactDirFor(crateDir) {
  const base = resolveTargetBase(crateDir);
  return targetTriple !== undefined ? join(base, targetTriple, "release") : join(base, "release");
}

const isDarwin =
  targetTriple !== undefined
    ? targetTriple.includes("apple-darwin")
    : process.platform === "darwin";
const libName = isDarwin ? "libdsh_shellout_native.dylib" : "libdsh_shellout_native.so";
const srcAddon = join(artifactDirFor(nativeDir), libName);
const srcSup = join(artifactDirFor(runnerDir), "dsh-runner-sup");

if (!existsSync(srcAddon)) {
  throw new Error(`Expected compiled shellout addon at ${srcAddon}`);
}
if (!existsSync(srcSup)) {
  throw new Error(`Expected compiled dsh-runner-sup binary at ${srcSup}`);
}

const dstAddon =
  explicitAddon !== undefined
    ? isAbsolute(explicitAddon)
      ? explicitAddon
      : resolve(shelloutRoot, explicitAddon)
    : join(nativeDir, "dsh_shellout_native.node");
const dstSup =
  explicitSup !== undefined
    ? isAbsolute(explicitSup)
      ? explicitSup
      : resolve(shelloutRoot, explicitSup)
    : join(nativeDir, "dsh-runner-sup");

mkdirSync(dirname(dstAddon), { recursive: true });
mkdirSync(dirname(dstSup), { recursive: true });
copyFileSync(srcAddon, dstAddon);
copyFileSync(srcSup, dstSup);
console.log(`Built shellout native addon: ${dstAddon}`);
console.log(`Built shellout supervisor binary: ${dstSup}`);
