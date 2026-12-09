import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubscriptionStore, VapidStore, type StoredSubscription } from "../src/store.ts";

const dirs: string[] = [];

const stateDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "pwa-push-"));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const record = (endpoint: string): Omit<StoredSubscription, "createdAt"> => ({
  endpoint,
  keys: { p256dh: "p256dh-value", auth: "auth-value" },
});

describe("SubscriptionStore", () => {
  it("persists a registration as a 0600 file and reads it back", async () => {
    const dir = await stateDir();
    const store = new SubscriptionStore(dir);
    await store.upsert(record("https://push.example/1"), 20);
    const stored = await store.list();
    expect(stored.map((entry) => entry.endpoint)).toEqual(["https://push.example/1"]);
    const file = await stat(join(dir, "subscriptions.json"));
    expect(file.mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, "subscriptions.json"), "utf8")).toContain("p256dh-value");
  });

  it("replaces an earlier registration for the same endpoint instead of duplicating it", async () => {
    const dir = await stateDir();
    const store = new SubscriptionStore(dir);
    const first = await store.upsert(record("https://push.example/1"), 20);
    const createdAt = first[0]!.createdAt;
    const second = await store.upsert(
      { ...record("https://push.example/1"), keys: { p256dh: "new", auth: "new" } },
      20,
    );
    expect(second).toHaveLength(1);
    expect(second[0]!.keys.p256dh).toBe("new");
    expect(second[0]!.createdAt).toBe(createdAt);
  });

  it("evicts the oldest endpoint past the cap", async () => {
    const dir = await stateDir();
    const store = new SubscriptionStore(dir);
    await store.upsert(record("https://push.example/1"), 2);
    await store.upsert(record("https://push.example/2"), 2);
    const kept = await store.upsert(record("https://push.example/3"), 2);
    expect(kept.map((entry) => entry.endpoint)).toEqual([
      "https://push.example/2",
      "https://push.example/3",
    ]);
  });

  it("forgets one endpoint and records deliveries on the rest", async () => {
    const dir = await stateDir();
    const store = new SubscriptionStore(dir);
    await store.upsert(record("https://push.example/1"), 20);
    await store.upsert(record("https://push.example/2"), 20);
    await store.markSent("https://push.example/1");
    const afterSend = await store.list();
    expect(afterSend[0]!.lastSentAt).toBeTypeOf("number");
    const afterRemove = await store.remove("https://push.example/2");
    expect(afterRemove.map((entry) => entry.endpoint)).toEqual(["https://push.example/1"]);
  });

  it("serializes concurrent writes without losing one", async () => {
    const dir = await stateDir();
    const store = new SubscriptionStore(dir);
    await Promise.all([
      store.upsert(record("https://push.example/1"), 20),
      store.upsert(record("https://push.example/2"), 20),
      store.upsert(record("https://push.example/3"), 20),
    ]);
    expect(await store.list()).toHaveLength(3);
  });
});

describe("VapidStore", () => {
  it("mints a pair once and reuses the stored one", async () => {
    const dir = await stateDir();
    let minted = 0;
    const generate = () => {
      minted += 1;
      return { publicKey: `pub-${minted}`, privateKey: `priv-${minted}` };
    };
    const first = await new VapidStore(dir).ensure(generate);
    expect(first).toEqual({ publicKey: "pub-1", privateKey: "priv-1" });
    const second = await new VapidStore(dir).ensure(generate);
    expect(second).toEqual(first);
    expect(minted).toBe(1);
    expect((await stat(join(dir, "vapid.json"))).mode & 0o777).toBe(0o600);
  });

  it("coalesces concurrent cold-start ensure() calls into one key generation", async () => {
    const dir = await stateDir();
    let minted = 0;
    const generate = () => {
      minted += 1;
      return { publicKey: `pub-${minted}`, privateKey: `priv-${minted}` };
    };
    const store = new VapidStore(dir);
    const [a, b, c] = await Promise.all([
      store.ensure(generate),
      store.ensure(generate),
      store.ensure(generate),
    ]);
    expect(minted).toBe(1);
    expect(a).toEqual({ publicKey: "pub-1", privateKey: "priv-1" });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});
