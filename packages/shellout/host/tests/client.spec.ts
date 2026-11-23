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

interface Fixture {
  readonly path: string;
  readonly server: net.Server;
}

async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "shellout-client-"));
  const path = join(root, "control.sock");
  const server = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== "req") continue;
        if (frame.method === "hello") {
          socket.write(
            encodeFrame({
              id: frame.id,
              kind: "res",
              method: "hello",
              payload: {
                protocol: "2.0",
                runnerBuild: "test",
                runnerBootId: "runner-test",
                descriptor: {
                  cwd: "/tmp",
                  timeoutMs: 1_000,
                  maxTimeoutMs: 10_000,
                  maxOutputBytes: 64_000,
                },
                maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
                heartbeatMs: 60_000,
              },
            } satisfies Envelope),
          );
          continue;
        }
        if (frame.method === "ping") {
          socket.write(
            encodeFrame({
              id: frame.id,
              kind: "res",
              method: "ping",
              payload: {},
            } satisfies Envelope),
          );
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
  return { path, server };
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
      await new Promise<void>((resolve) => {
        service.server.close(() => {
          resolve();
        });
      });
    }
  });
});
