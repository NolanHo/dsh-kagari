/**
 * Unit tests for `kagari-admission` — transparent command safety gate for
 * official `@deepseek-ai/dsh-tool-bash` and `@deepseek-ai/dsh-tool-pwsh`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { apply, inject, name } from "../lib/plugins/admission/index.js";

function mountAdmission(config = {}) {
  let preExecute;
  let registeredToolCount = 0;
  let providedServiceCount = 0;
  let disposed = false;

  const ctx = {
    tools: {
      register() {
        registeredToolCount += 1;
        return () => {};
      },
    },
    provide() {
      providedServiceCount += 1;
    },
    effect(run) {
      const cleanup = run();
      return () => {
        disposed = true;
        cleanup?.();
      };
    },
    on(event, handler) {
      if (event === "tools/pre-execute") preExecute = handler;
      return () => {
        if (event === "tools/pre-execute") preExecute = undefined;
      };
    },
  };

  apply(ctx, config);
  return {
    get preExecute() {
      return preExecute;
    },
    get registeredToolCount() {
      return registeredToolCount;
    },
    get providedServiceCount() {
      return providedServiceCount;
    },
    get disposed() {
      return disposed;
    },
  };
}

test("kagari-admission declares minimal inject and registers no tools or services", () => {
  assert.equal(name, "kagari-admission");
  assert.deepEqual(inject, ["tools"]);
  const h = mountAdmission();
  assert.equal(typeof h.preExecute, "function");
  assert.equal(h.registeredToolCount, 0, "must not register hidden bypass tools");
  assert.equal(h.providedServiceCount, 0, "must not publish preset-scoped services");
});

test("kagari-admission blocks forbidden commands and passes safe commands through", async () => {
  const h = mountAdmission();
  let passed = 0;
  const next = () => {
    passed += 1;
    return { kind: "allow" };
  };

  // Safe command passes through untouched.
  const ok = await h.preExecute({ name: "bash", arguments: { command: "git status" } }, next);
  assert.deepEqual(ok, { kind: "allow" });
  assert.equal(passed, 1);

  // Non-shell tools are ignored.
  const readOk = await h.preExecute({ name: "read", arguments: { command: "rm -rf /" } }, next);
  assert.deepEqual(readOk, { kind: "allow" });
  assert.equal(passed, 2);

  // Forbidden commands fail loud with KAGARI_FORBIDDEN.
  for (const cmd of [
    "rm -rf /",
    "chmod -R 777 /",
    "pkill -f node",
    "killall python3",
    "dd if=/dev/zero of=/dev/sda",
  ]) {
    const decision = await h.preExecute({ name: "bash", arguments: { command: cmd } }, next);
    assert.equal(decision.kind, "deny", `expected deny for: ${cmd}`);
    assert.equal(decision.info.code, "KAGARI_FORBIDDEN", `expected KAGARI_FORBIDDEN for: ${cmd}`);
    assert.match(decision.reason, /KAGARI_FORBIDDEN/);
  }
  assert.equal(passed, 2);

  // Local detach (`nohup`) is allowed by default (Wave 10 ablation), and blocked when opted in.
  const defaultDetach = await h.preExecute(
    { name: "bash", arguments: { command: "nohup sleep 10 &" } },
    next,
  );
  assert.deepEqual(defaultDetach, { kind: "allow" });
  assert.equal(passed, 3);

  const strictH = mountAdmission({ blockDetachedProcess: true });
  const blockedDetach = await strictH.preExecute(
    { name: "bash", arguments: { command: "nohup sleep 10 &" } },
    next,
  );
  assert.equal(blockedDetach.kind, "deny");
  assert.equal(blockedDetach.info.code, "KAGARI_FORBIDDEN");

  // Remote detach inside ssh is exempt even when blockDetachedProcess is enabled.
  const sshDetach = await strictH.preExecute(
    { name: "bash", arguments: { command: "ssh mybox 'nohup ./server &'" } },
    next,
  );
  assert.deepEqual(sshDetach, { kind: "allow" });
  assert.equal(passed, 4);
});

test("kagari-admission denies held rules transparently without a job_bypass backdoor", async () => {
  const h = mountAdmission();
  let passed = 0;
  const next = () => {
    passed += 1;
    return { kind: "allow" };
  };

  const decision = await h.preExecute(
    { name: "bash", arguments: { command: "rm -rf ./tmp-dir" } },
    next,
  );
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "KAGARI_HELD");
  assert.match(decision.reason, /KAGARI_ADMISSION_BLOCKED: matched rule "recursive-rm"/);
  assert.equal(passed, 0);
});

test("kagari-admission supports custom rules and pwsh commands", async () => {
  const h = mountAdmission({
    rules: [
      {
        id: "no-prod-drop",
        pattern: "DROP\\s+DATABASE",
        flags: "i",
        policy: "forbidden",
        reason: "dropping databases is disallowed",
      },
    ],
  });
  const decision = await h.preExecute(
    { name: "pwsh", arguments: { command: "psql -c 'DROP DATABASE prod'" } },
    () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "KAGARI_FORBIDDEN");
  assert.match(decision.reason, /no-prod-drop/);
});
