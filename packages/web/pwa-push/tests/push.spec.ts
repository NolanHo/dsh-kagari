import { beforeEach, describe, expect, it, vi } from "vitest";

const sendNotificationMock = vi.fn();

vi.mock("web-push", () => ({
  generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
  sendNotification: (...args: unknown[]) => sendNotificationMock(...args),
}));

import { DEFAULT_PUSH_TIMEOUT_MS, PushSender } from "../src/push.ts";

describe("PushSender", () => {
  beforeEach(() => {
    sendNotificationMock.mockReset();
    sendNotificationMock.mockResolvedValue({ statusCode: 201, body: "", headers: {} });
  });

  it("passes the default outbound timeout to web-push", async () => {
    const sender = new PushSender(
      { publicKey: "pub", privateKey: "priv" },
      { subject: "mailto:ops@example.com", ttlSeconds: 300, urgency: "high" },
    );
    const outcome = await sender.send(
      {
        endpoint: "https://push.example/device-1",
        keys: { p256dh: "k", auth: "a" },
        createdAt: 1,
      },
      { title: "Done", body: "Finished" },
    );
    expect(outcome).toBe("sent");
    expect(sendNotificationMock).toHaveBeenCalledWith(
      { endpoint: "https://push.example/device-1", keys: { p256dh: "k", auth: "a" } },
      JSON.stringify({ title: "Done", body: "Finished" }),
      expect.objectContaining({
        TTL: 300,
        urgency: "high",
        timeout: DEFAULT_PUSH_TIMEOUT_MS,
      }),
    );
  });

  it("honors an explicit timeoutMs option", async () => {
    const sender = new PushSender(
      { publicKey: "pub", privateKey: "priv" },
      { subject: "mailto:ops@example.com", ttlSeconds: 60, urgency: "normal", timeoutMs: 2_500 },
    );
    await sender.send(
      {
        endpoint: "https://push.example/device-2",
        keys: { p256dh: "k", auth: "a" },
        createdAt: 1,
      },
      { title: "Ping", body: "Test" },
    );
    expect(sendNotificationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeout: 2_500 }),
    );
  });
});
