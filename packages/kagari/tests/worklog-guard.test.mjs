import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../presets/kagari/plugins/worklog-guard/index.js";

const EXISTING = "## 2026-11-10 09:00 · first entry\nkept.\n";

function harness({ existing = EXISTING } = {}) {
  const handlers = new Map();
  const reads = [];
  const fs = {
    async resolve(path) {
      return { path };
    },
    async stat() {
      return existing === null ? undefined : { type: "file" };
    },
    async readText(target) {
      reads.push(target.path);
      return existing;
    },
  };
  const directory = {
    async ensure() {
      return "/work";
    },
  };
  const ctx = {
    on(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(run) {
      run();
      return () => {};
    },
    get(name) {
      if (name === "fs") return fs;
      if (name === "workingDirectory") return directory;
      return undefined;
    },
  };
  apply(ctx);
  return {
    reads,
    fire: (exec) => handlers.get("tools/pre-execute")(exec, async () => ({ kind: "allow" })),
  };
}

const exec = (name, args) => ({
  name,
  arguments: args,
  agent: { id: "agent-1" },
  signal: new AbortController().signal,
});

test("refuses a whole-file rewrite of an existing worklog", async () => {
  const h = harness();
  const decision = await h.fire(
    exec("write", { file_path: "worklog.md", content: "## fresh start\n" }),
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /append-only/);
});

test("allows a write that keeps the existing text as its prefix", async () => {
  const h = harness();
  const decision = await h.fire(
    exec("write", {
      file_path: "worklog.md",
      content: EXISTING + "## 2026-11-10 10:00 · second\nnew.\n",
    }),
  );
  assert.equal(decision.kind, "allow");
});

test("allows creating a worklog that does not exist yet", async () => {
  const h = harness({ existing: null });
  assert.equal(
    (await h.fire(exec("write", { file_path: "worklog.md", content: "## first\n" }))).kind,
    "allow",
  );
});

test("allows an edit that appends and refuses one that drops text", async () => {
  const h = harness();
  const append = await h.fire(
    exec("edit", {
      file_path: "worklog.md",
      old_string: "kept.\n",
      new_string: "kept.\n## 2026-11-10 10:00 · next\nmore.\n",
    }),
  );
  assert.equal(append.kind, "allow");
  const rewrite = await h.fire(
    exec("edit", { file_path: "worklog.md", old_string: "kept.\n", new_string: "" }),
  );
  assert.equal(rewrite.kind, "deny");
});

test("refuses a patch that names the worklog and allows one that does not", async () => {
  const h = harness();
  const patch = await h.fire(
    exec("apply_patch", {
      input: "*** Begin Patch\n*** Update File: worklog.md\n@@\n-kept.\n+lost.\n*** End Patch\n",
    }),
  );
  assert.equal(patch.kind, "deny");
  const other = await h.fire(
    exec("apply_patch", {
      input: "*** Begin Patch\n*** Update File: notes.md\n@@\n-a\n+b\n*** End Patch\n",
    }),
  );
  assert.equal(other.kind, "allow");
});

test("leaves writes to other files alone without reading them", async () => {
  const h = harness();
  const decision = await h.fire(exec("write", { file_path: "notes.md", content: "anything" }));
  assert.equal(decision.kind, "allow");
  assert.deepEqual(h.reads, []);
});
