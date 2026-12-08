import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MANIFEST_PATH,
  buildEsmResolveSource,
  parseArgs,
  readManifest,
  readPackages,
  resolvePaths,
} from "../scripts/setup-runtime.mjs";

const SETUP_MJS = fileURLToPath(new URL("../scripts/setup-runtime.mjs", import.meta.url));
const SETUP_SH = fileURLToPath(new URL("../scripts/setup-runtime.sh", import.meta.url));

/**
 * Run a command and return its spawnSync result with UTF-8 output.
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function runCli(command, args, env = process.env) {
  return spawnSync(command, args, {
    encoding: "utf8",
    env,
  });
}

test("runtime-packages.json includes exceljs and excludes vulnerable xlsx", () => {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const manifest = readManifest();
  assert.deepEqual(manifest, raw);

  const nodePackages = readPackages(manifest, "node");
  const pythonPackages = readPackages(manifest, "python");

  assert.ok(nodePackages.includes("exceljs"), "exceljs must be present in node packages");
  assert.equal(nodePackages.includes("xlsx"), false, "xlsx must be absent from node packages");
  assert.ok(
    manifest.node.groups.formats.includes("exceljs"),
    "exceljs must be listed under node.groups.formats",
  );
  assert.ok(pythonPackages.includes("numpy"), "python scientific packages should be present");
  assert.ok(pythonPackages.includes("matplotlib"), "python plotting packages should be present");
});

test("setup-runtime.mjs --help and -h print usage and exit 0", () => {
  for (const flag of ["--help", "-h"]) {
    const res = runCli(process.execPath, [SETUP_MJS, flag]);
    assert.equal(res.status, 0, `${flag} exited with ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /Usage: node packages\/kagari\/scripts\/setup-runtime\.mjs/);
    for (const opt of [
      "--dsh-home",
      "--python-only",
      "--node-only",
      "--verify",
      "--verify-only",
      "--dry-run",
      "--help",
    ]) {
      assert.ok(res.stdout.includes(opt), `help output should document ${opt}`);
    }
  }
});

test("setup-runtime.mjs --dry-run prints planned actions without touching filesystem", () => {
  const parent = mkdtempSync(join(tmpdir(), "kagari-setup-runtime-test-"));
  const fakeHome = join(parent, "dsh-home-does-not-exist");
  try {
    const res = runCli(process.execPath, [
      SETUP_MJS,
      "--dry-run",
      "--verify",
      "--dsh-home",
      fakeHome,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(fakeHome), false, "--dry-run must not create --dsh-home");
    assert.match(res.stdout, /\[dry-run\] Planned runtime provisioning:/);
    assert.ok(res.stdout.includes(fakeHome), "output should include target --dsh-home");
    assert.match(res.stdout, /\[plan\] Install Python/);
    assert.match(res.stdout, /\[plan\] Install Node/);
    assert.match(res.stdout, /\[plan\] Verify runtimes: python, node/);
    assert.ok(res.stdout.includes("exceljs"), "dry-run package list should include exceljs");
    assert.doesNotMatch(res.stdout, /\bxlsx\b/, "dry-run package list must not include xlsx");

    const pyOnly = runCli(process.execPath, [
      SETUP_MJS,
      "--dry-run",
      "--python-only",
      `--dsh-home=${fakeHome}`,
    ]);
    assert.equal(pyOnly.status, 0, pyOnly.stderr);
    assert.match(pyOnly.stdout, /\[plan\] Install Python/);
    assert.doesNotMatch(pyOnly.stdout, /\[plan\] Install Node/);

    const nodeOnly = runCli(process.execPath, [
      SETUP_MJS,
      "--dry-run",
      "--node-only",
      "--dsh-home",
      fakeHome,
    ]);
    assert.equal(nodeOnly.status, 0, nodeOnly.stderr);
    assert.doesNotMatch(nodeOnly.stdout, /\[plan\] Install Python/);
    assert.match(nodeOnly.stdout, /\[plan\] Install Node/);

    const verifyOnly = runCli(process.execPath, [
      SETUP_MJS,
      "--dry-run",
      "--verify-only",
      "--dsh-home",
      fakeHome,
    ]);
    assert.equal(verifyOnly.status, 0, verifyOnly.stderr);
    assert.doesNotMatch(verifyOnly.stdout, /\[plan\] Install Python/);
    assert.doesNotMatch(verifyOnly.stdout, /\[plan\] Install Node/);
    assert.doesNotMatch(verifyOnly.stdout, /\[plan\] Write runtime snapshot/);
    assert.match(verifyOnly.stdout, /\[plan\] Verify runtimes: python, node/);

    const verifyNodeOnly = runCli(process.execPath, [
      SETUP_MJS,
      "--dry-run",
      "--verify-only",
      "--node-only",
      "--dsh-home",
      fakeHome,
    ]);
    assert.equal(verifyNodeOnly.status, 0, verifyNodeOnly.stderr);
    assert.match(verifyNodeOnly.stdout, /\[plan\] Verify runtimes: node$/m);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("setup-runtime.mjs rejects unknown flags and missing --dsh-home value", () => {
  const unknown = runCli(process.execPath, [SETUP_MJS, "--unknown-flag"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option: --unknown-flag/);

  const missingVal = runCli(process.execPath, [SETUP_MJS, "--dsh-home"]);
  assert.equal(missingVal.status, 2);
  assert.match(missingVal.stderr, /Missing value for --dsh-home/);
});

test("generated esm-resolve hook uses URL href directly without pathToFileURL double-encoding", () => {
  const src = buildEsmResolveSource();
  assert.ok(
    src.includes('const RUNTIME_PARENT = new URL("./package.json", import.meta.url).href;'),
    "hook must derive RUNTIME_PARENT directly from new URL(...).href",
  );
  assert.equal(
    src.includes("pathToFileURL"),
    false,
    "hook must not re-encode URL.pathname through pathToFileURL",
  );
});

test("resolvePaths and parseArgs handle POSIX and Windows layouts", () => {
  const posix = resolvePaths("/tmp/my dsh", "linux");
  assert.equal(posix.pyBin, join("/tmp/my dsh", "runtime", "python", "bin", "python"));
  assert.equal(posix.nodeBin, join("/tmp/my dsh", "runtime", "node", "bin", "node"));

  const win = resolvePaths("C:\\Users\\dev\\.dsh", "win32");
  assert.equal(win.isWindows, true);
  assert.ok(win.pyBin.endsWith(join("Scripts", "python.exe")));
  assert.ok(win.nodeBin.endsWith(join("bin", "node.cmd")));

  const parsed = parseArgs(["--node-only", "--verify"], { DSH_HOME: "/custom/dsh" });
  assert.equal(parsed.dshHome, "/custom/dsh");
  assert.equal(parsed.installPython, false);
  assert.equal(parsed.installNode, true);
  assert.equal(parsed.runVerify, true);
});

test("setup-runtime.sh forwards --dry-run arguments cleanly to setup-runtime.mjs", () => {
  const parent = mkdtempSync(join(tmpdir(), "kagari-setup-sh-test-"));
  const fakeHome = join(parent, "dsh-home-sh");
  try {
    const res = runCli("sh", [SETUP_SH, "--dry-run", "--dsh-home", fakeHome]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(fakeHome), false, "wrapper --dry-run must not create --dsh-home");
    assert.match(res.stdout, /\[dry-run\] Planned runtime provisioning:/);
    assert.ok(res.stdout.includes(fakeHome));
    assert.ok(res.stdout.includes("exceljs"));
    assert.doesNotMatch(res.stdout, /\bxlsx\b/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
