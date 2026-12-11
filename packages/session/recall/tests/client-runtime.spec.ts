/**
 * Executes the built client bundle's factory and calls its plugin `apply`
 * against structural doubles of the client services. This pins the two
 * hard rules for an external client plugin: apply never throws, and the
 * view binding degrades to an empty window/action when the Session binding
 * is absent. Runs only when `lib/` exists.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type {
  RecallEventSource,
  RecallInjected,
  RecallLocaleService,
  RecallSlotsService,
} from "../src/client/shell.ts";

const CLIENT_PATH = fileURLToPath(new URL("../lib/client.js", import.meta.url));
const BUILT = existsSync(CLIENT_PATH);

/** Minimal context the client plugin body touches. */
interface ApplyContext {
  effect(execute: () => unknown, label?: string): void;
  locale: RecallLocaleService;
  slots: RecallSlotsService;
  sessions: {
    binding(
      sessionId: string,
    ): { session: { loadOlder(): Promise<void> }; eventSource: RecallEventSource } | undefined;
  };
}

/** The exports one client bundle factory must produce. */
interface ClientPlugin {
  apply(ctx: ApplyContext): void;
  inject: readonly string[];
}

/**
 * Narrow the factory result without a blind assertion.
 * @param value - factory exports.
 * @returns whether the exports carry the plugin entry points.
 */
function isClientPlugin(value: unknown): value is ClientPlugin {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate["apply"] === "function" && Array.isArray(candidate["inject"]);
}

/** Runtime doubles for the three platform modules the bundle requests. */
function platformInternals(): Record<string, unknown> {
  class Component {
    state: unknown = {};
    setState(): void {}
  }
  return {
    react: {
      Component,
      useEffect: () => {},
      useMemo: (factory: () => unknown) => factory(),
      useState: (initial: unknown) => [initial, () => {}],
      memo: (component: unknown) => component,
    },
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null, Fragment: "Fragment" },
    "@deepseek-ai/dsh-client-ui-primitives": { MarkdownText: () => null },
    "@deepseek-ai/dsh-client-ui-primitives/client": { MarkdownText: () => null },
  };
}

/**
 * Evaluate lib/client.js in a bare VM with a capturing loader.
 * @returns the factory exports.
 */
function loadClientPlugin(): ClientPlugin {
  let registration:
    | { id: string; factory: (require: (spec: string) => unknown) => unknown }
    | undefined;
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load: (value: typeof registration): void => {
          registration = value;
        },
      },
    },
  };
  vm.runInNewContext(readFileSync(CLIENT_PATH, "utf8"), sandbox, { filename: CLIENT_PATH });
  if (registration === undefined)
    throw new Error("bundle did not call window.__ModuleLoader__.load");
  const internals = platformInternals();
  const exports = registration.factory((specifier: string) => {
    if (!(specifier in internals)) throw new Error(`unexpected external ${specifier}`);
    return internals[specifier];
  });
  if (!isClientPlugin(exports)) throw new Error("client bundle exports no apply/inject");
  return exports;
}

