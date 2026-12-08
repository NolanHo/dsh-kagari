import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

  it("warns and backs up corrupt JSON or invalid schema instead of silently wiping sessions.json", async () => {
    for (const [label, body] of [
      ["malformed JSON", "{not valid json"],
      ["invalid schema", JSON.stringify({ version: 99, children: null })],
    ] as const) {
      const dir = await mkdtemp(join(tmpdir(), "agentport-registry-corrupt-"));
      cleanup.push(dir);
      const path = join(dir, "sessions.json");
      await writeFile(path, body, "utf8");

      const warnings: string[] = [];
      const registry = new AgentPortRegistry(path, {
        warn(message) {
          warnings.push(message);
        },
      });
      await registry.load();

      expect(warnings.length, label).toBe(1);
      expect(warnings[0], label).toContain(".corrupt-");
      const files = await readdir(dir);
      const backup = files.find((name) => name.startsWith("sessions.json.corrupt-"));
      expect(backup, label).toBeDefined();
      expect(await readFile(join(dir, backup!), "utf8"), label).toBe(body);

      // Next write succeeds cleanly and preserves the backup file.
      await registry.set({
        childId: "child-fresh",
        parentId: "parent-1",
        adapter: "omp",
        remoteId: "remote-fresh",
        cwd: "/tmp",
        label: "fresh",
        createdAt: 2,
      });
      const filesAfter = await readdir(dir);
      expect(filesAfter).toContain("sessions.json");
      expect(filesAfter).toContain(backup!);
    }
  });

  it("backs up corrupt registry when a child entry is null or malformed instead of throwing TypeError", async () => {
    for (const [label, body] of [
      ["null child entry", JSON.stringify({ version: 1, children: { c1: null } })],
      [
        "missing required fields",
        JSON.stringify({ version: 1, children: { c1: { childId: "c1" } } }),
      ],
    ] as const) {
      const dir = await mkdtemp(join(tmpdir(), "agentport-corrupt-entry-"));
      cleanup.push(dir);
      const path = join(dir, "sessions.json");
      await writeFile(path, body, "utf8");
      const warnings: string[] = [];
      const registry = new AgentPortRegistry(path, { warn: (m) => warnings.push(m) });
      await registry.load();
      expect(registry.list(), label).toEqual([]);
      expect(warnings.length, label).toBeGreaterThan(0);
      const files = await readdir(dir);
      expect(
        files.some((f) => f.startsWith("sessions.json.corrupt-")),
        label,
      ).toBe(true);
    }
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
