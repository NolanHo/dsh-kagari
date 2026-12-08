#!/usr/bin/env node
/**
 * Cross-platform provisioner for pre-installed scientific computing and plotting
 * runtimes used by `kagari-bash` (`bash({ language: "python" | "node", code })`).
 *
 * Layout under `$DSH_HOME` (default: `~/.dsh`):
 *   `$DSH_HOME/runtime/python/{bin/python,Scripts/python.exe}`  Python venv + CJK matplotlib config
 *   `$DSH_HOME/runtime/node/bin/{node,node.cmd}`               Node wrapper with NODE_PATH + ESM hook
 *   `$DSH_HOME/runtime/node/node_modules/`                     Pre-installed JS/TS math, chart, parsing packages
 *   `$DSH_HOME/scratch/node_modules`                           Symlink/junction -> runtime/node/node_modules
 *   `$DSH_HOME/runtime/manifest.json`                          Installed snapshot metadata
 *
 * Usage:
 *   node packages/kagari/scripts/setup-runtime.mjs [options]
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(SCRIPT_DIR, "..");
export const MANIFEST_PATH = join(PKG_DIR, "runtime-packages.json");

export const USAGE = `Usage: node packages/kagari/scripts/setup-runtime.mjs [options]

Provision pre-installed Python and Node scientific/plotting runtimes for kagari-bash.

Options:
  --dsh-home <dir>   Target DSH home directory (default: $DSH_HOME or ~/.dsh)
  --python-only      Provision (and optionally verify) only the Python runtime
  --node-only        Provision (and optionally verify) only the Node runtime
  --verify           Verify runtimes after provisioning
  --verify-only      Skip provisioning and only verify existing runtimes
  --dry-run          Print planned actions and package lists without making changes
  -h, --help         Show this help message and exit
`;

/**
 * Parse CLI arguments into an explicit options object.
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseArgs(argv, env = process.env) {
  const defaultHome = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  let includePython = true;
  let includeNode = true;
  let skipInstall = false;
  let runVerify = false;
  let dryRun = false;
  let help = false;
  let dshHome = defaultHome;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dsh-home") {
      const value = argv[i + 1];
      if (value === undefined || value === "" || value.startsWith("-")) {
        throw new CliError("Missing value for --dsh-home", 2);
      }
      dshHome = value;
      i += 1;
    } else if (arg.startsWith("--dsh-home=")) {
      const value = arg.slice("--dsh-home=".length);
      if (value === "") {
        throw new CliError("Missing value for --dsh-home", 2);
      }
      dshHome = value;
    } else if (arg === "--python-only") {
      includeNode = false;
    } else if (arg === "--node-only") {
      includePython = false;
    } else if (arg === "--verify") {
      runVerify = true;
    } else if (arg === "--verify-only") {
      skipInstall = true;
      runVerify = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new CliError(`Unknown option: ${arg}`, 2);
    }
  }

  return {
    dshHome,
    installPython: !skipInstall && includePython,
    installNode: !skipInstall && includeNode,
    verifyPython: runVerify && includePython,
    verifyNode: runVerify && includeNode,
    runVerify,
    verifyOnly: skipInstall,
    dryRun,
    help,
  };
}

class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} exitCode
   */
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * Load and parse `runtime-packages.json`.
 * @param {string} [manifestPath]
 */
