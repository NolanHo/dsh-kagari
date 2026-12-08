#!/usr/bin/env node
/**
 * Executable wrapper for Kagari offline Harness telemetry.
 * Requires `pnpm --filter dsh-kagari build` so `lib/telemetry/index.js` exists.
 */
import { runTelemetryCli } from "../lib/telemetry/index.js";

const exitCode = runTelemetryCli(process.argv.slice(2));
if (exitCode !== 0) process.exit(exitCode);
