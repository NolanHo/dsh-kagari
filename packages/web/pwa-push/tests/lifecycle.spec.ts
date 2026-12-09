/**
 * Cordis lifecycle guarantees for `dsh-pwa-push`:
 * - disposing the web scope before `readWorkerSource` resolves never leaves routes mounted;
 * - disposing the `hub` scope resets `hubDelivery = false`, restoring fallback `session/event` delivery;
 * - disposing while a delayed hub `get()` check is pending cancels delivery cleanly.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/index.ts";
import { PushSender } from "../src/push.ts";
import type { SessionEventLike, SessionLike, WebServerService } from "../src/shims.d.ts";
import { SubscriptionStore } from "../src/store.ts";

interface ScopeHandle {
  ctx: Context;
  dispose(): void;
}

function createFakeContext() {
  const services = new Map<string, unknown>();
  const injections: Array<{ deps: readonly string[]; run: (injected: Context) => void }> = [];
  const eventListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const makeScope = (serviceOverrides?: Map<string, unknown>): ScopeHandle => {
    const cleanups: Array<() => void> = [];
    const lookup = (name: string) =>
      serviceOverrides?.has(name) ? serviceOverrides.get(name) : services.get(name);
    const scopeCtx = {
      logger: () => ({
        info: () => {},
        warn: () => {},
        error: () => {},
      }),
      get: (name: string) => lookup(name),
      get webServer() {
        return lookup("webServer");
      },
      get connection() {
        return lookup("connection");
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = eventListeners.get(event) ?? [];
        list.push(listener);
        eventListeners.set(event, list);
        return () => {
          const idx = list.indexOf(listener);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
        return () => {
          if (typeof cleanup === "function") cleanup();
        };
      },
      inject: (deps: readonly string[], run: (injected: Context) => void) => {
        injections.push({ deps, run });
      },
    } as unknown as Context;
    return {
      ctx: scopeCtx,
      dispose() {
        for (const fn of cleanups.splice(0).reverse()) fn();
      },
    };
  };

  return {
    root: makeScope(),
    mountInjection(deps: readonly string[], provided: Record<string, unknown>): ScopeHandle {
      const overrides = new Map(Object.entries(provided));
      const scope = makeScope(overrides);
      const match = injections.find(
        (entry) =>
          entry.deps.length === deps.length && entry.deps.every((dep, idx) => dep === deps[idx]),
      );
      if (match === undefined) throw new Error(`no injection for [${deps.join(", ")}]`);
      match.run(scope.ctx);
      return scope;
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of eventListeners.get(event) ?? []) listener(...args);
    },
  };
}

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("pwa-push Cordis lifecycle", () => {
  it("does not leave routes mounted when disposed before readWorkerSource resolves", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwa-push-lifecycle-"));
    dirs.push(dir);
    const harness = createFakeContext();
    apply(harness.root.ctx, { stateDir: dir });

    const registrations: unknown[] = [];
    const webServer: WebServerService = {
      register(route) {
        registrations.push(route);
        return () => {
          const idx = registrations.indexOf(route);
          if (idx >= 0) registrations.splice(idx, 1);
        };
      },
    };

    const webScope = harness.mountInjection(["webServer", "connection"], {
      webServer,
      connection: { requestRejection: () => undefined },
    });
    // Dispose synchronously before async readWorkerSource finishes.
    webScope.dispose();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(registrations).toHaveLength(0);
  });

  it("resets hubDelivery on hub disposal so session/event fallback recovers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwa-push-hub-dispose-"));
    dirs.push(dir);
    const store = new SubscriptionStore(dir);
    await store.upsert(
      {
        endpoint: "https://push.example/device-1",
        keys: { p256dh: "k1", auth: "a1" },
        createdAt: Date.now(),
      },
      10,
    );
    const sent: Array<{ title: string; tag: string | undefined }> = [];
    vi.spyOn(PushSender.prototype, "send").mockImplementation(async (_sub, message) => {
      sent.push({ title: message.title, tag: message.tag });
      return "sent";
    });

    const harness = createFakeContext();
    apply(harness.root.ctx, { stateDir: dir, delaySeconds: 0 });

    let unsubscribed = 0;
    const hubScope = harness.mountInjection(["hub"], {
      hub: {
        subscribe: async () => () => {
          unsubscribed += 1;
        },
        get: async () => [],
      },
    });
    await Promise.resolve();

    const session: SessionLike = { id: "s1", header: { cwd: "/tmp/demo" } };
    const turnEnd: SessionEventLike = {
      type: "turn/end",
      seq: 1,
      data: { turn: 1, reason: { kind: "completed" } },
    };

    // While hub is active, session/event fallback must stay suppressed.
    harness.emit("session/event", session, turnEnd);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(0);

    // After hub disposes, hubDelivery resets and session/event fallback recovers.
    hubScope.dispose();
    expect(unsubscribed).toBe(1);

    harness.emit("session/event", session, turnEnd);
    await vi.waitFor(
      () => {
        expect(sent).toHaveLength(1);
      },
      { timeout: 2_000 },
    );
    expect(sent[0]?.tag).toBe("dsh-s1");
  });

  it("does not broadcast if disposed while awaiting hub.get()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwa-push-hub-get-dispose-"));
    dirs.push(dir);
    const store = new SubscriptionStore(dir);
    await store.upsert(
      {
        endpoint: "https://push.example/device-1",
        keys: { p256dh: "k1", auth: "a1" },
        createdAt: Date.now(),
      },
      10,
    );
    const sendSpy = vi.spyOn(PushSender.prototype, "send").mockResolvedValue("sent");

    const harness = createFakeContext();
    apply(harness.root.ctx, { stateDir: dir, delaySeconds: 0 });

    let listener: ((change: unknown) => void) | undefined;
    let resolveGet: ((items: unknown[]) => void) | undefined;
    const hubScope = harness.mountInjection(["hub"], {
      hub: {
        subscribe: async (fn: (change: unknown) => void) => {
          listener = fn;
          return () => {};
        },
        get: () =>
          new Promise((resolve) => {
            resolveGet = resolve;
          }),
      },
    });
    await Promise.resolve();

    listener?.({
      type: "item",
      item: { id: "item-1", title: "Hello", notify: "push", status: "unread" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(resolveGet).toBeDefined();

    // Dispose before hub.get resolves.
    hubScope.dispose();
    resolveGet!([{ id: "item-1", title: "Hello", notify: "push", status: "unread" }]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("deduplicates repeated hub upserts for the same item.id within delaySeconds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwa-push-dedup-"));
    dirs.push(dir);
    const store = new SubscriptionStore(dir);
    await store.upsert(
      {
        endpoint: "https://push.example/device-1",
        keys: { p256dh: "k1", auth: "a1" },
        createdAt: Date.now(),
      },
      10,
    );
    const sent: Array<{ title: string; body: string }> = [];
    vi.spyOn(PushSender.prototype, "send").mockImplementation(async (_sub, message) => {
      sent.push({ title: message.title, body: message.body });
      return "sent";
    });

    const harness = createFakeContext();
    apply(harness.root.ctx, { stateDir: dir, delaySeconds: 0.05 });

    let listener: ((change: unknown) => void) | undefined;
    let latestBody = "v1";
    const hubScope = harness.mountInjection(["hub"], {
      hub: {
        subscribe: async (fn: (change: unknown) => void) => {
          listener = fn;
          return () => {};
        },
        get: async () => [
          { id: "item-dup", title: "Session", body: latestBody, notify: "push", status: "unread" },
        ],
      },
    });
    await Promise.resolve();

    listener?.({
      type: "item",
      item: { id: "item-dup", title: "Session", body: "v1", notify: "push", status: "unread" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    latestBody = "v2";
    listener?.({
      type: "update",
      item: { id: "item-dup", title: "Session", body: "v2", notify: "push", status: "unread" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    latestBody = "v3";
    listener?.({
      type: "update",
      item: { id: "item-dup", title: "Session", body: "v3", notify: "push", status: "unread" },
    });

    await new Promise((resolve) => setTimeout(resolve, 110));
    expect(sent).toEqual([{ title: "Session", body: "v3" }]);
    hubScope.dispose();
  });
});
