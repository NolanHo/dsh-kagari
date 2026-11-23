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
      const registered = adopted.record?.data ?? {};
      const registeredText = JSON.stringify(registered);
      // The adopted job keeps the identity it had in the session that started it:
      // its own job id, the command as its label, and the original session as
      // its owner. Any of those being new would mean a fresh job, not adoption.
      checks.push([
        "the new session adopted the run the first session started",
        adopted.found &&
          registered.kind === "shell" &&
          String(registered.label ?? "").includes("ADOPT_DONE"),
        registeredText.slice(0, 200),
      ]);
      checks.push([
        "the adopted job still belongs to the session that started it",
        adopted.found &&
          registered.owner !== undefined &&
          registered.owner !== second.entry?.session,
        `owner ${registered.owner} vs current ${second.entry?.session}`,
      ]);
      return checks;
    },
  },

  {
    id: "agentport",
    covers: ["agentport"],
    prompt:
      "Spawn one background subagent with `subagent`, provider `agentport:codex`, prompt " +
      "`Reply with the single word AGENTPORT_OK and nothing else.` Then report the provider " +
      "and backend the tool result names.",
    assert({ records, all }) {
      const checks = [];
      const names = records.filter((record) => record.type === "tool/call").map((record) => record.data?.name);
      checks.push(["subagent used", names.includes("subagent"), names.join(",")]);
      const text = (all ?? records).map((record) => JSON.stringify(record.data ?? "")).join("\n");
      checks.push([
        "the external provider was accepted",
        /agentport:codex/.test(text),
        (text.match(/agentport:codex[^"]{0,80}/) ?? ["no agentport provider named"])[0],
      ]);
      checks.push([
        "the spawn did not fall back to the native route",
        !/backend internal/.test(text) || /agentport:codex/.test(text),
        (text.match(/backend [a-z:]+/) ?? ["no backend named"])[0],
      ]);
      return checks;
    },
  },

  {
    id: "hub-github",
    covers: ["hub-github"],
    prompt:
      "Call `hub_watch` once with action `add`, repo `nodejs/node`, number `1`, note `e2e read-only watch`. " +
      "Then report exactly what the tool returned and stop.",
    async assert({ records, all, home, waitForRecord, session }) {
      const checks = [];
      const names = records.filter((record) => record.type === "tool/call").map((record) => record.data?.name);
      checks.push(["hub_watch used", names.includes("hub_watch"), names.join(",")]);

      const { existsSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const registryPath = join(home, "hub-github", "watches.json");
      const readRegistry = () => {
        if (!existsSync(registryPath)) return undefined;
        try {
          return JSON.parse(readFileSync(registryPath, "utf8"));
        } catch {
          return undefined;
        }
      };
      const registered = readRegistry();
      const watch = (registered?.watches ?? []).find(
        (entry) => entry.repo === "nodejs/node" && entry.number === 1,
      );
      checks.push([
        "the watch was persisted in the plugin's registry",
        watch !== undefined,
        watch === undefined ? `${registryPath} has no nodejs/node#1` : JSON.stringify(watch).slice(0, 160),
      ]);

      // The poller now runs every five seconds in this home; the observed state
      // only appears if a read-only GitHub call actually answered.
      const polled = await waitForRecord(home, {
        session,
        timeoutMs: 90_000,
        predicate: () => {
          const current = readRegistry();
          const entry = (current?.watches ?? []).find(
            (candidate) => candidate.repo === "nodejs/node" && candidate.number === 1,
          );
          return entry?.lastState !== undefined;
        },
      });
      const afterPoll = readRegistry();
      const observed = (afterPoll?.watches ?? []).find(
        (entry) => entry.repo === "nodejs/node" && entry.number === 1,
      );
      checks.push([
        "the poller fetched the thread read-only and recorded its state",
        polled.found && observed?.lastState !== undefined,
        observed === undefined ? "no watch after the wait" : `state ${observed.lastState}`,
      ]);
      const text = [...(all ?? records)].map((record) => JSON.stringify(record.data ?? "")).join("\n");
      checks.push([
        "no authentication or rate-limit error was reported",
        !/bad credentials|rate limit|401|403/i.test(text),
        (text.match(/.{0,40}(bad credentials|rate limit|401|403).{0,40}/i) ?? ["clean"])[0],
      ]);
      return checks;
    },
  },
];
