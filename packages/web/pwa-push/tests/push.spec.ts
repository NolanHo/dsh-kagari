import { Agent as HttpsAgent } from "node:https";
import type { LookupFunction } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendNotificationMock = vi.fn();

vi.mock("web-push", () => ({
  generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
  sendNotification: (...args: unknown[]) => sendNotificationMock(...args),
}));

import { DEFAULT_PUSH_TIMEOUT_MS, PushSender, type EndpointLookup } from "../src/push.ts";

const publicLookup: EndpointLookup = async () => [{ address: "142.250.190.46", family: 4 }];

describe("PushSender", () => {
  beforeEach(() => {
    sendNotificationMock.mockReset();
    sendNotificationMock.mockResolvedValue({ statusCode: 201, body: "", headers: {} });
  });

  it("passes the default outbound timeout to web-push", async () => {
    const sender = new PushSender(
      { publicKey: "pub", privateKey: "priv" },
      {
        subject: "mailto:ops@example.com",
        ttlSeconds: 300,
        urgency: "high",
        lookup: publicLookup,
      },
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
      {
        subject: "mailto:ops@example.com",
        ttlSeconds: 60,
        urgency: "normal",
        timeoutMs: 2_500,
        lookup: publicLookup,
      },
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

  it("rejects endpoints whose DNS resolution yields private, loopback, metadata, or mixed IPs", async () => {
    const blockedAnswers: ReadonlyArray<ReadonlyArray<{ address: string; family: number }>> = [
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "10.0.0.5", family: 4 }],
      [{ address: "172.16.0.1", family: 4 }],
      [{ address: "192.168.1.10", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "::1", family: 6 }],
      [{ address: "fc00::1", family: 6 }],
      [{ address: "fe80::1", family: 6 }],
      [{ address: "::ffff:127.0.0.1", family: 6 }],
      [{ address: "::ffff:0:127.0.0.1", family: 6 }],
      [{ address: "64:ff9b:1::1", family: 6 }],
      [{ address: "2002:7f00:1::1", family: 6 }],
      [{ address: "100::1", family: 6 }],
      [
        { address: "142.250.190.46", family: 4 },
        { address: "10.20.30.40", family: 4 },
      ],
    ];
    for (const records of blockedAnswers) {
      const sender = new PushSender(
        { publicKey: "pub", privateKey: "priv" },
        {
          subject: "mailto:ops@example.com",
          ttlSeconds: 60,
          urgency: "normal",
          lookup: async () => records,
        },
      );
      await expect(
        sender.send(
          {
            endpoint: "https://rebind.example/device",
            keys: { p256dh: "k", auth: "a" },
            createdAt: 1,
          },
          { title: "Blocked", body: "SSRF" },
        ),
      ).rejects.toThrow(/disallowed address/);
    }
    expect(sendNotificationMock).not.toHaveBeenCalled();

    const emptySender = new PushSender(
      { publicKey: "pub", privateKey: "priv" },
      {
        subject: "mailto:ops@example.com",
        ttlSeconds: 60,
        urgency: "normal",
        lookup: async () => [],
      },
    );
    await expect(
      emptySender.send(
        {
          endpoint: "https://empty.example/device",
          keys: { p256dh: "k", auth: "a" },
          createdAt: 1,
        },
        { title: "Empty", body: "DNS" },
      ),
    ).rejects.toThrow(/no addresses/);
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it("pins validated DNS answers into a single-use https.Agent and destroys it in finally", async () => {
    const destroySpy = vi.spyOn(HttpsAgent.prototype, "destroy");
    const lookupSpy = vi.fn<EndpointLookup>(async () => [
      { address: "142.250.190.46", family: 4 },
      { address: "2607:f8b0:4005:80b::200e", family: 6 },
    ]);
    let capturedAgent: HttpsAgent | undefined;
    sendNotificationMock.mockImplementationOnce(async (_sub, _payload, options) => {
      capturedAgent = (options as { agent?: HttpsAgent }).agent;
      return { statusCode: 201, body: "", headers: {} };
    });

    const sender = new PushSender(
      { publicKey: "pub", privateKey: "priv" },
      {
        subject: "mailto:ops@example.com",
        ttlSeconds: 60,
        urgency: "normal",
        lookup: lookupSpy,
      },
    );
    const outcome = await sender.send(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/ok",
        keys: { p256dh: "k", auth: "a" },
        createdAt: 1,
      },
      { title: "OK", body: "Public" },
    );
    expect(outcome).toBe("sent");
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(capturedAgent).toBeInstanceOf(HttpsAgent);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    // Inspect pinned lookup directly: serves validated IPs for target host, refuses others.
    const agentOptions = (
      capturedAgent as unknown as { options: { keepAlive?: boolean; lookup?: LookupFunction } }
    ).options;
    expect(agentOptions.keepAlive).toBe(false);
    expect(typeof agentOptions.lookup).toBe("function");

    const single = await new Promise<{ address: string | readonly unknown[]; family?: number }>(
      (resolve, reject) => {
        agentOptions.lookup!("fcm.googleapis.com", {}, (err, address, family) => {
          if (err !== null) reject(err);
          else resolve({ address, family });
        });
      },
    );
    expect(single).toEqual({ address: "142.250.190.46", family: 4 });

    const all = await new Promise<string | readonly unknown[]>((resolve, reject) => {
      agentOptions.lookup!("fcm.googleapis.com", { all: true }, (err, addresses) => {
        if (err !== null) reject(err);
        else resolve(addresses);
      });
    });
    expect(all).toEqual([
      { address: "142.250.190.46", family: 4 },
      { address: "2607:f8b0:4005:80b::200e", family: 6 },
    ]);

    await expect(
      new Promise((resolve, reject) => {
        agentOptions.lookup!("rebound.evil.example", {}, (err, address) => {
          if (err !== null) reject(err);
          else resolve(address);
        });
      }),
    ).rejects.toThrow(/unexpected host/);
    // Confirm the pinned lookup never triggered a second DNS resolution.
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // Agent is also destroyed when sendNotification throws.
    sendNotificationMock.mockRejectedValueOnce({ statusCode: 500, body: "upstream boom" });
    await expect(
      sender.send(
        {
          endpoint: "https://fcm.googleapis.com/fcm/send/fail",
          keys: { p256dh: "k", auth: "a" },
          createdAt: 1,
        },
        { title: "Fail", body: "Err" },
      ),
    ).rejects.toThrow(/push service answered 500/);
    expect(destroySpy).toHaveBeenCalledTimes(2);
    destroySpy.mockRestore();
  });
});
