/**
 * Lifecycle and localization invariants for dsh-hub:
 * - disposing before `storageDomain.open()` resolves closes the handle instead of leaking it;
 * - disposing `dsh-hub.routes` unregisters the prefix route and closes active SSE streams;
 * - bilingual dictionaries stay aligned and interpolate parameters cleanly.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vitest";
import { attentionLabel } from "../src/client/attention.ts";
import { en, formatHubMessage, zh } from "../src/client/i18n.ts";
import { apply } from "../src/index.ts";
import { API_PREFIX } from "../src/routes.ts";
import { fakeRequest, fakeResponse, memoryDomain } from "./helpers.ts";

describe("dsh-hub lifecycle", () => {
  it("closes the storage domain if disposed before storageDomain.open resolves", async () => {
    let closed = 0;
    let resolveOpen: ((handle: ReturnType<typeof memoryDomain>) => void) | undefined;
    const rawDomain = memoryDomain();
    const trackedDomain = {
      table: rawDomain.table.bind(rawDomain),
      close: async () => {
        closed += 1;
        await rawDomain.close();
      },
    };

    const root = new Context();
    root.provide("storageDomain" as never, {
      open: () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    });

    const scope = root.plugin({ name: "dsh-hub", apply });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolveOpen).toBeDefined();

    await scope.dispose();
    resolveOpen!(trackedDomain);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(closed).toBe(1);
  });

  it("closes active SSE streams and unregisters routes when dsh-hub disposes", async () => {
    const registered: Array<{
      path: string;
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    }> = [];
    const root = new Context();
    root.provide("storageDomain" as never, {
      open: async () => memoryDomain(),
    });
    root.provide("webServer" as never, {
      register(entry: {
        kind: "prefix";
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
      }) {
        registered.push(entry);
        return () => {
          const idx = registered.indexOf(entry);
          if (idx >= 0) registered.splice(idx, 1);
        };
      },
    });
    root.provide("connection" as never, {
      requestRejection: () => undefined,
    });

    const scope = root.plugin({ name: "dsh-hub", apply });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(registered).toHaveLength(1);

    const { response, log } = fakeResponse();
    await registered[0]!.handler(
      fakeRequest({ url: `${API_PREFIX}/stream`, headers: { host: "127.0.0.1:3097" } }),
      response,
    );
    expect(log.status).toBe(200);
    expect(log.ended).toBe(false);

    await scope.dispose();

    expect(registered).toHaveLength(0);
    expect(log.ended).toBe(true);
  });
});

describe("dsh-hub client i18n", () => {
  it("keeps zh and en keys identical and formats placeholders", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    expect(formatHubMessage("zh", "pendingBadge", { count: 3 })).toBe("3 条待处理");
    expect(formatHubMessage("en", "pendingBadge", { count: 3 })).toBe("3 pending");
    expect(attentionLabel("approval", (key, params) => formatHubMessage("en", key, params))).toBe(
      "Waiting for approval",
    );
  });
});
