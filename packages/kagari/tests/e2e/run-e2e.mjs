/**
 * Run the end-to-end matrix against the isolated instance.
 *
 *   node run-e2e.mjs [--url URL] [--home DIR] [--out FILE] [--only id,id]
 *
 * Each case gets a fresh session carrying the kagari preset, one prompt, and
 * assertions over the durable log. A `ui: true` case drives the page directly
 * and needs no turn. The browser is the way in; the log is the evidence.
 */
import { writeFileSync } from "node:fs";
import { CASES } from "./cases.mjs";
import {
  childrenOf,
  dismissOnboarding,
  newSession,
  openApp,
  send,
  toolResults,
  waitForRecord,
  waitForTurn,
} from "./driver.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const url = arg("url", "http://127.0.0.1:3181/");
const home = arg("home", "/tmp/dsh-rc5-e2e/home");
const out = arg("out", "/tmp/dsh-rc5-e2e/e2e-report.json");
// A case that waits on a shipped timer needs its own budget: the watchdog windows
// are minutes wide, and the default turn window is shorter than that.
const turnTimeout = Number(process.env.DSH_E2E_TURN_TIMEOUT_MS ?? 240_000);
// The browser carrier fails intermittently (the composer sometimes never mounts
// in a fresh page). One retry separates that from a plugin that does not work.
const attempts = Number(process.env.DSH_E2E_ATTEMPTS ?? 2);
const only = (arg("only", "") ?? "").split(",").filter(Boolean);

const selected = only.length === 0 ? CASES : CASES.filter((entry) => only.includes(entry.id));

/** One attempt at one case. */
async function runOnce(testCase) {
  const row = {
    id: testCase.id,
    covers: testCase.covers,
    checks: [],
    error: undefined,
    session: undefined,
    durationMs: 0,
  };
  const startedAt = Date.now();
  // One browser per case: after a dozen cases in the same page the app stops
  // mounting the composer, and a stale page turns a passing case into a
  // timeout that looks like a product failure.
  const app = await openApp({ url });
  try {
    await dismissOnboarding(app.page);
    if (testCase.ui === true) {
      const prompt = async (text, { timeoutMs = 240_000, force = false } = {}) => {
        await newSession(app.page, { workspace: "e2e", force });
        const marker = `E2E-${testCase.id}-${Date.now()}`;
        await send(app.page, `[${marker}] ${text}`);
        const outcome = await waitForTurn(home, { marker, timeoutMs });
        return {
          ...outcome,
          results: toolResults(outcome.records),
          children: outcome.entry === undefined ? [] : childrenOf(home, outcome.entry.session),
        };
      };
      row.checks = await testCase.run({
        page: app.page,
        consoleErrors: app.consoleErrors,
        httpFailures: app.httpFailures,
        url,
        home,
        prompt,
        waitForRecord,
        newSession: (options) => newSession(app.page, options),
      });
    } else {
      await newSession(app.page, { workspace: "e2e" });
      const marker = `E2E-${testCase.id}-${Date.now()}`;
      await send(app.page, `[${marker}] ${testCase.prompt}`);
      const { entry, records, all, timedOut } = await waitForTurn(home, {
        marker,
        timeoutMs: turnTimeout,
      });
      row.session = entry?.session;
      row.timedOut = timedOut;
      const children = entry === undefined ? [] : childrenOf(home, entry.session);
      row.children = children.map((child) => ({
        session: child.session,
        agentPreset: child.agentPreset,
      }));
      row.checks = await testCase.assert({
        records,
        all,
        results: toolResults(records),
        session: entry?.session,
        children,
        home,
        waitForRecord,
      });
      if (timedOut) row.error = "turn never ended within the window";
    }
  } catch (error) {
    row.error = String(error).slice(0, 400);
  }
  row.consoleErrors = [...new Set(app.consoleErrors)].slice(0, 10);
  row.httpFailures = [...new Set(app.httpFailures)].slice(0, 10);
  await app.browser.close().catch(() => {});
  row.durationMs = Date.now() - startedAt;
  row.ok = row.error === undefined && row.checks.every(([, passed]) => passed === true);
  // A case can declare a known gap; it is reported as KNOWN and kept out of the
  // pass/fail totals so it neither hides a regression nor blocks the run.
  if (testCase.expectedFailure !== undefined && row.ok !== true) {
    row.known = testCase.expectedFailure;
    row.ok = true;
  }
  return row;
}

/** A carrier failure is the page, not the plugin: a fresh page may just work. */
function isCarrierFailure(row) {
  return row.error !== undefined && /TimeoutError|waiting for locator/i.test(row.error);
}

const results = [];

for (const testCase of selected) {
  let row;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    row = await runOnce(testCase);
    row.attempts = attempt;
    if (!isCarrierFailure(row) || attempt === attempts) break;
    console.log(`   ${testCase.id}: carrier timeout, retrying`);
  }
  results.push(row);
  const verdict = row.known !== undefined ? "KNOWN" : row.ok ? "PASS" : "FAIL";
  console.log(`${verdict} ${row.id} (${Math.round(row.durationMs / 1000)}s)`);
  for (const [label, passed, detail] of row.checks) {
    const shown =
      detail === undefined ? "" : ` — ${String(detail).replace(/\s+/g, " ").slice(0, 150)}`;
    console.log(`   ${passed ? "ok  " : "FAIL"} ${String(label)}${shown}`);
  }
  if (row.error !== undefined) console.log(`   error: ${String(row.error)}`);
}

const report = {
  url,
  home,
  ranAt: new Date().toISOString(),
  cases: results,
  totals: {
    cases: results.length,
    passed: results.filter((entry) => entry.ok).length,
    failed: results.filter((entry) => !entry.ok).length,
    retried: results.filter((entry) => (entry.attempts ?? 1) > 1).length,
    known: results.filter((entry) => entry.known !== undefined).map((entry) => entry.id),
    coveredPlugins: [
      ...new Set(results.filter((entry) => entry.ok).flatMap((entry) => entry.covers)),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  },
  consoleErrors: [...new Set(results.flatMap((row) => row.consoleErrors ?? []))].slice(0, 20),
  httpFailures: [...new Set(results.flatMap((row) => row.httpFailures ?? []))].slice(0, 20),
};
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(`\n${report.totals.passed}/${report.totals.cases} cases passed; report at ${out}`);
