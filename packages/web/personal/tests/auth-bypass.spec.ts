/**
 * Tests for `src/auth-bypass.js`: turning 401 token rejections into the owner
 * browser peer while preserving Host/Origin 403 rejections and restoring the
 * original connection methods on Cordis disposal.
 */
import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vitest";
// @ts-expect-error auth-bypass is a plain ESM module shipped without .d.ts
import * as authBypassModule from "../src/auth-bypass.js";

const authBypass = authBypassModule as {
  readonly name: string;
  readonly inject: readonly string[];
  apply(ctx: Context): void;
};

interface FakeRequest {
  host: string;
  origin?: string;
  cookie?: string;
}

interface FakeConnection {
  browserPeer: { id: string; role: string };
  admit(request: FakeRequest): { peer: { id: string; role: string } } | { rejection: number };
  authorizeIndex(): boolean;
  authenticatedUrl(baseUrl: string): string;
}

function createFakeConnection(): FakeConnection {
  const browserPeer = { id: "owner-browser", role: "owner" };
  return {
    browserPeer,
    admit(request) {
      if (request.host !== "127.0.0.1:3080") return { rejection: 403 };
      if (request.origin === "https://evil.example") return { rejection: 403 };
      if (request.cookie !== "dsh=valid") return { rejection: 401 };
      return { peer: browserPeer };
    },
    authorizeIndex() {
      return false;
    },
    authenticatedUrl(baseUrl) {
      return `${baseUrl}?token=secret`;
    },
  };
}

describe("dsh-web-personal/auth-bypass", () => {
  it("admits trusted Host/Origin requests when token auth returns 401, while keeping 403 rejections", async () => {
    const root = new Context();
    const connection = createFakeConnection();
    root.provide("connection" as never, connection);

    const scope = root.plugin(authBypass);
    await Promise.resolve();

    // Missing token on trusted host/origin -> bypassed to browserPeer.
    expect(connection.admit({ host: "127.0.0.1:3080" })).toEqual({
      peer: connection.browserPeer,
    });
    // Already authenticated request -> still passes.
    expect(connection.admit({ host: "127.0.0.1:3080", cookie: "dsh=valid" })).toEqual({
      peer: connection.browserPeer,
    });
    // Untrusted Host -> still rejected with 403.
    expect(connection.admit({ host: "evil.example" })).toEqual({ rejection: 403 });
    // Cross-site Origin -> still rejected with 403.
    expect(connection.admit({ host: "127.0.0.1:3080", origin: "https://evil.example" })).toEqual({
      rejection: 403,
    });

    expect(connection.authorizeIndex()).toBe(true);
    expect(connection.authenticatedUrl("https://dsh.example")).toBe("https://dsh.example");

    await scope.dispose();
  });

  it("restores original connection methods on disposal", async () => {
    const root = new Context();
    const connection = createFakeConnection();
    root.provide("connection" as never, connection);

    const scope = root.plugin(authBypass);
    await Promise.resolve();
    expect(connection.admit({ host: "127.0.0.1:3080" })).toEqual({
      peer: connection.browserPeer,
    });

    await scope.dispose();

    expect(connection.admit({ host: "127.0.0.1:3080" })).toEqual({ rejection: 401 });
    expect(connection.authorizeIndex()).toBe(false);
    expect(connection.authenticatedUrl("https://dsh.example")).toBe(
      "https://dsh.example?token=secret",
    );
  });

  it("is a no-op when connection service is absent", () => {
    const cleanups: Array<() => void> = [];
    const ctx = {
      get: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        const res = fn();
        if (typeof res === "function") cleanups.push(res);
      },
    };
    expect(() => authBypass.apply(ctx as unknown as Context)).not.toThrow();
    expect(cleanups).toHaveLength(0);
  });
});
