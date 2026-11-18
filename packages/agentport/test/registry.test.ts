import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventQueue } from "../src/event-queue.ts";
import { AgentPortRegistry } from "../src/registry.ts";

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AgentPortRegistry", () => {
  it("persists and reloads child records atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentport-registry-"));
    cleanup.push(dir);
    const path = join(dir, "sessions.json");
    const registry = new AgentPortRegistry(path);
    await registry.load();
    await registry.set({
      childId: "child-1",
      parentId: "parent-1",
      adapter: "omp",
      remoteId: "remote-1",
      cwd: "/tmp",
      label: "first",
      createdAt: 1,
    });

    const restored = new AgentPortRegistry(path);
    await restored.load();
    expect(restored.get("child-1")).toMatchObject({
      adapter: "omp",
      remoteId: "remote-1",
    });
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      version: number;
      children: Record<string, unknown>;
    };
    expect(raw.version).toBe(1);
    expect(Object.keys(raw.children)).toEqual(["child-1"]);
  });
});

describe("EventQueue", () => {
  it("preserves event order across push and pull", async () => {
    const queue = new EventQueue();
    queue.push({ kind: "text_delta", text: "a" });
    queue.push({ kind: "text_delta", text: "b" });
    queue.end();
    const first = await queue.next();
    const second = await queue.next();
    const done = await queue.next();
    expect(first).toEqual({ done: false, value: { kind: "text_delta", text: "a" } });
    expect(second).toEqual({ done: false, value: { kind: "text_delta", text: "b" } });
    expect(done.done).toBe(true);
  });

  it("surfaces a failure after queued events", async () => {
    const queue = new EventQueue();
    queue.push({ kind: "turn_end", stopReason: "completed" });
    queue.fail(new Error("boom"));
    expect((await queue.next()).done).toBe(false);
    await expect(queue.next()).rejects.toThrow("boom");
  });
});
