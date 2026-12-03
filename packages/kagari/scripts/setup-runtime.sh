#!/usr/bin/env bash
# Provision pre-installed scientific computing and plotting runtimes for
# `kagari-bash` (`bash({ language: "python" | "node", code })`).
#
# Layout under $DSH_HOME (default: ~/.dsh):
#   $DSH_HOME/runtime/python/bin/python        uv-managed Python venv + CJK matplotlib config
#   $DSH_HOME/runtime/node/bin/node            Node wrapper with NODE_PATH + ESM hook
#   $DSH_HOME/runtime/node/node_modules/       Pre-installed JS/TS math, chart, parsing packages
#   $DSH_HOME/scratch/node_modules             Symlink -> ../runtime/node/node_modules
#   $DSH_HOME/runtime/manifest.json            Installed snapshot metadata
#
# Usage:
#   bash packages/kagari/scripts/setup-runtime.sh [--dsh-home DIR] [--python-only] [--node-only] [--verify]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MANIFEST="$PKG_DIR/runtime-packages.json"

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
INSTALL_PYTHON=1
INSTALL_NODE=1
RUN_VERIFY=0
VERIFY_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dsh-home)
      DSH_HOME_DIR="$2"
      shift 2
      ;;
    --python-only)
      INSTALL_NODE=0
      shift
      ;;
    --node-only)
      INSTALL_PYTHON=0
      shift
      ;;
    --verify)
      RUN_VERIFY=1
      shift
      ;;
    --verify-only)
      INSTALL_PYTHON=0
      INSTALL_NODE=0
      RUN_VERIFY=1
      VERIFY_ONLY=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

[ -f "$MANIFEST" ] || { echo "Missing manifest: $MANIFEST" >&2; exit 1; }

RUNTIME_DIR="$DSH_HOME_DIR/runtime"
PY_DIR="$RUNTIME_DIR/python"
NODE_DIR="$RUNTIME_DIR/node"
SCRATCH_DIR="$DSH_HOME_DIR/scratch"
mkdir -p "$RUNTIME_DIR" "$SCRATCH_DIR"

read_pkgs() {
  local lang="$1"
  node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const groups = data[process.argv[2]]?.groups ?? {};
    const pkgs = Object.values(groups).flat();
    process.stdout.write(pkgs.join("\n"));
  ' "$MANIFEST" "$lang"
}

install_python() {
  echo "==> Provisioning Python scientific/plotting runtime at $PY_DIR"
  local py_version
  py_version="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(d.python?.version ?? "3.12");' "$MANIFEST")"
  mapfile -t py_pkgs < <(read_pkgs python)

  if command -v uv >/dev/null 2>&1; then
    if [ ! -x "$PY_DIR/bin/python" ]; then
      uv venv --python "$py_version" "$PY_DIR"
    fi
    uv pip install --python "$PY_DIR/bin/python" "${py_pkgs[@]}"
  else
    if [ ! -x "$PY_DIR/bin/python" ]; then
      python3 -m venv "$PY_DIR"
    fi
    "$PY_DIR/bin/python" -m pip install --upgrade pip
    "$PY_DIR/bin/python" -m pip install "${py_pkgs[@]}"
  fi

  cat > "$PY_DIR/matplotlibrc" <<'EOF'
# Kagari pre-installed plotting defaults: headless Agg + CJK-safe sans-serif stack
backend: Agg
font.family: sans-serif
font.sans-serif: Noto Sans CJK SC, WenQuanYi Zen Hei, Source Han Sans SC, PingFang SC, Microsoft YaHei, DejaVu Sans
axes.unicode_minus: False
savefig.dpi: 150
figure.dpi: 120
EOF

  local site_packages
  site_packages="$("$PY_DIR/bin/python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"
  rm -f "$site_packages/sitecustomize.py"
  cat > "$site_packages/_kagari_runtime_init.py" <<EOF
"""Configure headless CJK-safe matplotlib defaults for the kagari Python runtime."""
import os

_rc_dir = ${PY_DIR@Q}
os.environ.setdefault("MPLBACKEND", "Agg")
os.environ.setdefault("MATPLOTLIBRC", os.path.join(_rc_dir, "matplotlibrc"))
EOF
  printf 'import _kagari_runtime_init\n' > "$site_packages/kagari_runtime.pth"

  echo "    Python ready: $("$PY_DIR/bin/python" --version)"
}

install_node() {
  echo "==> Provisioning Node scientific/plotting runtime at $NODE_DIR"
  local real_node
  real_node="$(command -v node)"
  [ -n "$real_node" ] || { echo "node binary not found in PATH" >&2; exit 1; }
  mkdir -p "$NODE_DIR/bin"

  mapfile -t node_pkgs < <(read_pkgs node)
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = process.argv[1];
    const pkgs = process.argv.slice(2);
    const deps = Object.fromEntries(pkgs.map((p) => [p, "latest"]));
    const pkgJson = {
      name: "kagari-node-runtime",
      private: true,
      type: "module",
      dependencies: deps,
    };
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkgJson, null, 2) + "\n");
  ' "$NODE_DIR" "${node_pkgs[@]}"

  if command -v pnpm >/dev/null 2>&1; then
    (cd "$NODE_DIR" && pnpm install --no-frozen-lockfile --ignore-workspace --fetch-timeout=300000 --fetch-retries=5)
  else
    (cd "$NODE_DIR" && npm install --no-audit --no-fund --fetch-timeout=300000 --fetch-retries=5)
  fi

  cat > "$NODE_DIR/esm-resolve.mjs" <<'EOF'
