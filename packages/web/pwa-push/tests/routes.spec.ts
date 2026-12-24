import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSettings } from "../src/config.ts";
import { registerPushRoutes } from "../src/routes.ts";
import type { ApiRequest, ApiResponse } from "../src/shims.d.ts";
import { SubscriptionStore } from "../src/store.ts";
import { readJsonBody } from "../src/wire.ts";

interface Captured {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const WORKER = "// service worker source\n";

function fakeServer() {
  const registrations: Array<{
    kind: string;
    path: string;
    auth?: string;
    handler: (req: ApiRequest, res: ApiResponse) => Promise<void> | void;
  }> = [];
  return {
    registrations,
    register(entry: {
      kind: string;
      path: string;
      auth?: string;
      handler: (req: ApiRequest, res: ApiResponse) => Promise<void> | void;
    }) {
      registrations.push(entry);
      return () => {
        const index = registrations.indexOf(entry);
        if (index >= 0) registrations.splice(index, 1);
      };
    },
    handler(path: string) {
      const found = registrations.find((entry) => entry.path === path);
      if (found === undefined)
        throw new Error(
          `no route registered at ${path}; have ${registrations.map((entry) => entry.path).join(", ")}`,
        );
      return found.handler;
    },
  };
}

function request(method: string, body?: string, headers: Record<string, string> = {}): ApiRequest {
  const chunks = body === undefined ? [] : [body];
  return {
    url: "/",
    method,
    headers: { host: "127.0.0.1:3080", ...headers },
    [Symbol.asyncIterator]: () => {
      let index = 0;
      return {
        next: async () =>
          index < chunks.length
            ? { value: chunks[index++]!, done: false }
            : { value: "", done: true },
      } as AsyncIterator<string>;
    },
  };
}

function response(): ApiResponse & { captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: "" };
  const res = {
    captured,
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      Object.assign(captured.headers, headers ?? {});
      return res;
    },
    write(chunk: string | Uint8Array) {
      captured.body += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return res;
    },
    end(chunk?: string | Uint8Array) {
      if (chunk !== undefined) res.write(chunk);
      return res;
    },
    on() {
      return res;
    },
  };
  return res;
}

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "pwa-push-routes-"));
  dirs.push(dir);
  const settings = resolveSettings({ stateDir: dir });
  const server = fakeServer();
  const store = new SubscriptionStore(dir);
  const dispose = registerPushRoutes(
    { webServer: server },
    {
      settings,
      store,
      publicKey: async () => "vapid-public-key",
      workerSource: WORKER,
      pluginName: "dsh-pwa-push",
      pluginVersion: "0.0.0-test",
    },
  );
  return { dir, settings, server, store, dispose };
}

const VALID_P256DH = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x11)]).toString(
  "base64url",
);
const VALID_AUTH = Buffer.alloc(16, 0x22).toString("base64url");

const subscription = JSON.stringify({
  endpoint: "https://push.example/device-1",
  keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
});

