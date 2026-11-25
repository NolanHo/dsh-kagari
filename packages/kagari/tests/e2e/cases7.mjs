/**
 * `dsh-session-recall`: the recall tool and the Analysis view, end to end.
 *
 * The seed turn runs through the real composer (that is what mounts a session
 * view, so the client half is exercised), and the recall turn runs in a second
 * session created through the session RPC (the app reopens the last session on
 * load, so a composer-driven "new session" cannot be trusted to be a different
 * one). The seed phrase exists only in the first session's durable log, so a
 * hit proves the content index, the tool registration, the projection, and the
 * anchor at once.
 */

/** Session id carried by a `session/create` response, if any. */
function createdSessionId(response) {
  // The wire envelope is `{ type, rpcId, result: { ok, value: { sessionId } } }`.
  const body = response?.body;
  return (
    body?.result?.value?.sessionId ??
    body?.result?.sessionId ??
    body?.value?.sessionId ??
    body?.sessionId
  );
}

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
    async run({ page, home, prompt }) {
      const {
        createSession,
        newSession,
        promptRpc,
        toolCalls,
        toolResults,
        waitForTurn,
        workspaceIdOf,
      } = await import("./driver.mjs");
      const seed = "SEED_RECALL_PHRASE_7731";
      const checks = [];

      // --- seed turn through the composer: also mounts the session view ---
      const seeded = await prompt(`Reply with exactly ${seed} and do not call any tool.`);
      const seededSession = seeded.entry?.session;
      const seededText = transcript(seeded.records);
      checks.push([
        "the seed session wrote the phrase to its own log",
        seededText.includes(seed),
        seededText.slice(0, 80),
      ]);

      // --- client half: the Analysis tab renders the projection, not a crash ---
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
        const records = await page.locator("[data-recall-record]").count();
        const alerts = await page.locator("[role='alert']").count();
        checks.push([
          "the Analysis view renders records, not a crash face",
          visible && alerts === 0 && records > 0,
          `visible=${String(visible)} records=${records} alerts=${alerts}`,
        ]);
      }

      // --- recall turn in a session that is provably a different one ---
      const workspaceId = workspaceIdOf(home);
      const askedSession = createdSessionId(await createSession(page, { workspaceId }));
      checks.push([
        "the recall turn runs in a different session",
        typeof seededSession === "string" &&
          typeof askedSession === "string" &&
          seededSession !== askedSession,
        `${String(seededSession)} vs ${String(askedSession)}`,
      ]);

      const askMarker = `E2E-recall-ask-${Date.now()}`;
      const askPrompt = await promptRpc(page, {
        sessionId: askedSession,
        text:
          `[${askMarker}] Call the session_recall tool exactly once with ` +
          `{"query":"${seed}","scope":"session","session":"${seededSession}"}. ` +
          "Then paste the fragment it returned, including its seq number. Do not call any other tool.",
      });
      checks.push([
        "the recall prompt was accepted",
        askPrompt?.status === 200,
        String(askPrompt?.status),
      ]);
      const asked = await waitForTurn(home, { marker: askMarker });

      const calls = toolCalls(asked.records).filter((call) => call.name === "session_recall");
      checks.push([
        "the model called session_recall",
        calls.length === 1,
        `${calls.length} call(s)`,
      ]);
      const result =
        calls[0] === undefined ? "" : (toolResults(asked.records).get(calls[0].callId) ?? "");
      checks.push([
        "the tool reported at least one hit",
        /· [1-9]\d* hit\(s\)/.test(result),
        result.slice(0, 120),
      ]);
      // The query is echoed in the result header, so "contains the phrase"
      // proves nothing; the hit has to name the *seed* session.
      checks.push([
        "the hit came from the seed session",
        typeof seededSession === "string" && result.includes(`session ${seededSession}`),
        result.slice(0, 240),
      ]);
      checks.push([
        "the result carries a seq anchor",
        /seq \d+/.test(result),
        result.slice(0, 160),
      ]);

      return checks;
    },
  },
];