export function readManifest(manifestPath = MANIFEST_PATH) {
  if (!existsSync(manifestPath)) {
    throw new CliError(`Missing manifest: ${manifestPath}`, 1);
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

/**
 * Flatten package names for a language (`"python"` or `"node"`) from the manifest.
 * @param {Record<string, any>} manifest
 * @param {"python" | "node"} lang
 * @returns {string[]}
 */
export function readPackages(manifest, lang) {
  const groups = manifest?.[lang]?.groups ?? {};
  return Object.values(groups).flat();
}

/**
 * Compute target runtime paths for a given `dshHome` and platform.
 * @param {string} dshHome
 * @param {NodeJS.Platform} [platform]
 */
export function resolvePaths(dshHome, platform = process.platform) {
  const isWindows = platform === "win32";
  const runtimeDir = join(dshHome, "runtime");
  const pyDir = join(runtimeDir, "python");
  const nodeDir = join(runtimeDir, "node");
  const scratchDir = join(dshHome, "scratch");
  const pyBin = isWindows ? join(pyDir, "Scripts", "python.exe") : join(pyDir, "bin", "python");
  const nodeBin = isWindows ? join(nodeDir, "bin", "node.cmd") : join(nodeDir, "bin", "node");
  return {
    isWindows,
    runtimeDir,
    pyDir,
    nodeDir,
    scratchDir,
    pyBin,
    nodeBin,
    manifestFile: join(runtimeDir, "manifest.json"),
    scratchNodeModules: join(scratchDir, "node_modules"),
  };
}

/**
 * Build the ESM fallback resolution hook written into `$DSH_HOME/runtime/node/esm-resolve.mjs`.
 * Uses `new URL("./package.json", import.meta.url).href` directly to avoid double-encoding
 * URLs or corrupting Windows drive paths.
 */
export function buildEsmResolveSource() {
  return `/**
 * ESM fallback hook for the kagari pre-installed Node runtime.
 *
 * Node's ESM resolver ignores NODE_PATH. When a script runs outside
 * \`$DSH_HOME/scratch\` (e.g. \`bash({ language: "node", script: "/path/a.mjs" })\`),
 * fall back bare package specifiers to \`$DSH_HOME/runtime/node/node_modules\`.
 */
import module from "node:module";

const RUNTIME_PARENT = new URL("./package.json", import.meta.url).href;

if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const isBare =
          !specifier.startsWith(".") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:") &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("data:");
        if (!isBare) throw err;
        return nextResolve(specifier, { ...context, parentURL: RUNTIME_PARENT });
      }
    },
  });
}
`;
}

/**
 * Quote a value safely for a POSIX `/bin/sh` script.
 * @param {string} value
 */
function posixQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * Return true when `command` can be invoked with `--version`.
 * @param {string} command
 * @param {boolean} isWindows
 */
function commandExists(command, isWindows) {
  const result = spawnSync(command, ["--version"], {
    stdio: "ignore",
    shell: isWindows,
  });
  return result.error === undefined && result.status === 0;
}

/**
 * Execute a subprocess synchronously, throwing a `CliError` on failure.
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptions} [options]
 */
function runChecked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    throw new CliError(`Failed to run ${command}: ${result.error.message}`, 1);
  }
  if (result.status !== 0) {
    throw new CliError(
      `Command failed with exit code ${result.status ?? 1}: ${command} ${args.join(" ")}`,
      result.status ?? 1,
    );
  }
  return result;
}

/**
 * Run a subprocess and return trimmed stdout.
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptions} [options]
 */
function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) {
    throw new CliError(`Failed to run ${command}: ${result.error.message}`, 1);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    throw new CliError(
      `Command failed (${result.status ?? 1}): ${command} ${args.join(" ")}${stderr ? `\n${stderr}` : ""}`,
      result.status ?? 1,
    );
  }
  return (result.stdout ?? "").trim();
}

/**
 * Provision the Python scientific/plotting runtime venv.
 * @param {ReturnType<typeof resolvePaths>} paths
 * @param {Record<string, any>} manifest
 */
function installPython(paths, manifest) {
  console.log(`==> Provisioning Python scientific/plotting runtime at ${paths.pyDir}`);
  const pyVersion = manifest.python?.version ?? "3.12";
  const pyPkgs = readPackages(manifest, "python");

  if (commandExists("uv", paths.isWindows)) {
    if (!existsSync(paths.pyBin)) {
      runChecked("uv", ["venv", "--python", pyVersion, paths.pyDir], { shell: paths.isWindows });
    }
    runChecked("uv", ["pip", "install", "--python", paths.pyBin, ...pyPkgs], {
      shell: paths.isWindows,
    });
  } else {
    const sysPython = commandExists("python3", paths.isWindows)
      ? "python3"
      : commandExists("python", paths.isWindows)
        ? "python"
        : undefined;
    if (!sysPython) {
      throw new CliError("Neither `uv` nor `python3`/`python` was found in PATH.", 1);
    }
    if (!existsSync(paths.pyBin)) {
      runChecked(sysPython, ["-m", "venv", paths.pyDir], { shell: paths.isWindows });
    }
    runChecked(paths.pyBin, ["-m", "pip", "install", "--upgrade", "pip"]);
    runChecked(paths.pyBin, ["-m", "pip", "install", ...pyPkgs]);
  }

  const matplotlibrc = [
    "# Kagari pre-installed plotting defaults: headless Agg + CJK-safe sans-serif stack",
    "backend: Agg",
    "font.family: sans-serif",
    "font.sans-serif: Noto Sans CJK SC, WenQuanYi Zen Hei, Source Han Sans SC, Hiragino Sans GB, PingFang SC, Microsoft YaHei, DejaVu Sans",
    "axes.unicode_minus: False",
    "savefig.dpi: 150",
    "figure.dpi: 120",
    "",
  ].join("\n");
  writeFileSync(join(paths.pyDir, "matplotlibrc"), matplotlibrc, "utf8");

  const sitePackages = runCapture(paths.pyBin, [
    "-c",
    'import sysconfig; print(sysconfig.get_path("purelib"))',
  ]);
  rmSync(join(sitePackages, "sitecustomize.py"), { force: true });

  const initPy = [
    '"""Configure headless CJK-safe matplotlib defaults for the kagari Python runtime."""',
    "import os",
    "",
    `_rc_dir = ${JSON.stringify(paths.pyDir)}`,
    'os.environ.setdefault("MPLBACKEND", "Agg")',
    'os.environ.setdefault("MATPLOTLIBRC", os.path.join(_rc_dir, "matplotlibrc"))',
    "",
  ].join("\n");
  writeFileSync(join(sitePackages, "_kagari_runtime_init.py"), initPy, "utf8");
  writeFileSync(join(sitePackages, "kagari_runtime.pth"), "import _kagari_runtime_init\n", "utf8");

  const version = runCapture(paths.pyBin, ["--version"]);
  console.log(`    Python ready: ${version}`);
}

