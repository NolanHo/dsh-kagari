/**
 * `dsh-hub-github`: the poller's read-only GitHub pass.
 *
 * The watched-thread registry is the package's documented input file, so the case
 * seeds one thread and waits for the poller to write back what it observed. That
 * observed state only exists if a real GitHub call answered — it is not something
 * the plugin can invent from configuration.
 */

export const HUB_CASES = [
  {
    id: "hub-github",
    covers: ["hub-github"],
    // Diagnosed gap: the plugin's hub injection never fires in this composition,
    // so neither `hub_watch` nor the poller activates — a seeded watch is never
    // read and the tool never reaches the model's tool list. The case keeps
    // checking the behaviour that is missing rather than deleting the coverage.
    expectedFailure:
      "dsh-hub-github never activates: its hub injection does not fire, so no tool and no poller",
    ui: true,
    async run({ home }) {
      const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const directory = join(home, "hub-github");
      const registryPath = join(directory, "watches.json");
      const readWatch = () => {
        if (!existsSync(registryPath)) return undefined;
        try {
          const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
          return (parsed.watches ?? []).find(
            (entry) => entry.repo === "nodejs/node" && entry.number === 1,
          );
        } catch {
          return undefined;
        }
      };
      const seeded = readWatch();
      if (seeded === undefined) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          registryPath,
          `${JSON.stringify(
            {
              version: 1,
              watches: [
                {
                  repo: "nodejs/node",
                  number: 1,
                  note: "e2e read-only watch",
                  addedAt: Date.now(),
                  lastSeenAt: "1970-01-01T00:00:00.000Z",
                },
              ],
            },
            null,
            2,
          )}\n`,
        );
      }
      const checks = [];
      checks.push(["a watched thread is registered", readWatch() !== undefined, registryPath]);

      const deadline = Date.now() + Number(process.env.DSH_E2E_POLL_WAIT_MS ?? 90_000);
      let observed = readWatch();
      while (Date.now() < deadline && observed?.lastState === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        observed = readWatch();
      }
      checks.push([
        "the poller read the thread from GitHub and recorded its state",
        observed?.lastState !== undefined,
        observed === undefined ? "the watch vanished" : JSON.stringify(observed).slice(0, 200),
      ]);
      return checks;
    },
  },
];
