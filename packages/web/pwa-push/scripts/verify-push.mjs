/**
 * End-to-end verification of the push chain through the shipped client plugin.
 *
 * 1. open Settings and press the plugin's own control (no devtools, no manual
 *    `pushManager.subscribe`), asserting the host now holds one subscription;
 * 2. drive a real Agent turn in the GUI;
 * 3. assert the host pushed when that turn ended — the registry's `lastSentAt`
 *    is written only after the push service accepted the message;
 * 4. reload the app and assert the browser itself now lists the notification the
 *    worker rendered, which needs a session bus (Chrome drops notifications
 *    without one): run this under `dbus-run-session --`.
 *
 * Run: dbus-run-session -- node scripts/verify-push.mjs [origin] [stateDir]
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(process.env.DSH_PLAYWRIGHT_FROM ?? import.meta.url);
const { chromium } = require("playwright");

const origin = process.argv[2] ?? "http://127.0.0.1:3121";
const stateDir = process.argv[3] ?? "/tmp/pwa-push-verify-3121/home/pwa-push";
const registryPath = `${stateDir}/subscriptions.json`;

/** @returns the registry, or [] before the plugin wrote one. */
async function registry() {
  try {
    return JSON.parse(await readFile(registryPath, "utf8"));
  } catch {
    return [];
  }
}

const context = await chromium.launchPersistentContext("/tmp/pwa-push-profile", {
  headless: true,
  executablePath: "/usr/bin/google-chrome-stable",
});
await context.grantPermissions(["notifications"], { origin });
const page = await context.newPage();
page.on("pageerror", (error) => console.log("pageerror:", error.message));

await page.goto(origin, { waitUntil: "load" });
await page.waitForTimeout(2500);

// Clear the shell's first-run tips, then open Settings from the account menu.
for (let attempt = 0; attempt < 3; attempt += 1) {
  const tip = page.getByRole("button", { name: /Not now|Keep current display|Got it/ });
  if ((await tip.count()) > 0) {
    await tip.first().click();
    await page.waitForTimeout(300);
  }
}
await page.getByRole("button", { name: "Account menu" }).click();
await page
  .getByText(/^(Settings|设置)$/)
  .first()
  .click();
const row = page
  .getByText("后台通知", { exact: true })
  .or(page.getByText("Background notifications", { exact: true }));
await row.first().waitFor({ timeout: 20_000 });
// A previous verification run may have left this browser subscribed; the
// disable gesture comes first so both directions are exercised.
const disable = page.getByRole("button", { name: /关闭通知|Turn off/ });
if ((await disable.count()) > 0) {
  await disable.first().click();
  await page.waitForTimeout(3000);
  console.log("subscriptions after disable:", (await registry()).length);
}
const enable = page.getByRole("button", { name: /开启通知|Enable notifications/ });
await enable.first().click();
await page.waitForTimeout(5000);

const afterEnable = await registry();
console.log(
  "subscriptions after the row click:",
  afterEnable.length,
  afterEnable.map((entry) => entry.endpoint.slice(0, 44)),
);
await page.screenshot({ path: "/tmp/pwa-push-settings.png" });
if (afterEnable.length === 0) {
  console.log("RESULT: the row did not register a subscription");
  await context.close();
  process.exit(1);
}

// A real turn end is what the host pushes on.
await page.keyboard.press("Escape");
await page.getByText("New Session", { exact: true }).first().click();
const composer = page.locator('[role="textbox"][aria-label*="Describe"]').first();
await composer.waitFor({ timeout: 30_000 });
await composer.click();
await composer.type("Reply with exactly: ok");
await page.keyboard.press("Control+Enter");
console.log("turn sent; waiting for the push");

const deadline = Date.now() + 180_000;
let pushed = false;
while (Date.now() < deadline && !pushed) {
  await page.waitForTimeout(2000);
  pushed = (await registry()).some((entry) => typeof entry.lastSentAt === "number");
}
console.log(pushed ? "host pushed after a real turn end" : "no push observed within the timeout");

// Rendering: the worker stays silent while a focused window shows the same
// turn, so the page parks off-origin and one more push is delivered into the
// real worker (the host leg is already proven above by `lastSentAt`).
await page.goto("about:blank");
const cdp = await context.newCDPSession(page);
const registrations = [];
cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations: rows }) =>
  registrations.push(...rows),
);
await cdp.send("ServiceWorker.enable");
await page.waitForTimeout(1500);
const live = registrations
  .filter((registration) => !registration.isDeleted && registration.scopeURL.startsWith(origin))
  .at(-1);
if (live !== undefined) {
  await cdp.send("ServiceWorker.deliverPushMessage", {
    origin,
    registrationId: live.registrationId,
    data: JSON.stringify({
      title: "DSH · 回合完成",
      body: "验证推送",
      tag: "dsh-verify",
      url: "/",
    }),
  });
  await page.waitForTimeout(2500);
}

const observer = await context.newPage();
await observer.goto(origin, { waitUntil: "load" });
const listed = await observer.evaluate(async () => {
  const registration = await navigator.serviceWorker.ready;
  return (await registration.getNotifications()).map((notification) => ({
    title: notification.title,
    body: notification.body,
    tag: notification.tag,
  }));
});
console.log("notifications listed by the browser:", JSON.stringify(listed));
const rendered = listed.some(
  (entry) =>
    entry.title.startsWith("DSH") && typeof entry.tag === "string" && entry.tag.startsWith("dsh-"),
);
console.log(
  rendered
    ? "RESULT: the worker rendered the notification"
    : "RESULT: no notification was rendered",
);
await observer.close();
const ok = pushed && rendered;
await context.close();
process.exit(ok ? 0 : 1);