/**
 * Create or replace the `<DSH_HOME>/scratch/node_modules` link pointing to the runtime.
 * @param {ReturnType<typeof resolvePaths>} paths
 */
function linkScratchNodeModules(paths) {
  const linkPath = paths.scratchNodeModules;
  const target = paths.isWindows
    ? join(paths.nodeDir, "node_modules")
    : "../runtime/node/node_modules";

  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      unlinkSync(linkPath);
    } else {
      rmSync(linkPath, { recursive: true, force: true });
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  symlinkSync(target, linkPath, paths.isWindows ? "junction" : "dir");
}

/**
 * Provision the Node scientific/plotting runtime and wrapper executable.
 * @param {ReturnType<typeof resolvePaths>} paths
 * @param {Record<string, any>} manifest
 */
function installNode(paths, manifest) {
  console.log(`==> Provisioning Node scientific/plotting runtime at ${paths.nodeDir}`);
  const realNode = process.execPath;
  mkdirSync(join(paths.nodeDir, "bin"), { recursive: true });

  const nodePkgs = readPackages(manifest, "node");
  const pkgJson = {
    name: "kagari-node-runtime",
    private: true,
    type: "module",
    dependencies: Object.fromEntries(nodePkgs.map((pkg) => [pkg, "latest"])),
  };
  writeFileSync(
    join(paths.nodeDir, "package.json"),
    `${JSON.stringify(pkgJson, null, 2)}\n`,
    "utf8",
  );

  if (commandExists("pnpm", paths.isWindows)) {
    runChecked(
      "pnpm",
      [
        "install",
        "--no-frozen-lockfile",
        "--ignore-workspace",
        "--fetch-timeout=300000",
        "--fetch-retries=5",
      ],
      { cwd: paths.nodeDir, shell: paths.isWindows },
    );
  } else if (commandExists("npm", paths.isWindows)) {
    runChecked(
      "npm",
      ["install", "--no-audit", "--no-fund", "--fetch-timeout=300000", "--fetch-retries=5"],
      { cwd: paths.nodeDir, shell: paths.isWindows },
    );
  } else {
    throw new CliError("Neither `pnpm` nor `npm` was found in PATH.", 1);
  }

  writeFileSync(join(paths.nodeDir, "esm-resolve.mjs"), buildEsmResolveSource(), "utf8");

  if (paths.isWindows) {
    const cmdWrapper = [
      "@echo off",
      "setlocal",
      `set "RUNTIME_NODE_DIR=${paths.nodeDir}"`,
      `set "REAL_NODE=${realNode}"`,
      'if defined NODE_PATH (set "NODE_PATH=%RUNTIME_NODE_DIR%\\node_modules;%NODE_PATH%") else (set "NODE_PATH=%RUNTIME_NODE_DIR%\\node_modules")',
      '"%REAL_NODE%" --import "%RUNTIME_NODE_DIR%\\esm-resolve.mjs" %*',
      "",
    ].join("\r\n");
    writeFileSync(paths.nodeBin, cmdWrapper, "utf8");
  } else {
    const shWrapper = [
      "#!/bin/sh",
      "set -eu",
      `RUNTIME_NODE_DIR=${posixQuote(paths.nodeDir)}`,
      `REAL_NODE=${posixQuote(realNode)}`,
      'export NODE_PATH="${RUNTIME_NODE_DIR}/node_modules${NODE_PATH:+:${NODE_PATH}}"',
      'exec "$REAL_NODE" --import "${RUNTIME_NODE_DIR}/esm-resolve.mjs" "$@"',
      "",
    ].join("\n");
    writeFileSync(paths.nodeBin, shWrapper, "utf8");
    chmodSync(paths.nodeBin, 0o755);
  }

  linkScratchNodeModules(paths);

  const version = runCapture(paths.nodeBin, ["--version"], { shell: paths.isWindows });
  console.log(`    Node ready: ${version}`);
}

