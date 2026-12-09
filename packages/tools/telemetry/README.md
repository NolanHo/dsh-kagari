# dsh-kagari-telemetry

Read-only, zero-PII offline telemetry analyzer and baseline comparator for DeepSeek Harness (`.jsonl` and multi-frame `.jsonl.zstd`) session logs.

## Usage

```sh
pnpm run telemetry -- --days 14
pnpm --filter dsh-kagari-telemetry telemetry -- --days 14 --json
```

## Exports

- **Analyzer (`src/analyzer.ts`)**: `analyzeSessionsDir`, `analyzeSessionList`, `parseSessionJsonl`, `diffTelemetryReports`, `formatTelemetryReport`.
- **Zstd multi-frame scanner (`src/zstd-frames.ts`)**: `scanZstdFrames`, `decompressZstdFrames`, `readSessionJsonlText`.
- **CLI runner (`src/index.ts`, `scripts/telemetry.mjs`)**: `runTelemetryCli`.

## Development

```sh
pnpm --filter dsh-kagari-telemetry build
pnpm --filter dsh-kagari-telemetry typecheck
pnpm --filter dsh-kagari-telemetry test
```