describe("push routes", () => {
  it("reports its own version", async () => {
    const { server, settings } = await harness();
    const res = response();
    await server.handler(`${settings.apiPrefix}/version`)(request("GET"), res);
    expect(res.captured.status).toBe(200);
    expect(JSON.parse(res.captured.body)).toEqual({
      plugin: "dsh-pwa-push",
      version: "0.0.0-test",
    });
  });

  it("serves the VAPID public key to a trusted page", async () => {
    const { server, settings } = await harness();
    const res = response();
    await server.handler(`${settings.apiPrefix}/vapid`)(request("GET"), res);
    expect(res.captured.status).toBe(200);
    expect(JSON.parse(res.captured.body)).toEqual({ publicKey: "vapid-public-key" });
  });

  it("registers all five routes with auth: 'required' for WebServer enforcement", async () => {
    const { server, settings } = await harness();
    expect(server.registrations.map(({ kind, path, auth }) => ({ kind, path, auth }))).toEqual([
      { kind: "exact", path: `${settings.apiPrefix}/version`, auth: "required" },
      { kind: "exact", path: `${settings.apiPrefix}/vapid`, auth: "required" },
      { kind: "exact", path: `${settings.apiPrefix}/subscriptions`, auth: "required" },
      { kind: "exact", path: `${settings.apiPrefix}/badge.png`, auth: "required" },
      { kind: "exact", path: settings.workerPath, auth: "required" },
    ]);
  });

  it("serves a valid monochrome transparent PNG badge", async () => {
    const { server, settings } = await harness();
    const chunks: Buffer[] = [];
    let status = 0;
    const headers: Record<string, string> = {};
    const res: ApiResponse = {
      writeHead(code, h) {
        status = code;
        Object.assign(headers, h ?? {});
        return res;
      },
      write(chunk) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
        return res;
      },
      end(chunk) {
        if (chunk !== undefined) res.write(chunk);
        return res;
      },
      on() {
        return res;
      },
    };
    await server.handler(`${settings.apiPrefix}/badge.png`)(request("GET"), res);
    expect(status).toBe(200);
    expect(headers["content-type"]).toBe("image/png");
    const png = Buffer.concat(chunks);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  it("registers, lists, and deletes one subscription", async () => {
    const { server, settings } = await harness();
    const first = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(
      request("POST", subscription, { "user-agent": "test-agent" }),
      first,
    );
    expect(first.captured.status).toBe(200);
    expect(JSON.parse(first.captured.body)).toEqual({ count: 1 });

    const listed = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(request("GET"), listed);
    expect(JSON.parse(listed.captured.body)).toMatchObject({
      count: 1,
      endpoints: ["https://push.example/device-1"],
    });

    const removed = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(
      request("DELETE", JSON.stringify({ endpoint: "https://push.example/device-1" })),
      removed,
    );
    expect(JSON.parse(removed.captured.body)).toEqual({ count: 0 });
  });

  it("refuses a subscription the push service could not deliver to", async () => {
    const { server, settings } = await harness();
    for (const body of [
      JSON.stringify({ endpoint: "http://push.example/1", keys: { p256dh: "a", auth: "b" } }),
      JSON.stringify({ endpoint: "https://push.example/1", keys: { p256dh: "a" } }),
      JSON.stringify({ endpoint: "https://push.example/1" }),
    ]) {
      const res = response();
      await server.handler(`${settings.apiPrefix}/subscriptions`)(request("POST", body), res);
      expect(res.captured.status).toBe(400);
    }
  });

  it("serves the service worker from the origin root with no-store metadata", async () => {
    const { server, settings } = await harness();
    const res = response();
    await server.handler(settings.workerPath)(request("GET"), res);
    expect(res.captured.status).toBe(200);
    expect(res.captured.headers["content-type"]).toContain("javascript");
    expect(res.captured.headers["cache-control"]).toBe("no-cache");
    expect(res.captured.headers["service-worker-allowed"]).toBe("/");
    expect(res.captured.body).toBe(WORKER);
  });

  it("answers 405 to a method the route does not serve", async () => {
    const { server, settings } = await harness();
    const res = response();
    await server.handler(`${settings.apiPrefix}/vapid`)(request("POST", "{}"), res);
    expect(res.captured.status).toBe(405);
  });

  it("removes every registration on dispose", async () => {
    const { server, dispose } = await harness();
    expect(server.registrations).toHaveLength(5);
    dispose();
    expect(server.registrations).toHaveLength(0);
  });

  it("returns 400 on malformed JSON bodies", async () => {
    const { server, settings } = await harness();
    for (const method of ["POST", "DELETE"]) {
      const res = response();
      await server.handler(`${settings.apiPrefix}/subscriptions`)(
        request(method, "{not-valid-json"),
        res,
      );
      expect(res.captured.status).toBe(400);
    }
  });

  it("returns 500 when subscription store I/O fails", async () => {
    const { settings, server, store } = await harness();
    store.list = async () => {
      throw new Error("EIO: disk read failed");
    };
    store.upsert = async () => {
      throw new Error("ENOSPC: disk full");
    };
    store.remove = async () => {
      throw new Error("EROFS: read-only filesystem");
    };

    const getRes = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(request("GET"), getRes);
    expect(getRes.captured.status).toBe(500);
    expect(JSON.parse(getRes.captured.body)).toMatchObject({ error: "EIO: disk read failed" });

    const postRes = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(
      request("POST", subscription),
      postRes,
    );
    expect(postRes.captured.status).toBe(500);
    expect(JSON.parse(postRes.captured.body)).toMatchObject({ error: "ENOSPC: disk full" });

    const deleteRes = response();
    await server.handler(`${settings.apiPrefix}/subscriptions`)(
      request("DELETE", JSON.stringify({ endpoint: "https://push.example/device-1" })),
      deleteRes,
    );
    expect(deleteRes.captured.status).toBe(500);
    expect(JSON.parse(deleteRes.captured.body)).toMatchObject({
      error: "EROFS: read-only filesystem",
    });
  });

  it("rejects SSRF endpoints, embedded credentials, oversized fields, and malformed keys", async () => {
    const { server, settings } = await harness();
    const post = async (body: unknown, headers: Record<string, string> = {}) => {
      const res = response();
      await server.handler(`${settings.apiPrefix}/subscriptions`)(
        request("POST", JSON.stringify(body), headers),
        res,
      );
      return res.captured.status;
    };

    const blockedEndpoints = [
      "http://push.example/1",
      "https://user:pass@push.example/1",
      "https://localhost/push",
      "https://foo.localhost/push",
      "https://127.0.0.1/push",
      "https://10.0.0.5/push",
      "https://172.16.0.1/push",
      "https://172.31.255.254/push",
      "https://192.168.1.10/push",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/push",
      "https://100.64.0.1/push",
      "https://[::1]/push",
      "https://[fc00::1]/push",
      "https://[fd12:3456::1]/push",
      "https://[fe80::1]/push",
      "https://[::ffff:127.0.0.1]/push",
      "https://[::ffff:169.254.169.254]/push",
      "https://[::ffff:0:127.0.0.1]/push",
      "https://[64:ff9b:1::1]/push",
      "https://[2002:7f00:0001::1]/push",
      "https://[100::1]/push",
      "https://metadata.google.internal/computeMetadata/v1/",
      `https://push.example/${"a".repeat(2048)}`,
    ];
    for (const endpoint of blockedEndpoints) {
      expect(
        await post({ endpoint, keys: { p256dh: VALID_P256DH, auth: VALID_AUTH } }),
        endpoint,
      ).toBe(400);
    }

    // Oversized user-agent
    expect(
      await post(
        { endpoint: "https://push.example/ok", keys: { p256dh: VALID_P256DH, auth: VALID_AUTH } },
        { "user-agent": "x".repeat(513) },
      ),
    ).toBe(400);

    // Invalid key lengths / uncompressed prefix / non-base64
    const wrongPrefix = Buffer.concat([Buffer.from([0x02]), Buffer.alloc(64, 0x11)]).toString(
      "base64url",
    );
    const shortP256 = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(63, 0x11)]).toString(
      "base64url",
    );
    const shortAuth = Buffer.alloc(15, 0x22).toString("base64url");
    for (const keys of [
      { p256dh: wrongPrefix, auth: VALID_AUTH },
      { p256dh: shortP256, auth: VALID_AUTH },
      { p256dh: VALID_P256DH, auth: shortAuth },
      { p256dh: "not!valid!base64", auth: VALID_AUTH },
    ]) {
      expect(await post({ endpoint: "https://push.example/ok", keys })).toBe(400);
    }

    // Standard base64 with valid byte lengths is accepted
    const stdP256 = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x33)]).toString("base64");
    const stdAuth = Buffer.alloc(16, 0x44).toString("base64");
    expect(
      await post({
        endpoint: "https://fcm.googleapis.com/fcm/send/abc",
        keys: { p256dh: stdP256, auth: stdAuth },
      }),
    ).toBe(200);
  });

  it("decodes multi-byte UTF-8 JSON bodies split mid-character across Uint8Array chunks", async () => {
    const raw = Buffer.from(JSON.stringify({ label: "篝火🔥测试", count: 2 }), "utf8");
    // Split right in the middle of the 3-byte UTF-8 character '篝' and the 4-byte emoji '🔥'.
    const splitA = raw.indexOf(Buffer.from("篝", "utf8")) + 1;
    const splitB = raw.indexOf(Buffer.from("🔥", "utf8")) + 2;
    const parts: Uint8Array[] = [
      raw.subarray(0, splitA),
      raw.subarray(splitA, splitB),
      raw.subarray(splitB),
    ];
    const req: ApiRequest = {
      url: "/",
      method: "POST",
      headers: {},
      [Symbol.asyncIterator]: () => {
        let index = 0;
        return {
          next: async () =>
            index < parts.length
              ? { value: parts[index++]!, done: false }
              : { value: new Uint8Array(), done: true },
        };
      },
    };
    await expect(readJsonBody(req)).resolves.toEqual({ label: "篝火🔥测试", count: 2 });
  });
});
