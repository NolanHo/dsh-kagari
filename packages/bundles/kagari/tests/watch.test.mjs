import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChildWatchStore, defaultWatchPath } from "../presets/kagari/plugins/lib/watch.js";

function tempPath(name) {
  const dir = mkdtempSync(join(tmpdir(), "kagari-watch-"));
  return { dir, path: join(dir, `${name}.json`) };
}

test("opens one record per child and keeps it across a reload", () => {
  const { dir, path } = tempPath("open");
  try {
    const store = new ChildWatchStore(path);
    const first = store.open({
      parentId: "parent-1",
      childId: "child-1",
      startedAt: 1000,
      provider: "spawn",
    });
    const again = store.open({ parentId: "parent-1", childId: "child-1", startedAt: 2000 });
    assert.equal(first, again, "opening an already-watched child is idempotent");
    assert.equal(again.startedAt, 1000, "the original start time wins");
    store.get("child-1").wakeOffset = 7;
    store.save();

    const reloaded = new ChildWatchStore(path).load();
    assert.equal(reloaded.all().length, 1);
    assert.equal(reloaded.get("child-1").wakeOffset, 7);
    assert.equal(reloaded.get("child-1").provider, "spawn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closes a child idempotently and retires watches on their own bounds", () => {
  const { dir, path } = tempPath("close");
  try {
    const store = new ChildWatchStore(path, () => 10_000);
    store.open({ parentId: "parent-1", childId: "fresh", startedAt: 10_000 });
    store.open({ parentId: "parent-1", childId: "stale", startedAt: 0 });
    assert.equal(store.close("fresh"), true);
    assert.equal(store.close("fresh"), false);
    assert.deepEqual(
      store.all().map((record) => record.childId),
      ["stale"],
    );

    store.get("stale").lastSeenAt = 9_000;
    store.pruneUnsettled(10_000, 5_000);
    assert.deepEqual(
      store.all().map((record) => record.childId),
      ["stale"],
      "a child that wrote recently keeps its watch even past the age bound",
    );
    store.get("stale").lastSeenAt = 0;
    store.save();
    store.pruneUnsettled(10_000, 5_000);
    assert.deepEqual(store.all(), [], "a silent cancelled-out child is dropped");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).watches.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt registry starts empty instead of failing the mount", () => {
  const { dir, path } = tempPath("corrupt");
  try {
    writeFileSync(path, "{not json");
    const store = new ChildWatchStore(path).load();
    assert.deepEqual(store.all(), []);
    store.open({ parentId: "parent-1", childId: "child-1" });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).watches.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves the registry under the DSH home", () => {
  assert.equal(
    defaultWatchPath({ DSH_HOME: "/tmp/dsh-home" }),
    "/tmp/dsh-home/kagari/watches.json",
  );
});