/**
 * ESM fallback hook for the kagari pre-installed Node runtime.
 *
 * Node's ESM resolver ignores NODE_PATH. When a script runs outside
 * `$DSH_HOME/scratch` (e.g. `bash({ language: "node", script: "/path/a.mjs" })`),
 * fall back bare package specifiers to `$DSH_HOME/runtime/node/node_modules`.
 */
import module from "node:module";
import { pathToFileURL } from "node:url";

const RUNTIME_PARENT = pathToFileURL(
  new URL("./package.json", import.meta.url).pathname,
).href;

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
EOF

  cat > "$NODE_DIR/bin/node" <<EOF
#!/usr/bin/env bash
set -euo pipefail
RUNTIME_NODE_DIR=${NODE_DIR@Q}
REAL_NODE=${real_node@Q}
export NODE_PATH="\${RUNTIME_NODE_DIR}/node_modules\${NODE_PATH:+:\${NODE_PATH}}"
exec "\$REAL_NODE" --import "\${RUNTIME_NODE_DIR}/esm-resolve.mjs" "\$@"
EOF
  chmod +x "$NODE_DIR/bin/node"

  # Symlink <DSH_HOME>/scratch/node_modules so inline .mjs scratch files resolve
  # pre-installed ESM packages natively with zero extra lookup overhead.
  ln -sfn "../runtime/node/node_modules" "$SCRATCH_DIR/node_modules"
  echo "    Node ready: $("$NODE_DIR/bin/node" --version)"
}

write_manifest() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const out = {
      updatedAt: new Date().toISOString(),
      dshHome: process.argv[2],
      pythonBin: path.join(process.argv[2], "runtime/python/bin/python"),
      nodeBin: path.join(process.argv[2], "runtime/node/bin/node"),
      packages: manifest,
    };
    fs.writeFileSync(path.join(process.argv[2], "runtime/manifest.json"), JSON.stringify(out, null, 2) + "\n");
  ' "$MANIFEST" "$DSH_HOME_DIR"
}

verify_runtimes() {
  echo "==> Verifying pre-installed runtimes under $DSH_HOME_DIR"
  if [ "$VERIFY_ONLY" -eq 1 ] || [ "$INSTALL_PYTHON" -eq 1 ]; then
    [ -x "$PY_DIR/bin/python" ] || { echo "FAIL: missing $PY_DIR/bin/python" >&2; exit 1; }
    "$PY_DIR/bin/python" - <<'PY'
import os, tempfile, warnings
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

# Headless CJK plotting check (must produce non-empty PNG without missing-glyph warnings)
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
    assert not glyph_warns, f"CJK font warnings: {glyph_warns}"
    size = os.path.getsize(out)
    assert size > 5000, f"PNG too small: {size}"
    print(f"    Python OK: backend={matplotlib.get_backend()}, fonts={matplotlib.rcParams['font.sans-serif'][:2]}, png={size}B")
PY
  fi

  if [ "$VERIFY_ONLY" -eq 1 ] || [ "$INSTALL_NODE" -eq 1 ]; then
    [ -x "$NODE_DIR/bin/node" ] || { echo "FAIL: missing $NODE_DIR/bin/node" >&2; exit 1; }
    local tmp_script
    tmp_script="$(mktemp /tmp/kagari-node-verify-XXXXXX.mjs)"
    trap 'rm -f "$tmp_script"' RETURN
    cat > "$tmp_script" <<'MJS'
import * as math from "mathjs";
import * as d3 from "d3";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import * as ss from "simple-statistics";
import Papa from "papaparse";

const det = math.det([[1, 2], [3, 4]]);
if (det !== -2) throw new Error(`unexpected det: ${det}`);
const mean = ss.mean([10, 20, 30]);
if (mean !== 20) throw new Error(`unexpected mean: ${mean}`);
const scale = d3.scaleLinear().domain([0, 10]).range([0, 100]);
if (scale(5) !== 50) throw new Error(`unexpected scale: ${scale(5)}`);
const parsed = Papa.parse("a,b\n1,2", { header: true });
if (parsed.data[0].b !== "2") throw new Error("papaparse failed");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#1e293b"/><text x="16" y="48" fill="#f8fafc" font-size="20">d3+resvg OK</text></svg>`;
const png = new Resvg(svg).render().asPng();
const meta = await sharp(png).metadata();
if (meta.width !== 200 || meta.height !== 80) throw new Error("sharp metadata mismatch");
console.log(`    Node OK: det=${det}, mean=${mean}, png=${png.length}B (${meta.width}x${meta.height})`);
MJS
    "$NODE_DIR/bin/node" "$tmp_script"
  fi
}

[ "$INSTALL_PYTHON" -eq 1 ] && install_python
[ "$INSTALL_NODE" -eq 1 ] && install_node
if [ "$VERIFY_ONLY" -eq 0 ]; then
  write_manifest
fi
[ "$RUN_VERIFY" -eq 1 ] && verify_runtimes
echo "==> Done."
