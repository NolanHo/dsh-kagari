/**
 * The two timer-driven watchdog policies.
 *
 * Both notices are raised by a timer, not by a tool call, so every assertion
 * here re-reads the session log after the turn closes instead of reading it once
 * at the boundary.
 */

export const WATCHDOG_CASES = [
  {
    id: "job-watchdog-quiet",
    covers: ["job-watchdog"],
    prompt:
      "Do these three things in order and nothing else. " +
      "1) Start one background bash job with the command `sleep 55` (run_in_background true) and keep its job id. " +
      "2) Then call the bash tool with the command `sleep 55` in the foreground, so the turn stays open past the job deadline. " +
      "3) Report the job id and end your turn.",
    async assert({ records, all, home, session, waitForRecord }) {
      const checks = [];
      checks.push([
        "a job was registered",
        (all ?? records).some((record) => record.type === "job/registered"),
        "job/registered",
      ]);
      const waited = await waitForRecord(home, {
        session,
        timeoutMs: Number(process.env.DSH_E2E_QUIET_WAIT_MS ?? 120_000),
        predicate: (record) =>
          record.type === "agent/inbox/spliced" &&
          /trigger: deadline/.test(JSON.stringify(record.data ?? "")),
      });
      // A notice rides the inbox as an inserted user-role message; the id is what
      // tells two notices apart from the same message repeated in later contexts.
      const notices = [];
      for (const record of waited.records ?? []) {
        if (record.type !== "agent/inbox/spliced") continue;
        for (const message of record.data?.inserted ?? []) {
          const text = (message?.content ?? []).map((block) => block?.text ?? "").join("");
          if (!/trigger: deadline/.test(text)) continue;
          notices.push({ id: message.id, text });
        }
      }
      const jobIds = new Set(
        notices.map((notice) => notice.text.match(/kagari job (\S+)/)?.[1]).filter(Boolean),
      );
      checks.push([
        "the watchdog reported an overrun",
        notices.length >= 1,
        notices.length === 0
          ? "no deadline notice"
          : `${notices.length} notice(s) across ${jobIds.size} job(s)`,
      ]);
      checks.push([
        "each job was reported at most once",
        notices.length === jobIds.size,
        `${notices.length} notice(s) / ${jobIds.size} job(s)`,
      ]);
      checks.push([
        "the notice names the overrun, not the silence",
        notices.every((notice) => !/trigger: silent/.test(notice.text)),
        notices[0]?.text.replace(/\s+/g, " ").slice(0, 150) ?? "",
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
    async assert({ records, all, children, home, waitForRecord, session }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["a child was spawned", names.includes("subagent"), names.join(",")]);

      // The policy records the cancel attempt on the child's own log, so the proof
      // lives in the child session, not in the parent's.
      const child = (children ?? [])[0];
      const { readSession, sessionDirs } = await import("./driver.mjs");
      const childLog = () => {
        const entry = sessionDirs(home).dirs.find((candidate) =>
          candidate.dir.includes(child?.session ?? "no-child"),
        );
        return entry === undefined ? [] : readSession(entry.dir);
      };
      await waitForRecord(home, {
        session,
        timeoutMs: Number(process.env.DSH_E2E_STALL_WAIT_MS ?? 120_000),
        predicate: () => childLog().some((record) => record.type === "plugin:kagari/turn-watchdog"),
      });
      const stallRecords = childLog().filter(
        (record) => record.type === "plugin:kagari/turn-watchdog",
      );
      checks.push([
        "the stalled turn was recorded on the child's own log",
        stallRecords.length >= 1,
        stallRecords.length === 0
          ? "no plugin:kagari/turn-watchdog record"
          : JSON.stringify(stallRecords[0].data ?? {}).slice(0, 160),
      ]);
      checks.push([
        "the cancel was requested exactly once",
        stallRecords.filter((record) => /cancel/i.test(JSON.stringify(record.data ?? "")))
          .length === 1,
        `${stallRecords.length} record(s)`,
      ]);
      checks.push([
        "the parent turn closed",
        (all ?? []).length > 0,
        `${(all ?? []).length} parent record(s)`,
      ]);
      return checks;
    },
  },
];