/**
 * Write `$DSH_HOME/runtime/manifest.json` snapshot metadata.
 * @param {string} dshHome
 * @param {ReturnType<typeof resolvePaths>} paths
 * @param {Record<string, any>} manifest
 */
function writeManifest(dshHome, paths, manifest) {
  const out = {
    updatedAt: new Date().toISOString(),
    dshHome,
    pythonBin: paths.pyBin,
    nodeBin: paths.nodeBin,
    packages: manifest,
  };
  writeFileSync(paths.manifestFile, `${JSON.stringify(out, null, 2)}\n`, "utf8");
}

const PYTHON_VERIFY_SCRIPT = `import os, sys, tempfile, warnings
import numpy as np
import scipy.integrate as integrate
import sympy as sp
import pandas as pd
import polars as pl
import duckdb
import matplotlib
import matplotlib.pyplot as plt
import seaborn as sns
import plotly.graph_objects as go
import PIL.Image as Image
import openpyxl
import pypdf
import pymupdf
import httpx
import pydantic

# Scientific calculation check
val, _ = integrate.quad(lambda x: np.sin(x) / x if x != 0 else 1.0, 0, np.pi)
x = sp.Symbol("x")
deriv = sp.diff(sp.sin(x) ** 2, x)
assert abs(val - 1.851937051982466) < 1e-6, val
assert str(deriv) == "2*sin(x)*cos(x)", deriv

# Headless plotting check (must produce non-empty PNG; missing CJK fonts warn instead of failing)
with tempfile.TemporaryDirectory() as d:
    out = os.path.join(d, "sinc_zh.png")
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        xs = np.linspace(-10, 10, 400)
        ys = np.sinc(xs)
        fig, ax = plt.subplots(figsize=(6, 3.5))
        ax.plot(xs, ys, label="sinc(x)")
        ax.set_title("科学计算与中文绘图测试：sinc(x) 曲线 (-10 到 10)")
        ax.set_xlabel("横轴 x")
        ax.set_ylabel("纵轴 y")
        ax.legend()
        ax.grid(True, alpha=0.3)
        fig.savefig(out)
        plt.close(fig)
    glyph_warns = [str(w.message) for w in caught if "missing from font" in str(w.message).lower()]
    size = os.path.getsize(out)
    assert size > 5000, f"PNG too small: {size}"
    if glyph_warns:
        print(
            "    WARN: matplotlib CJK font not found (rendered PNG OK, but CJK labels may show missing-glyph boxes).\\n"
            "          Install a CJK font for crisp Chinese/Japanese/Korean plots:\\n"
            "            - Debian/Ubuntu: sudo apt-get install -y fonts-noto-cjk\\n"
            "            - Fedora/RHEL:   sudo dnf install -y google-noto-sans-cjk-ttc-fonts\\n"
            "            - macOS:         Hiragino Sans GB / PingFang SC (built-in; clear ~/.matplotlib fontlist cache if needed)\\n"
            "            - Windows:       Microsoft YaHei (built-in)",
            file=sys.stderr,
        )
    print(f"    Python OK: backend={matplotlib.get_backend()}, fonts={matplotlib.rcParams['font.sans-serif'][:2]}, png={size}B")
`;

const NODE_VERIFY_SCRIPT = `import * as math from "mathjs";
import * as d3 from "d3";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import * as ss from "simple-statistics";
import Papa from "papaparse";
import ExcelJS from "exceljs";

const det = math.det([[1, 2], [3, 4]]);
if (det !== -2) throw new Error(\`unexpected det: \${det}\`);
const mean = ss.mean([10, 20, 30]);
if (mean !== 20) throw new Error(\`unexpected mean: \${mean}\`);
const scale = d3.scaleLinear().domain([0, 10]).range([0, 100]);
if (scale(5) !== 50) throw new Error(\`unexpected scale: \${scale(5)}\`);
const parsed = Papa.parse("a,b\\n1,2", { header: true });
if (parsed.data[0].b !== "2") throw new Error("papaparse failed");

const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet("Sheet1");
ws.addRow(["a", "b"]);
ws.addRow([1, 2]);
const xlsxBuf = await wb.xlsx.writeBuffer();
if (xlsxBuf.byteLength === 0) throw new Error("exceljs failed");

const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#1e293b"/><text x="16" y="48" fill="#f8fafc" font-size="20">d3+resvg OK</text></svg>\`;
const png = new Resvg(svg).render().asPng();
const meta = await sharp(png).metadata();
if (meta.width !== 200 || meta.height !== 80) throw new Error("sharp metadata mismatch");
console.log(\`    Node OK: det=\${det}, mean=\${mean}, xlsx=\${xlsxBuf.byteLength}B, png=\${png.length}B (\${meta.width}x\${meta.height})\`);
`;

