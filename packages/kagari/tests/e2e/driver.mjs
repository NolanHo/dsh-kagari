/**
 * Shared driver for the rc.5 end-to-end run: opens the isolated instance in a
 * local headless Chrome, creates sessions that carry the kagari preset, sends
 * prompts, and reads the durable session log for assertions.
 *
 * The durable log is the source of truth: `session.v4.jsonl.zstd` under the
 * isolated home, decoded with the zstd CLI. The browser is only the way in —
 * it is what a person would use, and it also exercises the client plugins.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";

// playwright-core comes from the deployment profile rather than this workspace:
// the harness verifies that deployment and is not a package dependency.
const require = createRequire(
  process.env.DSH_PLAYWRIGHT_REQUIRE ??
    join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "profiles/web/package.json"),
);
const { chromium } = require("playwright-core");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start Chrome against the isolated instance and return a page plus helpers. */
export async function openApp({ url }) {
  const browser = await chromium.launch({
    executablePath: process.env.DSH_CHROME ?? "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
  });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 300)}`));
  const httpFailures = [];
  page.on("response", (response) => {
    if (response.status() >= 400 && !response.url().includes("/favicon")) {
      httpFailures.push(`${response.status()} ${response.url()}`);
    }
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForFunction(() => document.querySelector("#root") !== null, { timeout: 90_000 });
  await sleep(4000);
  return { browser, context, page, consoleErrors, httpFailures, url };
}

/**
 * Clear first-run overlays and any open dialog. A fresh profile shows intro
 * cards from dsh-context and dsh-cost-meter, and they sit in an overlay layer
 * that intercepts every pointer event.
 */
export async function dismissOnboarding(page) {
  for (let round = 0; round < 4; round += 1) {
    const openDialogs = await page.locator("dialog[open], [role='dialog']").count();
    if (openDialogs === 0) return;
    let acted = false;
    for (const label of ["Got it", "Dismiss", "Close", "Continue", "Later", "Skip"]) {
      const button = page.getByRole("button", { name: label, exact: true });
      if ((await button.count()) > 0) {
        await button
          .first()
          .click({ timeout: 2000 })
          .then(() => {
            acted = true;
          })
          .catch(() => {});
      }
    }
    if (!acted) {
      await page.keyboard.press("Escape");
    }
    await sleep(700);
  }
}

/**
 * Start a new session bound to the given workspace title and return once the
 * composer accepts input.
 */
/** True once the app shows a usable composer instead of the workspace prompt. */
async function composerReady(page) {
  return page
    .evaluate(() => {
      const blocked = document.body.innerText.includes("Choose a workspace to start");
      const editor = document.querySelector("[contenteditable='true'], textarea");
      return !blocked && editor !== null;
    })
    .catch(() => false);
}

/**
 * Put the page on a session with a mounted composer.
 *
 * The composer intermittently never mounts after the New-session screen binds a
 * workspace. A reload is the cheap recovery: the app then opens the last
 * session, which mounts one, and the flow continues from there.
 */
export async function newSession(page, { workspace, force = false }) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(2500);
    }
    await dismissOnboarding(page);
    // `force` asks for a session that did not exist before: the app opens the
    // last one on load, so accepting it would quietly turn "a new session" into
    // the same session with another turn.
    if (!force && (await composerReady(page))) return;

    const create = page.getByRole("button", { name: /new session/i });
    if ((await create.count()) > 0) {
      await create
        .first()
        .click({ timeout: 20_000 })
        .catch(() => {});
      await sleep(1500);
      await dismissOnboarding(page);
    }
    const choose = page.getByRole("button", { name: "Choose workspace" });
    if ((await choose.count()) > 0) {
      await choose
        .first()
        .click({ timeout: 10_000 })
        .catch(() => {});
      await sleep(800);
      await page
        .getByRole("menuitem", { name: workspace, exact: true })
        .first()
        .click({ timeout: 10_000 })
        .catch(() => {});
      await sleep(2000);
    }
    // The placeholder is the honest signal: the send button exists (disabled)
    // even before a workspace is bound.
    const bound = await page
      .waitForFunction(() => !document.body.innerText.includes("Choose a workspace to start"), {
        timeout: 20_000,
      })
      .then(() => true)
      .catch(() => false);
    if (bound && (await composerReady(page))) return;
  }
  throw new Error("the composer never mounted on the new session screen");
}

/** Type one prompt and send it. */
export async function send(page, text) {
  // The composer is a contenteditable editor; a plain textarea shows up in some
  // builds, so both are accepted.
  const editor = page.locator("[contenteditable='true'], textarea").first();
  const visible = await editor
    .waitFor({ state: "visible", timeout: 45_000 })
    .then(() => true)
    .catch(() => false);
  if (!visible) {
    // The page can still be sitting on the workspace prompt; answer it and let
    // the composer mount before giving up.
    const choose = page.getByRole("button", { name: "Choose workspace" });
    if ((await choose.count()) > 0) {
      await choose
        .first()
        .click({ timeout: 8000 })
        .catch(() => {});
      await sleep(600);
      await page
        .getByRole("menuitem", { name: "e2e", exact: true })
        .first()
        .click({ timeout: 8000 })
        .catch(() => {});
      await sleep(1200);
    }
    await editor.waitFor({ state: "visible", timeout: 30_000 });
  }
  await editor.click({ timeout: 10_000 });
  await page.keyboard.type(text, { delay: 3 });
  await sleep(600);
  const sendButton = page.getByRole("button", { name: "Send message" }).first();
  if ((await sendButton.count()) > 0 && !(await sendButton.isDisabled())) {
    await sendButton.click({ timeout: 10_000 });
  } else {
    await page.keyboard.press("Enter");
  }
}

/** Session directories under the isolated home's session root. */
export function sessionDirs(homeDir) {
  const root = join(homeDir, "sessions-jsonl");
  if (!existsSync(root)) return { root, dirs: [] };
  const dirs = [];
  for (const bucket of readdirSync(root)) {
    const bucketDir = join(root, bucket);
    if (!statSync(bucketDir).isDirectory()) continue;
    for (const session of readdirSync(bucketDir)) {
      const dir = join(bucketDir, session);
      if (statSync(dir).isDirectory()) dirs.push({ bucket, session, dir });
    }
  }
  return { root, dirs };
}

/** Decode one session's durable log into records. */
export function readSession(dir) {
  const file = join(dir, "session.v4.jsonl.zstd");
  if (!existsSync(file)) return [];
  let text;
  try {
    text = execFileSync("zstd", ["-dc", file], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    // The writer appends frames while a turn runs, and a decode racing that can
    // fail outright. A miss here is "not yet", never a case failure.
    return [];
  }
  const records = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A partially written trailing frame is expected while a turn runs.
    }
  }
  return records;
}

/**
 * Poll the isolated home until the session that received `marker` holds a
 * `turn/end`, or the deadline passes.
 *
 * Matching on the marker in the user message rather than on directory names or
 * mtimes is deliberate: the app may attach a prompt to a session it created
 * while loading, and a previous case's session keeps changing after it ends.
 * The marker is the only fact that ties a log to the prompt under test.
 */
export async function waitForTurn(homeDir, { marker, timeoutMs = 240_000 }) {
  const deadline = Date.now() + timeoutMs;
  let last = undefined;
  while (Date.now() < deadline) {
    const { dirs } = sessionDirs(homeDir);
    for (const entry of dirs) {
      const records = readSession(entry.dir);
      const asked = records.findIndex(
        (record) =>
          record.type === "user/message" && JSON.stringify(record.data ?? "").includes(marker),
      );
      if (asked === -1) continue;
      // The UI keeps using one session for consecutive prompts, so the unit of
      // analysis is the turn that starts at the marker, not the whole file.
      const endedAt = records.findIndex(
        (record, index) => index > asked && record.type === "turn/end",
      );
      if (endedAt !== -1) {
        return { entry, records: records.slice(asked, endedAt + 1), all: records, timedOut: false };
      }
      last = { entry, records: records.slice(asked), all: records };
    }
    await sleep(2000);
  }
  return { entry: last?.entry, records: last?.records ?? [], all: last?.all ?? [], timedOut: true };
}

/** The set of session log paths that already exist, used to spot new ones. */
export function sessionSnapshot(homeDir) {
  return new Set(
    sessionDirs(homeDir).dirs.map((entry) => join(entry.dir, "session.v4.jsonl.zstd")),
  );
}

/** Tool calls as `{ name, arguments, callId }`, decoded from their JSON string. */
export function toolCalls(records) {
  const out = [];
  for (const record of records) {
    if (record.type !== "tool/call") continue;
    let args = {};
    try {
      args = JSON.parse(record.data?.arguments ?? "{}");
    } catch {
      args = { raw: record.data?.arguments };
    }
    out.push({
      name: record.data?.name,
      args,
      callId: record.data?.callId,
      turn: record.data?.turn,
    });
  }
  return out;
}

/** Tool results keyed by callId, as plain text. */
export function toolResults(records) {
  const map = new Map();
  for (const record of records) {
    if (record.type !== "tool/result") continue;
    const text = (record.data?.message?.content ?? [])
      .map((block) => (typeof block?.text === "string" ? block.text : JSON.stringify(block)))
      .join("\n");
    const id = record.data?.toolCallId ?? record.data?.message?.toolCallId;
    if (id !== undefined) map.set(id, text);
  }
  return map;
}

/** Session header record. */
export function sessionHeader(records) {
  return records.find((record) => record.type === "session") ?? {};
}

/** Read a fixture file the harness prepared for an assertion. */
export function readFixture(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Sessions whose header names `parentSession` as the given session: the durable
 * proof that a spawned child exists, with the preset it runs under.
 */
export function childrenOf(homeDir, parentSession) {
  const out = [];
  if (parentSession === undefined) return out;
  for (const entry of sessionDirs(homeDir).dirs) {
    const records = readSession(entry.dir);
    const header = records.find((record) => record.type === "session");
    if (header === undefined) continue;
    if (header.parentSession !== parentSession) continue;
    out.push({
      session: entry.session,
      agentPreset: header.agentPreset,
      delegationDepth: header.delegationDepth,
    });
  }
  return out;
}

/**
 * Drive a turn through the app's own RPC instead of the composer.
 *
 * The page is same-origin, so a `fetch` from it carries the browser trust the
 * fence wants; clicking through the workspace picker and the composer is a
 * longer path with more failure modes (menu timing, editor mount) and it tests
 * the picker rather than the plugins. The UI is still exercised by the cases
 * that check the client packages.
 */
export async function createSession(page, { workspaceId, preset = "kagari" }) {
  return page.evaluate(
    async ({ workspaceId: targetWorkspaceId, preset: agentPreset }) => {
      const response = await fetch("/api/session/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: crypto.randomUUID(),
          method: "session/create",
          payload: { args: { request: { workspaceId: targetWorkspaceId, agentPreset } } },
        }),
      });
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    },
    { workspaceId, preset },
  );
}

/** Enter one user message into a session and report the receipt. */
export async function promptRpc(page, { sessionId, text }) {
  return page.evaluate(
    async ({ sessionId: targetSessionId, text: promptText }) => {
      const response = await fetch("/api/session/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: crypto.randomUUID(),
          method: "session/prompt",
          payload: {
            args: {
              request: {
                requestId: crypto.randomUUID(),
                sessionId: targetSessionId,
                mode: "queue",
                content: [{ type: "text", text: promptText }],
              },
            },
          },
        }),
      });
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    },
    { sessionId, text },
  );
}

/** The workspace id the isolated home was seeded with. */
export function workspaceIdOf(homeDir) {
  try {
    const file = join(homeDir, "storages", "workspace.json");
    const registry = JSON.parse(readFileSync(file, "utf8"));
    return registry.global?.workspaceIds?.[0];
  } catch {
    return undefined;
  }
}

/**
 * Wait for a record a plugin writes after the turn has ended.
 *
 * A watchdog notice is raised by a timer, so it lands after `turn/end` — reading
 * the log at the closing boundary would always miss it. This re-reads the
 * session file until the predicate matches or the window closes.
 */
export async function waitForRecord(
  homeDir,
  { session, predicate, timeoutMs = 120_000, intervalMs = 2000 },
) {
  const deadline = Date.now() + timeoutMs;
  const directories = sessionDirs(homeDir).dirs;
  const entry =
    directories.find((candidate) => basename(candidate.dir) === session) ?? directories[0];
  if (entry === undefined) return { found: false, records: [] };
  for (;;) {
    const records = readSession(entry.dir);
    const match = records.find((record) => {
      try {
        return predicate(record) === true;
      } catch {
        return false;
      }
    });
    if (match !== undefined) return { found: true, record: match, records };
    if (Date.now() >= deadline) return { found: false, records };
    await sleep(intervalMs);
  }
}
