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
    async run({ prompt }) {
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

      // A new session must pick the run up: that is what the adoption pass is
      // for. Without it a run that outlived its session never settles. `prompt`
      // opens its own session, so this is the second one by construction.
      const second = await prompt(
        `Call \`job_output\` once with job_id \`${runId ?? "unknown"}\` and report exactly what it returned.`,
      );
      const secondText = [...second.results.values()].join("\n");
      const registered = (second.all ?? []).some((record) => record.type === "job/registered");
      checks.push([
        "the new session registered the adopted run",
        registered,
        registered ? "job/registered present" : "no job/registered",
      ]);
      checks.push([
        "the adopted run answered job_output instead of 'unknown'",
        runId !== undefined && !/unknown job|no such job|not found/i.test(secondText),
        secondText.slice(0, 160),
      ]);
      return checks;
    },
  },
];
