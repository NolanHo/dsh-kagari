/**
 * `dsh-session-recall`: the recall tool and the Analysis view, end to end.
 *
 * Two sessions in the isolated home are the whole setup. The first one states a
 * seed phrase and nothing else; the second asks the model to recall it. The
 * phrase exists only in the first session's durable log, so a hit proves the
 * content index, the tool registration, the projection, and the anchor — none
 * of which a unit test can show. The Analysis tab is then opened through the
 * real client bundle.
 */

/** Assistant text of one turn, joined. */
function transcript(records) {
  return records
    .filter((record) => record.type === "assistant/message")
    .map((record) =>
      (record.data?.message?.content ?? []).map((block) => block?.text ?? "").join(""),
    )
    .join("\n");
}

export const RECALL_CASES = [
  {
    id: "session-recall",
    covers: ["session-recall"],
    ui: true,
    async run({ page, prompt }) {
      const { toolCalls, toolResults } = await import("./driver.mjs");
      const seed = "SEED_RECALL_PHRASE_7731";
      const checks = [];

      const seeded = await prompt(`Reply with exactly ${seed} and do not call any tool.`);
      const seededText = transcript(seeded.records);
      checks.push([
        "the seed session wrote the phrase to its own log",
        seededText.includes(seed),
        seededText.slice(0, 80),
      ]);

      const asked = await prompt(
        `Call the session_recall tool exactly once with {"query":"${seed}","scope":"all"}. ` +
          "Then paste the fragment it returned, including its seq number. Do not call any other tool.",
      );
      const calls = toolCalls(asked.records);
      const recall = calls.filter((call) => call.name === "session_recall");
      checks.push([
        "the model called session_recall",
        recall.length >= 1,
        calls.map((call) => call.name).join(","),
      ]);
      const result =
        recall[0] === undefined ? "" : (toolResults(asked.records).get(recall[0].callId) ?? "");
      checks.push([
        "the result carries the phrase from the earlier session",
        result.includes(seed),
        result.slice(0, 200),
      ]);
      checks.push([
        "the result carries a seq anchor",
        /seq \d+/.test(result),
        result.slice(0, 200),
      ]);

      const tab = page.getByRole("tab", { name: /分析|Analysis/ });
      const tabCount = await tab.count();
      checks.push(["the Analysis tab is offered", tabCount > 0, `${tabCount} tab(s)`]);
      if (tabCount > 0) {
        await tab.first().click({ timeout: 10_000 });
        const view = page.locator("[data-recall-view]");
        const visible = await view
          .first()
          .waitFor({ state: "visible", timeout: 20_000 })
          .then(() => true)
          .catch(() => false);
        checks.push([
          "the Analysis view renders from the client bundle",
          visible,
          visible ? "visible" : "missing [data-recall-view]",
        ]);
      }
      return checks;
    },
  },
];
