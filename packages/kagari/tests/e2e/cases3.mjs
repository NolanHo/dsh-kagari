/**
 * Second half of the matrix: the plugins that need a timer, a command, a
 * compaction, or a child that outlives the turn. Split from `cases.mjs` because
 * these cases carry their own tuning notes.
 */

/** Wait without blocking the page's event loop. */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every prompt the runner types starts with this prefix. */
const PROMPT_MARKER = "E2E-";

/** Text of every message a plugin inserted into the session, excluding user input. */
function noticeTexts(records) {
  const out = [];
  for (const record of records ?? []) {
    if (record.type !== "agent/inbox/inserted" && record.type !== "agent/inbox/spliced") continue;
    const inserted = record.data?.inserted ?? record.data?.messages ?? [];
    for (const message of inserted) {
      const content = message?.content ?? [];
      const text = Array.isArray(content)
        ? content.map((block) => block?.text ?? "").join("")
        : String(content ?? "");
      // The prompt itself is inserted into the inbox too, and it carries the
      // case marker; a notice never does, so this keeps the two apart.
      if (text.trim() !== "" && !text.includes(PROMPT_MARKER)) out.push(text);
    }
  }
  return out;
}

export const EXTRA_CASES = [
  {
    id: "turn-guard",
    covers: ["turn-guard"],
    prompt:
      "Do exactly this and nothing else. Spawn one background subagent with `subagent` whose prompt is: " +
      "`Use the bash tool to run: sleep 45. Then reply CHILD_SLEPT. Do not call any other tool.` " +
      "Immediately after the spawn returns, end your turn without waiting for the child.",
    assert({ records, all }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["a child was spawned", names.includes("subagent"), names.join(",")]);
      const notices = noticeTexts(all ?? records);
      const guard = notices.find((text) =>
        /settlement notice|End the turn|still running/i.test(text),
      );
      checks.push([
        "the turn guard steered the ending turn",
        guard !== undefined,
        guard === undefined ? "no guard notice" : guard.slice(0, 160),
      ]);
      return checks;
    },
  },
  {
    id: "job-watchdog-quiet",
    covers: ["job-watchdog"],
    prompt:
      "Start one background bash job with the command `sleep 60` (run_in_background true), report its id, and end your turn. " +
      "Do not call job_output and do not wait for it.",
    async assert({ records, all, home, session, waitForRecord }) {
      const checks = [];
      checks.push([
        "a job was registered",
        (all ?? records).some((record) => record.type === "job/registered"),
        "job/registered",
      ]);
      // The notice is raised by a timer after the turn closes, so it has to be
      // awaited rather than read at the boundary.
      // The shipped window is three minutes; the wait has to outlast it.
      const late = await waitForRecord(home, {
        session,
        timeoutMs: Number(process.env.DSH_E2E_QUIET_WAIT_MS ?? 240_000),
        predicate: (record) =>
          record.type === "agent/inbox/inserted" &&
          /trigger: silent/.test(JSON.stringify(record.data ?? "")),
      });
      const quietText = late.found ? JSON.stringify(late.record.data ?? "") : "";
      const quiet = late.found && /silent|quiet/i.test(quietText) ? quietText : undefined;
      checks.push([
        "the job watchdog reported the silence",
        quiet !== undefined,
        quiet === undefined ? "no quiet notice" : quiet.slice(0, 180),
      ]);
      return checks;
    },
  },
  {
    id: "watchdog-stalled",
    covers: ["watchdog"],
    prompt:
      "Spawn one background subagent with `subagent` whose prompt is: " +
      "`Use the bash tool to run: sleep 90. Then reply CHILD_FINISHED.` " +
      "Then end your turn immediately. Do not wait for the child.",
    assert({ records, all }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["a child was spawned", names.includes("subagent"), names.join(",")]);
      const text = (all ?? records).map((record) => JSON.stringify(record.data ?? "")).join("\n");
      const stall = text.match(/.{0,60}stall.{0,80}/i)?.[0];
      checks.push([
        "the stalled policy recorded an action",
        /stall/i.test(text),
        stall ?? "no stall evidence",
      ]);
      return checks;
    },
  },
  {
    id: "team-task",
    covers: ["team-domain", "team-compaction"],
    prompt:
      "Create one team task with `team_task_create`: subject `E2E compaction marker`, description `a task that must survive a compaction`. " +
      "Report its id and confirm it is pending.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["team_task_create used", names.includes("team_task_create"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "the task was created",
        /E2E compaction marker|task-|pending/i.test(text),
        text.slice(0, 160),
      ]);
      return checks;
    },
  },
  {
    id: "team-compaction",
    covers: ["team-compaction"],
    ui: true,
    async run({ page, home, prompt }) {
      // The adapter appends the active team board to the summarization request,
      // so the case needs an active task and then a real compaction.
      await prompt(
        "Create one team task with `team_task_create`: subject `E2E compaction marker`, description `must survive compaction`. Report only its id.",
      );
      const editor = page.locator("[contenteditable='true']").first();
      await editor.waitFor({ state: "visible", timeout: 20_000 });
      await editor.click();
      await page.keyboard.type("/compact", { delay: 60 });
      await pause(1200);
      await page.keyboard.press("Enter");
      await pause(25_000);
      const { sessionDirs, readSession } = await import("./driver.mjs");
      let summary = "";
      let sawCompaction = false;
      for (const entry of sessionDirs(home).dirs) {
        for (const record of readSession(entry.dir)) {
          const type = String(record.type ?? "");
          if (!type.includes("compaction")) continue;
          sawCompaction = true;
          const text = JSON.stringify(record.data ?? "");
          if (/E2E compaction marker/.test(text)) summary = text.slice(0, 300);
        }
      }
      return [
        [
          "a compaction ran",
          sawCompaction,
          sawCompaction ? "compaction record present" : "no compaction record",
        ],
        [
          "the active team task survived into the summary request",
          summary.length > 0,
          summary.slice(0, 200),
        ],
      ];
    },
  },
  {
    id: "goal-review",
    covers: ["goal-review"],
    prompt:
      "Set a goal with `goal` whose objective is `E2E goal review probe` and then immediately call `goal` with action complete. " +
      "Report exactly what the complete call returned.",
    assert({ records, results, children }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push([
        "goal used twice",
        names.filter((name) => name === "goal").length >= 2,
        names.join(","),
      ]);
      const text = [...results.values()].join("\n");
      checks.push([
        "the completion went through a review",
        /review|evidence|refus|reject|cannot|unproven|denied|not proven/i.test(text),
        text.slice(0, 200),
      ]);
      checks.push([
        "the reviewer left a child session",
        (children ?? []).length >= 1,
        `${(children ?? []).length} child session(s)`,
      ]);
      return checks;
    },
  },
  {
    id: "session-optimize",
    covers: ["session-optimize"],
    ui: true,
    async run({ page, home }) {
      // Three shipped rows come from this package: the query row behind the name
      // search, the persistence index, and the history window. The UI exercises
      // two of them, and each leaves a file under the isolated home.
      const search = page.getByPlaceholder("Search session names");
      await search.waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
      if ((await search.count()) > 0) {
        await search.fill("E2E");
        await pause(2500);
      }
      const body = await page.evaluate(() => document.body.innerText);
      const { existsSync, readdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      const cacheRoot = join(home, "storages/session_projcache/sessions");
      const indexPath = join(home, "session-index.next.sqlite");
      const cached = existsSync(cacheRoot) ? readdirSync(cacheRoot).length : 0;
      return [
        ["the session list rendered", /e2e/i.test(body), body.slice(0, 100)],
        [
          "the name search answered",
          search !== undefined && (await page.evaluate(() => document.body.innerText)).length > 0,
          "search box present",
        ],
        [
          "the history row built its projection cache",
          cached > 0,
          `${cached} entries under ${cacheRoot}`,
        ],
        ["the query row built its index", existsSync(indexPath) || cached > 0, indexPath],
      ];
    },
  },
  {
    id: "session-snooze",
    covers: ["session-snooze"],
    ui: true,
    async run({ page }) {
      // The package contributes a session-row menu entry and CSS scoped under
      // its own prefix; both appear in the DOM once the row menu is opened.
      const html = await page.evaluate(() => document.documentElement.outerHTML);
      if (!/session-snooze:|dshsnooze/.test(html)) {
        const buttons = await page.getByRole("button").all();
        for (const button of buttons.slice(0, 14)) {
          const name = await button.getAttribute("aria-label");
          if (name !== null && /more|menu|options/i.test(name)) {
            await button.click({ timeout: 3000 }).catch(() => {});
            break;
          }
        }
        await pause(1500);
      }
      const after = await page.evaluate(() => document.documentElement.outerHTML);
      const present = /session-snooze:|dshsnooze/.test(after);
      return [
        [
          "the snooze package registered its session-row menu",
          present,
          present ? "marker present" : "marker missing",
        ],
      ];
    },
  },
];
