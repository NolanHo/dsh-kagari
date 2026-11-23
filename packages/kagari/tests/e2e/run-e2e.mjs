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
const only = (arg("only", "") ?? "").split(",").filter(Boolean);

const selected = only.length === 0 ? CASES : CASES.filter((entry) => only.includes(entry.id));
const app = await openApp({ url });
const results = [];

for (const testCase of selected) {
  const row = {
    id: testCase.id,
    covers: testCase.covers,
    checks: [],
    error: undefined,
    session: undefined,
    durationMs: 0,
  };
  const startedAt = Date.now();
  try {
    await dismissOnboarding(app.page);
    if (testCase.ui === true) {
      row.checks = await testCase.run({
        page: app.page,
        consoleErrors: app.consoleErrors,
        httpFailures: app.httpFailures,
        url,
      });
    } else {
      await newSession(app.page, { workspace: "e2e" });
      const marker = `E2E-${testCase.id}-${Date.now()}`;
      await send(app.page, `[${marker}] ${testCase.prompt}`);
      const { entry, records, all, timedOut } = await waitForTurn(home, {
        marker,
        timeoutMs: 240_000,
      });
      row.session = entry?.session;
      row.timedOut = timedOut;
      const children = entry === undefined ? [] : childrenOf(home, entry.session);
      row.children = children.map((child) => ({
        session: child.session,
        agentPreset: child.agentPreset,
      }));
      row.checks = testCase.assert({
        records,
        all,
        results: toolResults(records),
        session: entry?.session,
        children,
      });
      if (timedOut) row.error = "turn never ended within the window";
    }
  } catch (error) {
    row.error = String(error).slice(0, 400);
  }
  row.durationMs = Date.now() - startedAt;
  row.ok = row.error === undefined && row.checks.every(([, passed]) => passed === true);
  results.push(row);
  console.log(`${row.ok ? "PASS" : "FAIL"} ${row.id} (${Math.round(row.durationMs / 1000)}s)`);
  for (const [label, passed, detail] of row.checks) {
    const shown =
      detail === undefined ? "" : ` — ${String(detail).replace(/\s+/g, " ").slice(0, 150)}`;
    console.log(`   ${passed ? "ok  " : "FAIL"} ${label}${shown}`);
  }
  if (row.error !== undefined) console.log(`   error: ${row.error}`);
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
    coveredPlugins: [
      ...new Set(results.filter((entry) => entry.ok).flatMap((entry) => entry.covers)),
    ].sort(),
  },
  consoleErrors: [...new Set(app.consoleErrors)].slice(0, 20),
  httpFailures: [...new Set(app.httpFailures)].slice(0, 20),
};
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(`\n${report.totals.passed}/${report.totals.cases} cases passed; report at ${out}`);
await app.browser.close();
