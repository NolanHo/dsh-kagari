#!/usr/bin/env node
/**
 * Executable wrapper for Kagari offline Harness telemetry.
 * Requires `pnpm --filter dsh-kagari-telemetry build` so `lib/index.js` exists.
 */
import { runTelemetryCli } from "../lib/index.js";

const exitCode = runTelemetryCli(process.argv.slice(2));
if (exitCode !== 0) process.exit(exitCode);
