/**
 * CLI & library entrypoint for Kagari offline Harness telemetry.
 * @module telemetry
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeSessionsDir, formatTelemetryReport, type TelemetryReport } from "./analyzer.ts";

export {
  CODE_FILE_EXTENSIONS,
  analyzeSessionList,
  analyzeSessionsDir,
  diffTelemetryReports,
  formatTelemetryReport,
  hasCodeFilePath,
  parseSessionJsonl,
  type MetricDelta,
  type TelemetryOptions,
  type TelemetryReport,
  type ToolCallStats,
} from "./analyzer.ts";
export {
  decompressZstdFrames,
  readSessionJsonlText,
  scanZstdFrames,
  type ZstdFrameRange,
  type ZstdFrameScan,
} from "./zstd-frames.ts";

interface CliOptions {
  dir: string;
  days: number;
  limit: number;
  kagariOnly: boolean;
  json: boolean;
  savePath?: string;
  comparePath?: string;
  help: boolean;
}

function defaultSessionsDir(): string {
  const dshHome =
    typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== ""
      ? process.env.DSH_HOME.trim()
      : join(homedir(), ".dsh");
  return join(dshHome, "sessions-jsonl");
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    dir: defaultSessionsDir(),
    days: 14,
    limit: 0,
    kagariOnly: false,
    json: false,
    help: false,
  };

  const nextValue = (flag: string, index: number): string => {
    const value = argv[index];
    if (value === undefined) {
      throw new Error(`Missing required value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--kagari-only") {
      opts.kagariOnly = true;
    } else if (arg === "--dir") {
      opts.dir = resolve(nextValue(arg, ++i));
    } else if (arg === "--days") {
      opts.days = Math.max(0, Number(nextValue(arg, ++i)));
    } else if (arg === "--limit") {
      opts.limit = Math.max(0, Math.floor(Number(nextValue(arg, ++i))));
    } else if (arg === "--save") {
      opts.savePath = resolve(nextValue(arg, ++i));
    } else if (arg === "--compare") {
      opts.comparePath = resolve(nextValue(arg, ++i));
    }
  }
  return opts;
}

const HELP_TEXT = [
  "Usage: telemetry [options]",
  "",
  "Analyze DSH JSONL / .jsonl.zstd session logs read-only and print zero-PII Harness metrics.",
  "",
  "Options:",
  "  --dir <path>      Session logs directory (default: $DSH_HOME/sessions-jsonl or ~/.dsh/sessions-jsonl)",
  "  --days <n>        Only scan sessions modified in the last N days (default: 14; 0 = all)",
  "  --limit <n>       Cap scanned sessions to newest N files (default: 0 = unlimited)",
  "  --kagari-only     Include only sessions with Kagari preset markers",
  "  --json            Emit machine-readable JSON instead of Markdown summary",
  "  --save <file>     Save the anonymized JSON report to a file",
  "  --compare <file>  Compare against a previously saved JSON baseline report",
  "  -h, --help        Show this help",
].join("\n");

/**
 * Execute the telemetry CLI and return its process exit code.
 * @param argv - CLI arguments (excluding node and script path).
 * @returns exit code (0 on success).
 */
export function runTelemetryCli(argv: readonly string[]): number {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const report = analyzeSessionsDir(opts.dir, {
    days: opts.days,
    limit: opts.limit,
    kagariOnly: opts.kagariOnly,
  });

  if (opts.savePath !== undefined) {
    writeFileSync(opts.savePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  let baseline: TelemetryReport | undefined;
  if (opts.comparePath !== undefined) {
    baseline = JSON.parse(readFileSync(opts.comparePath, "utf8")) as TelemetryReport;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTelemetryReport(report, baseline));
  }
  return 0;
}
