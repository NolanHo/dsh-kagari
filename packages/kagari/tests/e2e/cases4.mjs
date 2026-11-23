/**
 * Third slice of the matrix: the packages that need the shellout execution
 * plane — a second controller process on an isolated socket, started by
 * `setup-isolated.sh`'s caller before the host boots.
 */

/** Pull a run or job identity out of a tool result. */
function identityOf(text) {
  const run = text.match(
    /\b(sup-[0-9a-f-]{6,}|run-[0-9a-z-]{6,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/,
  );
  return run?.[1];
}

export const SHELLOUT_CASES = [
  {
    id: "shellout",
    covers: ["shellout", "shellout-protocol"],
    prompt:
      "Call the `shell` tool once with host `mac` and the command `echo SHELLOUT_OK`. " +
      "Report the exit code and stdout exactly as the tool returned them.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["the shell tool was used", names.includes("shell"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push(["the remote command answered", /SHELLOUT_OK/.test(text), text.slice(0, 160)]);
      checks.push([
        "no transport error",
        !/not connected|unavailable|ECONNREFUSED/i.test(text),
        text.slice(0, 120),
      ]);
      return checks;
    },
  },
  {
    id: "shell-adopt",
    covers: ["shell-adopt"],
    ui: true,
    async run({ prompt, waitForRecord, home }) {
      const first = await prompt(
        "Call the `shell` tool once with host `mac`, command `sleep 30; echo ADOPT_DONE`, run_in_background true. " +
          "Report the exact job id the tool returned and then end your turn without waiting.",
      );
      const text = [...first.results.values()].join("\n");
      const runId = identityOf(text);
      const checks = [];
      checks.push([
        "a background run was started",
        runId !== undefined,
        runId ?? text.slice(0, 120),
      ]);

      // A run outlives the session that started it. The next session must find it
      // as one of its own jobs; that registration is the whole point of the pass.
      const second = await prompt("Reply with the single word READY.");
      const adopted = await waitForRecord(home, {
        session: second.entry?.session,
        timeoutMs: 30_000,
        predicate: (record) => record.type === "job/registered",
      });
      const registered = JSON.stringify(adopted.record?.data ?? "");
      checks.push([
        "the new session registered the run the first session started",
        adopted.found && runId !== undefined && registered.includes(runId),
        adopted.found ? registered.slice(0, 200) : "no job/registered record",
      ]);
      checks.push([
        "the registration is not the new session's own work",
        adopted.found && !registered.includes("shell-adopt-case"),
        registered.slice(0, 120),
      ]);
      return checks;
    },
  },
];
