import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  encodeFrame,
  type Envelope,
} from "dsh-shellout-protocol";

import { ShelloutClient } from "../src/core/client.ts";

interface FixtureOptions {
  readonly answerPing?: (attempt: number) => boolean;
  readonly helloForConnection?: (connection: number) => {
    readonly cwd?: string;
    readonly maxFrameBytes?: number;
  };
}

interface Fixture {
  readonly path: string;
  readonly server: net.Server;
  readonly sockets: Set<net.Socket>;
  readonly connections: () => number;
  readonly pingCount: () => number;
  readonly close: () => Promise<void>;
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "shellout-client-"));
  const path = join(root, "control.sock");
  const sockets = new Set<net.Socket>();
  let connectionCount = 0;
  let pings = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    const decoder = new FrameDecoder();
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== "req") continue;
        if (frame.method === "hello") {
          const override = options.helloForConnection?.(connectionCount);
          socket.write(
            encodeFrame({
              id: frame.id,
              kind: "res",
              method: "hello",
              payload: {
                protocol: "2.0",
                runnerBuild: "test",
                runnerBootId: `runner-test-${String(connectionCount)}`,
                descriptor: {
                  cwd: override?.cwd ?? "/tmp",
                  timeoutMs: 1_000,
                  maxTimeoutMs: 10_000,
                  maxOutputBytes: 64_000,
                },
                maxFrameBytes: override?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
                heartbeatMs: 60_000,
              },
            } satisfies Envelope),
          );
          continue;
        }
        if (frame.method === "ping") {
          pings += 1;
          if (options.answerPing === undefined || options.answerPing(pings)) {
            socket.write(
              encodeFrame({
                id: frame.id,
                kind: "res",
                method: "ping",
                payload: {},
              } satisfies Envelope),
            );
          }
          continue;
        }
        // Deliberately leave every other request unanswered so the client's
        // local deadline, not a runner reply, has to release it.
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    path,
    server,
    sockets,
    connections: () => connectionCount,
    pingCount: () => pings,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("ShelloutClient request deadlines", () => {
  it("releases one request without closing the connection", async () => {
    const service = await fixture();
    const client = await ShelloutClient.connect({
      socketPath: service.path,
      bootId: "deadline-test",
      heartbeatMs: 60_000,
      connectTimeoutMs: 2_000,
    });
    try {
      const started = Date.now();
      await expect(client.request("supList", {}, { deadlineMs: 50 })).rejects.toThrow(
        /did not answer within 50ms/,
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(40);
      await expect(client.request("ping", {}, { deadlineMs: 500 })).resolves.toEqual({});
      expect(client.connected).toBe(true);
    } finally {
      client.close();
      await service.close();
    }
  });

  it("destroys and reconnects a half-open socket after consecutive ping timeouts", async () => {
    // First two pings time out on the hung socket; after reconnect, pings succeed.
    const service = await fixture({
      answerPing: (attempt) => attempt > 2,
    });
    const client = await ShelloutClient.connect({
      socketPath: service.path,
      bootId: "ping-timeout-test",
      heartbeatMs: 25,
      pingTimeoutMs: 25,
      reconnectDelayMs: 30,
      connectTimeoutMs: 2_000,
    });
    try {
      const disconnected = new Promise<void>((resolve) => {
        client.onDisconnect(resolve);
      });
      const reconnected = new Promise<void>((resolve) => {
        client.onReconnect(resolve);
      });
      await disconnected;
      expect(client.connected).toBe(false);
      await reconnected;
      expect(client.connected).toBe(true);
      expect(service.connections()).toBe(2);
      expect(service.pingCount()).toBeGreaterThanOrEqual(2);
      await expect(client.request("ping", {}, { deadlineMs: 500 })).resolves.toEqual({});
    } finally {
      client.close();
      await service.close();
    }
  });

  it("resets consecutive ping timeouts after a healthy ping", async () => {
    // Non-consecutive timeouts (pings 1 and 3) must not tear down the socket.
    let ping4Done: (() => void) | undefined;
    const reachedPing4 = new Promise<void>((resolve) => {
      ping4Done = resolve;
    });
    const service = await fixture({
      answerPing: (attempt) => {
        if (attempt >= 4) ping4Done?.();
        return attempt !== 1 && attempt !== 3;
      },
    });
    const client = await ShelloutClient.connect({
      socketPath: service.path,
      bootId: "ping-reset-test",
      heartbeatMs: 25,
      pingTimeoutMs: 25,
      reconnectDelayMs: 30,
      connectTimeoutMs: 2_000,
    });
    let disconnects = 0;
    client.onDisconnect(() => {
      disconnects += 1;
    });
    try {
      await reachedPing4;
      expect(client.connected).toBe(true);
      expect(disconnects).toBe(0);
      expect(service.connections()).toBe(1);
    } finally {
      client.close();
      await service.close();
    }
  });

  it("cancels a pending reconnect timer when closed", async () => {
    const service = await fixture();
    const client = await ShelloutClient.connect({
      socketPath: service.path,
      bootId: "reconnect-cancel-test",
      heartbeatMs: 60_000,
      reconnectDelayMs: 80,
      connectTimeoutMs: 2_000,
    });
    try {
      const disconnected = new Promise<void>((resolve) => {
        client.onDisconnect(resolve);
      });
      for (const socket of service.sockets) socket.destroy();
      await disconnected;
      expect(client.connected).toBe(false);
      expect(service.connections()).toBe(1);

      // Closing while the reconnect timer is pending must cancel it.
      client.close();
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(service.connections()).toBe(1);
    } finally {
      client.close();
      await service.close();
    }
  });

  it("refreshes handshake and descriptor on reconnect", async () => {
    const service = await fixture({
      helloForConnection: (conn) =>
        conn === 1
          ? { cwd: "/first", maxFrameBytes: 4096 }
          : { cwd: "/second", maxFrameBytes: 16384 },
    });
    const client = await ShelloutClient.connect({
      socketPath: service.path,
      bootId: "reconnect-hello-test",
      heartbeatMs: 60_000,
      reconnectDelayMs: 25,
      connectTimeoutMs: 2_000,
    });
    try {
      expect(client.descriptor.cwd).toBe("/first");
      const reconnected = new Promise<void>((resolve) => {
        client.onReconnect(resolve);
      });
      for (const socket of service.sockets) socket.destroy();
      await reconnected;
      expect(client.descriptor.cwd).toBe("/second");
    } finally {
      client.close();
      await service.close();
    }
  });
});