describe.skipIf(!BUILT)("built client plugin runtime", () => {
  it("applies against the client services and registers the Analysis tab", async () => {
    const plugin = loadClientPlugin();
    const calls: {
      dictionaryNamespace?: string;
      dictionaryLocales: string[];
      slotKey?: string;
      entry?: { id: string; order: number; label(): string };
      injected?: RecallInjected;
      olderCalls: number;
      effectLabels: string[];
    } = { dictionaryLocales: [], olderCalls: 0, effectLabels: [] };
    const window = { entries: [], hasMore: true, revision: 3 };
    const source: RecallEventSource = {
      getSnapshot: () => window,
      subscribe: () => () => {},
    };
    const binding = {
      session: {
        loadOlder: async (): Promise<void> => {
          calls.olderCalls += 1;
        },
      },
      eventSource: source,
    };
    const ctx: ApplyContext = {
      effect: (execute, label) => {
        calls.effectLabels.push(label ?? "");
        execute();
      },
      locale: {
        register: (namespace, dictionaries) => {
          calls.dictionaryNamespace = namespace;
          calls.dictionaryLocales = Object.keys(dictionaries);
          return () => {};
        },
        bind: (namespace) => (key) => `${namespace}:${key}`,
      },
      sessions: { binding: (sessionId) => (sessionId === "session-1" ? binding : undefined) },
      slots: {
        inject: (name, install) => {
          calls.slotKey = name;
          install();
        },
        register: (entry) => {
          calls.entry = { id: entry.id, order: entry.order, label: entry.label };
          calls.injected = entry.inject("session-1");
          return () => {};
        },
      },
    };

    expect(() => {
      plugin.apply(ctx);
    }).not.toThrow();
    expect(plugin.inject).toEqual(["slots", "sessions", "locale"]);
    expect(calls.dictionaryNamespace).toBe("recall");
    expect(calls.dictionaryLocales.sort()).toEqual(["en", "zh"]);
    expect(calls.slotKey).toBe("conversation.view");
    expect(calls.entry?.id).toBe("recall");
    expect(calls.entry?.order).toBeGreaterThan(10);
    expect(calls.entry?.label()).toBe("recall:viewRecall");
    const injected = calls.injected;
    if (injected === undefined) throw new Error("inject returned no view face");
    expect(injected.hooks.recall.getSnapshot()).toBe(window);
    await injected.loadOlder();
    expect(calls.olderCalls).toBe(1);
  });

  it("degrades to an empty window and a quiet action when the binding is absent", async () => {
    const plugin = loadClientPlugin();
    let injected: RecallInjected | undefined;
    const ctx: ApplyContext = {
      effect: () => {},
      locale: {
        register: () => () => {},
        bind: (namespace) => (key) => `${namespace}:${key}`,
      },
      sessions: { binding: () => undefined },
      slots: {
        inject: (_name, install) => {
          install();
        },
        register: (entry) => {
          injected = entry.inject("missing-session");
          return () => {};
        },
      },
    };

    plugin.apply(ctx);
    if (injected === undefined) throw new Error("inject returned no view face");
    expect(injected.hooks.recall.getSnapshot()).toEqual({
      entries: [],
      hasMore: false,
      revision: 0,
    });
    await expect(injected.loadOlder()).resolves.toBeUndefined();
  });

  it("degrades to an empty window when the sessions service throws", async () => {
    const plugin = loadClientPlugin();
    let injected: RecallInjected | undefined;
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ctx: ApplyContext = {
        effect: () => {},
        locale: {
          register: () => () => {},
          bind: (namespace) => (key) => `${namespace}:${key}`,
        },
        sessions: {
          binding: () => {
            throw new Error("binding boom");
          },
        },
        slots: {
          inject: (_name, install) => {
            install();
          },
          register: (entry) => {
            injected = entry.inject("session-1");
            return () => {};
          },
        },
      };

      expect(() => {
        plugin.apply(ctx);
      }).not.toThrow();
      if (injected === undefined) throw new Error("inject returned no view face");
      expect(injected.hooks.recall.getSnapshot()).toEqual({
        entries: [],
        hasMore: false,
        revision: 0,
      });
      const unsubscribe = injected.hooks.recall.subscribe(() => {});
      expect(typeof unsubscribe).toBe("function");
      expect(() => {
        unsubscribe();
      }).not.toThrow();
      await expect(injected.loadOlder()).resolves.toBeUndefined();
    } finally {
      warnings.mockRestore();
    }
  });

  it("survives a throwing event window and a rejected loadOlder", async () => {
    const plugin = loadClientPlugin();
    let injected: RecallInjected | undefined;
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const binding = {
        session: {
          loadOlder: async (): Promise<void> => {
            throw new Error("page boom");
          },
        },
        eventSource: {
          getSnapshot: (): never => {
            throw new Error("snapshot boom");
          },
          subscribe: (): never => {
            throw new Error("subscribe boom");
          },
        },
      };
      const ctx: ApplyContext = {
        effect: () => {},
        locale: {
          register: () => () => {},
          bind: (namespace) => (key) => `${namespace}:${key}`,
        },
        sessions: { binding: () => binding },
        slots: {
          inject: (_name, install) => {
            install();
          },
          register: (entry) => {
            injected = entry.inject("session-1");
            return () => {};
          },
        },
      };

      expect(() => {
        plugin.apply(ctx);
      }).not.toThrow();
      if (injected === undefined) throw new Error("inject returned no view face");
      expect(injected.hooks.recall.getSnapshot()).toEqual({
        entries: [],
        hasMore: false,
        revision: 0,
      });
      const unsubscribe = injected.hooks.recall.subscribe(() => {});
      expect(typeof unsubscribe).toBe("function");
      expect(() => {
        unsubscribe();
      }).not.toThrow();
      // A rejected page load must resolve: the view calls this through
      // `.finally`, which would otherwise surface an unhandled rejection.
      await expect(injected.loadOlder()).resolves.toBeUndefined();
    } finally {
      warnings.mockRestore();
    }
  });

  it("falls back to the static tab label when translation throws", () => {
    const plugin = loadClientPlugin();
    let label: (() => string) | undefined;
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ctx: ApplyContext = {
        effect: () => {},
        locale: {
          register: () => () => {},
          bind: () => () => {
            throw new Error("translate boom");
          },
        },
        sessions: { binding: () => undefined },
        slots: {
          inject: (_name, install) => {
            install();
          },
          register: (entry) => {
            label = entry.label;
            return () => {};
          },
        },
      };

      expect(() => {
        plugin.apply(ctx);
      }).not.toThrow();
      expect(label?.()).toBe("Analysis");
    } finally {
      warnings.mockRestore();
    }
  });

  it("never throws from apply when the client services are absent", () => {
    const plugin = loadClientPlugin();
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => {
        plugin.apply({} as ApplyContext);
      }).not.toThrow();
    } finally {
      reported.mockRestore();
    }
  });
});
