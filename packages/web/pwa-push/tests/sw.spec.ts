import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * The service worker runs in a worker global scope, so the test evaluates its
 * source against a stand-in `self`: this pins the behaviour a phone actually
 * sees (what is rendered, when it is suppressed) without a browser.
 */
interface FakeClient {
  focused: boolean;
  visibilityState: "visible" | "hidden";
  url: string;
  focus(): Promise<void>;
  postMessage?(message: unknown): void;
}

interface FakeNotification {
  title: string;
  options: Record<string, unknown>;
}

async function loadWorker(clients: FakeClient[]) {
  const source = await readFile(new URL("../src/sw.js", import.meta.url), "utf8");
  const handlers = new Map<string, (event: never) => void>();
  const notifications: FakeNotification[] = [];
  const opened: string[] = [];
  const focused: FakeClient[] = [];
  const posted: unknown[] = [];
  const self = {
    addEventListener(type: string, listener: (event: never) => void) {
      handlers.set(type, listener);
    },
    skipWaiting() {},
    location: { origin: "https://dsh.example" },
    clients: {
      claim: async () => {},
      matchAll: async () => clients,
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        notifications.push({ title, options });
      },
    },
  };
  for (const client of clients) {
    client.focus = async () => {
      focused.push(client);
    };
    client.postMessage = (message: unknown) => {
      posted.push(message);
    };
  }
  // oxlint-disable-next-line typescript/no-implied-eval -- the worker source is a classic browser script, not a module
  new Function("self", source)(self);
  return { handlers, notifications, opened, focused, posted };
}

/** Fire one worker event and await whatever it deferred. */
async function fire(
  handlers: Map<string, (event: never) => void>,
  type: string,
  event: Record<string, unknown>,
): Promise<void> {
  const handler = handlers.get(type);
  if (handler === undefined) throw new Error(`worker registered no ${type} handler`);
  let deferred: Promise<unknown> | undefined;
  handler({
    ...event,
    waitUntil: (promise: Promise<unknown>) => {
      deferred = promise;
    },
  } as never);
  await deferred;
}

const pushEvent = (payload: unknown) => ({ data: { json: () => payload } });

describe("dsh-pwa-push worker", () => {
  it("renders the host payload as one notification", async () => {
    const worker = await loadWorker([]);
    await fire(
      worker.handlers,
      "push",
      pushEvent({ title: "DSH · 回合完成", body: "助手已结束这一轮", tag: "dsh-sid-1", url: "/" }),
    );
    expect(worker.notifications).toEqual([
      {
        title: "DSH · 回合完成",
        options: expect.objectContaining({
          body: "助手已结束这一轮",
          tag: "dsh-sid-1",
          data: { url: "/" },
        }),
      },
    ]);
  });

  it("falls back to a plain notification when the payload is unreadable", async () => {
    const worker = await loadWorker([]);
    await fire(worker.handlers, "push", {
      data: {
        json: () => {
          throw new Error("not json");
        },
      },
    });
    expect(worker.notifications[0]!.title).toBe("DeepSeek Harness");
    expect(worker.notifications[0]!.options["body"]).toBe("");
  });

  it("stays silent while a window is focused and visible", async () => {
    const worker = await loadWorker([
      {
        focused: true,
        visibilityState: "visible",
        url: "https://dsh.example/",
        focus: async () => {},
      },
    ]);
    await fire(worker.handlers, "push", pushEvent({ title: "DSH · 回合完成" }));
    expect(worker.notifications).toEqual([]);
  });

  it("focuses a running window and posts session deep-link instead of opening a second one", async () => {
    const worker = await loadWorker([
      {
        focused: false,
        visibilityState: "hidden",
        url: "https://dsh.example/",
        focus: async () => {},
      },
    ]);
    await fire(worker.handlers, "notificationclick", {
      notification: { close() {}, data: { url: "/?dsh_session=sid-42", sessionId: "sid-42" } },
    });
    expect(worker.focused).toHaveLength(1);
    expect(worker.posted).toEqual([{ type: "dsh-pwa-push/open-session", sessionId: "sid-42" }]);
    expect(worker.opened).toEqual([]);
  });

  it("opens the app when no window is running", async () => {
    const worker = await loadWorker([]);
    await fire(worker.handlers, "notificationclick", {
      notification: { close() {}, data: { url: "/" } },
    });
    expect(worker.opened).toEqual(["/"]);
  });
});
