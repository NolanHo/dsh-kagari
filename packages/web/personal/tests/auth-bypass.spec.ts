/**
 * Tests for `src/auth-bypass.js`: registering a perimeter-trust owner Peer
 * through `connection.authentication` and withdrawing it on Cordis disposal.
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

interface FakePeer {
  readonly id: string;
  readonly principal: { readonly kind: string };
  readonly interactions: string;
}

interface FakeAuthProvider {
  authenticate(request?: unknown): FakePeer | undefined;
}

function createFakeConnectionStack() {
  const createdPeers: FakePeer[] = [];
  const providers: FakeAuthProvider[] = [];

  const connection = {
    createPeer(options: {
      readonly principal: { readonly kind: string };
      readonly interactions?: string;
    }): FakePeer {
      const peer: FakePeer = {
        id: `peer-${createdPeers.length + 1}`,
        principal: options.principal,
        interactions: options.interactions ?? "answer",
      };
      createdPeers.push(peer);
      return peer;
    },
  };

  const authentication = {
    register(provider: FakeAuthProvider): () => void {
      providers.push(provider);
      return () => {
        const index = providers.indexOf(provider);
        if (index >= 0) providers.splice(index, 1);
      };
    },
    authenticate(request?: unknown): { peer: FakePeer } | { rejection: 401 } {
      for (const provider of providers) {
        const peer = provider.authenticate(request);
        if (peer !== undefined) return { peer };
      }
      return { rejection: 401 };
    },
  };

  return { connection, authentication, createdPeers, providers };
}

describe("dsh-web-personal/auth-bypass", () => {
  it("declares the web-auth-bypass identity and ConnectionAuthentication injections", () => {
    expect(authBypass.name).toBe("web-auth-bypass");
    expect(authBypass.inject).toEqual(["connection", "connection.authentication"]);
  });

  it("creates an owner peer with interactions='answer' and admits requests through connection.authentication", async () => {
    const root = new Context();
    const { connection, authentication, createdPeers, providers } = createFakeConnectionStack();
    root.provide("connection" as never, connection);
    root.provide("connection.authentication" as never, authentication);

    const scope = root.plugin(authBypass);
    await Promise.resolve();

    expect(createdPeers).toHaveLength(1);
    expect(createdPeers[0]).toMatchObject({
      principal: { kind: "owner" },
      interactions: "answer",
    });
    expect(providers).toHaveLength(1);
    expect(authentication.authenticate({ headers: { host: "127.0.0.1:3080" } })).toEqual({
      peer: createdPeers[0],
    });

    await scope.dispose();
  });

  it("withdraws the authentication provider on disposal", async () => {
    const root = new Context();
    const { connection, authentication, providers } = createFakeConnectionStack();
    root.provide("connection" as never, connection);
    root.provide("connection.authentication" as never, authentication);

    const scope = root.plugin(authBypass);
    await Promise.resolve();
    expect(providers).toHaveLength(1);
    expect("peer" in authentication.authenticate({})).toBe(true);

    await scope.dispose();

    expect(providers).toHaveLength(0);
    expect(authentication.authenticate({})).toEqual({ rejection: 401 });
  });
});