/**
 * Verify provisioned Python and/or Node runtimes.
 * @param {string} dshHome
 * @param {ReturnType<typeof resolvePaths>} paths
 * @param {ReturnType<typeof parseArgs>} opts
 */
function verifyRuntimes(dshHome, paths, opts) {
  console.log(`==> Verifying pre-installed runtimes under ${dshHome}`);
  if (opts.verifyPython) {
    if (!existsSync(paths.pyBin)) {
      throw new CliError(`FAIL: missing ${paths.pyBin}`, 1);
    }
    runChecked(paths.pyBin, ["-"], {
      input: PYTHON_VERIFY_SCRIPT,
      encoding: "utf8",
      stdio: ["pipe", "inherit", "inherit"],
    });
  }

  if (opts.verifyNode) {
    if (!existsSync(paths.nodeBin)) {
      throw new CliError(`FAIL: missing ${paths.nodeBin}`, 1);
    }
    const verifyDir = mkdtempSync(join(tmpdir(), "kagari-node-verify-"));
    try {
      const verifyScript = join(verifyDir, "verify.mjs");
      writeFileSync(verifyScript, NODE_VERIFY_SCRIPT, "utf8");
      runChecked(paths.nodeBin, [verifyScript], { shell: paths.isWindows });
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  }
}

/**
 * Print planned operations and package lists for `--dry-run`.
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {ReturnType<typeof resolvePaths>} paths
 * @param {Record<string, any>} manifest
 */
function printDryRunPlan(opts, paths, manifest) {
  const pyPkgs = readPackages(manifest, "python");
  const nodePkgs = readPackages(manifest, "node");
  const pyVersion = manifest.python?.version ?? "3.12";

  console.log("[dry-run] Planned runtime provisioning:");
  console.log(`  DSH home:        ${opts.dshHome}`);
  console.log(`  Manifest:        ${MANIFEST_PATH}`);
  console.log(`  Python target:   ${paths.pyBin}`);
  console.log(`  Node target:     ${paths.nodeBin}`);
  console.log(`  Scratch link:    ${paths.scratchNodeModules}`);
  console.log(`  Snapshot file:   ${paths.manifestFile}`);

  if (opts.installPython) {
    console.log(
      `  [plan] Install Python ${pyVersion} (${pyPkgs.length} packages): ${pyPkgs.join(", ")}`,
    );
  }
  if (opts.installNode) {
    console.log(`  [plan] Install Node (${nodePkgs.length} packages): ${nodePkgs.join(", ")}`);
  }
  if (!opts.verifyOnly) {
    console.log(`  [plan] Write runtime snapshot: ${paths.manifestFile}`);
  }
  if (opts.runVerify) {
    const targets = [];
    if (opts.verifyPython) targets.push("python");
    if (opts.verifyNode) targets.push("node");
    console.log(`  [plan] Verify runtimes: ${targets.join(", ")}`);
  }
  console.log("[dry-run] No files written or packages installed.");
}

/**
 * Execute the CLI entrypoint.
 * @param {readonly string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const manifest = readManifest(MANIFEST_PATH);
  const paths = resolvePaths(opts.dshHome);

  if (opts.dryRun) {
    printDryRunPlan(opts, paths, manifest);
    return 0;
  }

  mkdirSync(paths.runtimeDir, { recursive: true });
  mkdirSync(paths.scratchDir, { recursive: true });

  if (opts.installPython) {
    installPython(paths, manifest);
  }
  if (opts.installNode) {
    installNode(paths, manifest);
  }
  if (!opts.verifyOnly) {
    writeManifest(opts.dshHome, paths, manifest);
  }
  if (opts.runVerify) {
    verifyRuntimes(opts.dshHome, paths, opts);
  }

  console.log("==> Done.");
  return 0;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    process.exitCode = main();
  } catch (err) {
    if (err instanceof CliError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
    } else {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}
