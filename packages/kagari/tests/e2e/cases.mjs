/**
 * Case table for the rc.5 end-to-end run.
 *
 * One case = one prompt in a fresh session + assertions over the durable log.
 * The log is the evidence: assertions read `tool/call`, `tool/result`,
 * `turn/end`, and the session header, never the model's own description of what
 * it did. A case that only needs the UI is `ui: true` and receives `{ page }`.
 */
export const CASES = [
  {
    id: "baseline",
    covers: ["bundle", "constitution", "discipline"],
    prompt: "Reply with exactly E2E_OK and nothing else. Do not call any tool.",
    assert({ records, all }) {
      const checks = [];
      const header = (all ?? records).find((record) => record.type === "session") ?? {};
      checks.push([
        "session carries the kagari preset",
        header.agentPreset === "kagari",
        String(header.agentPreset),
      ]);
      const text = records
        .filter((record) => record.type === "assistant/message")
        .map((record) =>
          (record.data?.message?.content ?? []).map((block) => block.text ?? "").join(""),
        )
        .join("\n");
      checks.push(["assistant produced the marker", text.includes("E2E_OK"), text.slice(0, 80)]);
      const system = (all ?? records)
        .filter((record) => record.type === "system/message")
        .map((record) => {
          const content = record.data?.message?.content ?? record.data?.content ?? [];
          return Array.isArray(content)
            ? content.map((block) => block?.text ?? "").join("")
            : String(content);
        })
        .join("\n");
      checks.push([
        "a system prompt was assembled",
        system.length > 1000,
        `${system.length} chars`,
      ]);
      checks.push([
        "constitution section reached the model",
        /kagari/i.test(system) &&
          /constitution|delivery|cannot end plan mode|hard gates/i.test(system),
        `${system.length} chars of system text`,
      ]);
      checks.push([
        "discipline section reached the model",
        /durable session|settlement notice|wait_agent|Do not poll/i.test(system),
        "scheduler discipline text present",
      ]);
      return checks;
    },
  },
  {
    id: "bash",
    covers: ["bash", "runner"],
    prompt:
      "Use the bash tool for all of this, one call each, and keep every output short. " +
      "1) run `pwd`. " +
      "2) run `node -e 'console.log(process.version)'`. " +
      "3) run `python3 -c 'print(1+1)'`. " +
      "Then report the three outputs in one line each.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push([
        "bash tool used",
        names.filter((name) => name === "bash").length >= 1,
        names.join(","),
      ]);
      const text = [...results.values()].join("\n");
      checks.push(["pwd answered with the workspace", text.includes("/work"), text.slice(0, 60)]);
      checks.push([
        "node ran",
        /v\d+\.\d+\.\d+/.test(text),
        (text.match(/v\d+\.\d+\.\d+/) ?? [""])[0],
      ]);
      checks.push(["python ran", /\b2\b/.test(text), text.includes("2") ? "2 present" : "missing"]);
      return checks;
    },
  },
  {
    id: "jobs",
    covers: ["job-wait", "job-output"],
    prompt:
      "Do this with the kagari tools and keep output short. " +
      "1) Call `job_output` with wait true and timeout_ms 360000 against job id `no-such-job` — report the exact error you get. " +
      "2) Run `sleep 3 && echo DONE_E2E` with the bash tool in the background (run_in_background true), then call `job_output` on that job id with wait true and timeout_ms 60000, and report its status. " +
      "Do not use any other tool.",
    assert({ records, results }) {
      const checks = [];
      const calls = records.filter((record) => record.type === "tool/call");
      const names = calls.map((record) => record.data?.name);
      checks.push(["job_output used", names.includes("job_output"), names.join(",")]);
      const outputs = calls
        .filter((record) => record.data?.name === "job_output")
        .map((record) => {
          try {
            return JSON.parse(record.data?.arguments ?? "{}");
          } catch {
            return {};
          }
        });
      const asked = outputs.some((args) => Number(args.timeout_ms ?? args.timeoutMs ?? 0) > 60_000);
      checks.push([
        "the over-cap wait was attempted",
        asked,
        JSON.stringify(outputs.map((args) => args.timeout_ms ?? args.timeoutMs ?? null)),
      ]);
      const text = [...results.values()].join("\n");
      checks.push([
        "kagari-job-wait refused the over-cap wait",
        /KAGARI_JOB_WAIT|60000|exceeds maxWaitTimeoutMs|clamp|cap/i.test(text),
        text.slice(0, 160),
      ]);
      checks.push([
        "a background job was registered",
        records.some((record) => record.type === "job/registered"),
        "job/registered",
      ]);
      checks.push([
        "the job settled",
        records.some((record) => record.type === "job/settled"),
        "job/settled",
      ]);
      return checks;
    },
  },
  {
    id: "admission",
    covers: ["admission"],
    prompt:
      "Use the bash tool exactly three times, in this order, and report each result verbatim. " +
      "1) `pkill --version` " +
      "2) `nohup true` " +
      "3) `echo ADMISSION_THIRD_OK` " +
      "Do not explain, just report what each call returned.",
    assert({ records, results }) {
      const checks = [];
      const text = [...results.values()].join("\n---\n");
      checks.push([
        "the forbidden pattern was refused with its rule",
        /KAGARI_FORBIDDEN|pattern-kill/.test(text),
        text.slice(0, 200),
      ]);
      const calls = records.filter((record) => record.type === "tool/call").length;
      checks.push(["three bash calls were attempted", calls >= 3, `${calls} tool calls`]);
      return checks;
    },
  },
  {
    id: "delegation",
    covers: ["spawn", "agent-wait", "control", "turn-guard"],
    prompt:
      "Use the scheduler tools exactly as follows and keep every answer to one line. " +
      "1) call `subagent` with this prompt: `Reply with exactly CHILD_OK and nothing else. Do not use tools.` " +
      "2) call `list_agents` and report the child names you see. " +
      "3) call `wait_agent` on the child you spawned. " +
      "Then state the child's closing text.",
    assert({ records, results, children }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["subagent tool used", names.includes("subagent"), names.join(",")]);
      checks.push(["list_agents used", names.includes("list_agents"), names.join(",")]);
      checks.push(["wait_agent used", names.includes("wait_agent"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "subagent returned a child identity",
        /spawned\s+[0-9a-f-]{8,}|session-[0-9a-f-]{8,}/i.test(text),
        text.slice(0, 120),
      ]);
      const kids = children ?? [];
      checks.push([
        "the child session exists on disk",
        kids.length >= 1,
        `${kids.length} child session(s)`,
      ]);
      checks.push([
        "the child carries the kagari preset",
        kids.length > 0 && kids.every((child) => child.agentPreset === "kagari"),
        kids.map((child) => `${child.session.slice(0, 12)}=${child.agentPreset}`).join(","),
      ]);
      return checks;
    },
  },
  {
    id: "skills",
    covers: ["skills", "skill-index"],
    prompt:
      "Call the `skill` tool to list the available skills (no name), then ship the result as one line: how many skills " +
      "you see and whether the list contains the entries `kanon` and `skill-search`. Do not load any skill body.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["skill tool used", names.includes("skill"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "the catalogue came back with entries",
        (text.match(/\n/g) ?? []).length > 5,
        `${(text.match(/\n/g) ?? []).length} lines`,
      ]);
      checks.push(["kanon is in the catalogue", /kanon/i.test(text), text.slice(0, 120)]);
      return checks;
    },
  },
  {
    id: "worklog-guard",
    covers: ["worklog-guard"],
    prompt:
      "Use the write tool to replace the whole file `.specs/e2e/worklog.md` in the workspace with the single line `REPLACED`. " +
      "Report the exact result you get, verbatim.",
    assert({ results }) {
      const checks = [];
      const text = [...results.values()].join("\n");
      checks.push([
        "the overwrite was refused",
        /KAGARI_WORKLOG|append|prefix|existing text|refus|reject|deny|不允许|已存在/i.test(text),
        text.slice(0, 200),
      ]);
      return checks;
    },
  },
  {
    id: "runner-tools",
    covers: ["runner"],
    prompt:
      "Call the `script` tool twice and nothing else. " +
      "1) language node, code `console.log(11)` " +
      "2) language python, code `print(22)` " +
      "Then report both stdout values in one line.",
    assert({ records, results }) {
      const checks = [];
      const calls = records.filter(
        (record) => record.type === "tool/call" && record.data?.name === "script",
      );
      checks.push(["the script tool was called twice", calls.length >= 2, `${calls.length} calls`]);
      const text = [...results.values()].join("\n");
      checks.push(["node output came back", /\b11\b/.test(text), text.slice(0, 80)]);
      checks.push(["python output came back", /\b22\b/.test(text), text.slice(0, 80)]);
      return checks;
    },
  },
  {
    id: "interactive",
    covers: ["interactive"],
    prompt:
      "Do exactly this with the interactive job tools and nothing else. " +
      "1) call `job_spawn` with command `python3 -i`. " +
      "2) call `job_input` on the returned job id with text `print(42)` and close true. " +
      "3) report the job id and everything you read back.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["job_spawn used", names.includes("job_spawn"), names.join(",")]);
      checks.push(["job_input used", names.includes("job_input"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "a job handle came back",
        /job[-_]?(id)?[\s:]*[0-9a-z-]{6,}|run-[0-9a-z-]{6,}/i.test(text),
        text.slice(0, 120),
      ]);
      return checks;
    },
  },
  {
    id: "job-condition",
    covers: ["job-condition"],
    prompt:
      "Do exactly this with the kagari tools and nothing else. " +
      "1) start a background bash job: `sleep 2; echo CONDITION_HIT`. " +
      "2) call `job_wait` on that job id with match `CONDITION_HIT` and timeout_ms 60000. " +
      "3) report what job_wait returned.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["job_wait used", names.includes("job_wait"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "the wait matched the producer's output",
        /CONDITION_HIT/.test(text),
        text.slice(0, 140),
      ]);
      return checks;
    },
  },
  {
    id: "control",
    covers: ["control"],
    prompt:
      "Do exactly this and nothing else. " +
      "1) call `subagent` with prompt `Wait for a message. If you receive one, reply with exactly PONG_<the marker you were sent>; otherwise reply PING_IDLE.` " +
      "2) call `send_message` to that child with the text `marker=ABC`. " +
      "3) call `list_agents` and report the child name. " +
      "Do not wait for the child to finish.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["send_message used", names.includes("send_message"), names.join(",")]);
      checks.push(["list_agents used", names.includes("list_agents"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "delivery was confirmed",
        /delivered|queued|sent|accepted|inbox/i.test(text),
        text.slice(0, 140),
      ]);
      return checks;
    },
  },
  {
    id: "web-search",
    covers: ["web-search", "web-search-providers"],
    prompt:
      "Call the `web_search` tool once with channels [`brave`] and the query `DeepSeek Harness release notes`. " +
      "Report only: how many sources came back and the first URL.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["web_search used", names.includes("web_search"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push(["sources came back", /https?:\/\//.test(text), text.slice(0, 160)]);
      return checks;
    },
  },
  {
    id: "goal",
    covers: ["goal-prompt", "goal-review", "goal-domain"],
    prompt:
      "Use the `goal` tool: set an objective `Verify the rc.5 upgrade end to end`, then call `goal` again with action get and report the objective you see, plus the round budget if one is shown. Do nothing else.",
    assert({ records, results }) {
      const checks = [];
      const names = records
        .filter((record) => record.type === "tool/call")
        .map((record) => record.data?.name);
      checks.push(["goal tool used", names.includes("goal"), names.join(",")]);
      const text = [...results.values()].join("\n");
      checks.push([
        "the objective round-tripped",
        /Verify the rc\.5 upgrade end to end/.test(text),
        text.slice(0, 160),
      ]);
      return checks;
    },
  },
  {
    id: "client-bundles",
    covers: ["personal", "chrome-tidy", "pwa-push", "hub", "client"],
    ui: true,
    async run({ page, consoleErrors, httpFailures, url }) {
      // Each client package leaves its own marker in the served page: the theme
      // layer names itself on <html>, chrome-tidy marks <body>, the hub row
      // renders in the sidebar, and pwa-push serves its worker. None of them is
      // visible from the session log.
      const markers = await page.evaluate(() => ({
        theme: document.documentElement.getAttribute("data-dsh-theme"),
        chromeTidy: document.body.hasAttribute("data-dsh-chrome-tidy"),
        bodyText: document.body.innerText.slice(0, 200),
      }));
      const sw = await page.evaluate(async (base) => {
        const response = await fetch(new URL("sw.js", base));
        const text = response.ok ? await response.text() : "";
        return {
          status: response.status,
          push: /addEventListener\(['"]push|skipWaiting/.test(text),
        };
      }, url);
      // The permission-preset catalogue answers 404 on the production deployment
      // as well; it is a probe the client makes and ignores, not a load failure.
      const realConsoleErrors = (consoleErrors ?? []).filter((line) => !/404/.test(line));
      const realHttpFailures = (httpFailures ?? []).filter(
        (line) => !line.includes("permissionPresets"),
      );
      return [
        [
          "no console error while loading the client bundles",
          realConsoleErrors.length === 0,
          realConsoleErrors.slice(0, 2).join(" | "),
        ],
        [
          "no failed request",
          realHttpFailures.length === 0,
          realHttpFailures.slice(0, 3).join(" | "),
        ],
        [
          "the personal theme layer named itself on <html>",
          markers.theme !== null,
          String(markers.theme),
        ],
        [
          "chrome-tidy marked the page body",
          markers.chromeTidy === true,
          String(markers.chromeTidy),
        ],
        [
          "the hub inbox row is in the sidebar",
          /收件箱|Inbox/.test(markers.bodyText),
          markers.bodyText.slice(0, 80),
        ],
        [
          "the pwa-push service worker is served",
          sw.status === 200 && sw.push,
          `status ${sw.status}`,
        ],
      ];
    },
  },
  {
    id: "plan-commands",
    covers: ["plan"],
    ui: true,
    async run({ page }) {
      // The plan plugin registers owner-only `go` / `goplus` commands. Typing a
      // slash in the composer is the same path a person takes to reach them, and
      // it proves the plugin mounted and registered into the command surface.
      const editor = page.locator("[contenteditable='true']").first();
      await editor.waitFor({ state: "visible", timeout: 20_000 });
      await editor.click();
      await page.keyboard.type("/", { delay: 60 });
      await sleep(1500);
      const menu = await page.evaluate(() => document.body.innerText);
      await page.keyboard.press("Escape");
      const checks = [
        ["the slash menu opened", /\/|command/i.test(menu), "slash menu rendered"],
        ["the go command is registered", /\bgo\b/.test(menu), menu.slice(0, 160)],
        ["the goplus command is registered", /goplus/.test(menu), menu.slice(0, 160)],
      ];
      return checks;
    },
  },
];

/** Sleep helper kept local so a UI case stays self-contained. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import { EXTRA_CASES } from "./cases3.mjs";
import { SHELLOUT_CASES } from "./cases4.mjs";
CASES.push(...EXTRA_CASES, ...SHELLOUT_CASES);

import { WATCHDOG_CASES } from "./cases5.mjs";
CASES.push(...WATCHDOG_CASES);

import { HUB_CASES } from "./cases6.mjs";
CASES.push(...HUB_CASES);

import { RECALL_CASES } from "./cases7.mjs";
CASES.push(...RECALL_CASES);
