import { describe, expect, it } from "vitest";
import {
  apply,
  inject,
  name,
  type WebSearchContext,
  type WebSearchProviderLike,
  type WebSearchResult,
  type WebSearchSource,
} from "../src/tool/index.ts";

function source(url: string, title = url): WebSearchSource {
  return { url, title, snippet: `${title} snippet` };
}

function provider(id: string): WebSearchProviderLike {
  return {
    id,
    available: () => true,
    async search(request) {
      return {
        content: `answer ${request.query}`,
        sources: [source(`https://${id}.example/${request.query}`, id)],
        truncated: false,
      };
    },
  };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

interface RegisteredWebSearchTool {
  readonly name: string;
  readonly host?: string;
  readonly timeoutMs?: number;
  readonly guidance?: {
    readonly section?: string;
    readonly order: string;
    readonly text: string | ((available: readonly string[]) => string);
    readonly retirement?: string;
  };
  readonly parameters: {
    readonly required?: readonly string[];
    readonly properties: Record<
      string,
      { readonly type?: string; readonly [key: string]: unknown }
    >;
  };
  readonly output: {
    readonly schema: {
      readonly required?: readonly string[];
      readonly properties: {
        readonly sources: {
          readonly items: {
            readonly required?: readonly string[];
            readonly properties: { readonly url: Record<string, unknown> };
          };
        };
        readonly truncated: Record<string, unknown>;
      };
    };
    readonly render: (
      args: Record<string, unknown>,
      value: WebSearchResult,
    ) => readonly { text: string }[];
  };
  execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<WebSearchResult>;
}

function harness(
  options: { providers?: Map<string, WebSearchProviderLike>; maxResults?: number } = {},
) {
  const calls: {
    kind: string;
    request: { query: string; maxResults: number; llmProvider?: string };
    query: string;
    signal?: AbortSignal;
  }[] = [];
  const providers =
    options.providers ??
    new Map([
      ["alpha", provider("alpha")],
      ["beta", provider("beta")],
    ]);
  const registered: RegisteredWebSearchTool[] = [];
  const web: {
    searchProviders?: Map<string, WebSearchProviderLike>;
    listProviders(): { search: { id: string }[]; fetch: never[] };
    search(
      request: { query: string; maxResults: number; llmProvider?: string },
      sig?: AbortSignal,
    ): Promise<WebSearchResult>;
  } = {
    searchProviders: providers,
    listProviders() {
      return {
        search: [...providers.values()].map((entry) => ({ id: entry.id ?? "" })),
        fetch: [],
      };
    },
    async search(request, sig) {
      calls.push({ kind: "default", request, query: request.query, signal: sig });
      return { sources: [source("https://default.example/1", "Default")], truncated: false };
    },
  };
  const ctx: WebSearchContext = {
    tools: {
      register(definition) {
        registered.push(definition as unknown as RegisteredWebSearchTool);
        return () => {};
      },
    },
    web,
  };
  apply(ctx, {
    maxResults: options.maxResults ?? 10,
    maxQueries: 10,
    summaryMaxChars: 80,
    timeoutMs: 1_000,
  });
  const tool = registered.find((entry) => entry.name === "web_search");
  if (tool === undefined) throw new Error("web_search tool was not registered");
  return {
    ctx,
    web,
    calls,
    providers,
    registered,
    tool,
  };
}

describe("dsh-web-search/tool", () => {
  it("registers one channel-aware web_search tool with ToolDefinition.guidance", () => {
    const { tool } = harness();
    expect(name).toBe("kagari-web-search");
    expect(inject).toEqual(["tools", "web"]);
    expect(tool.name).toBe("web_search");
    expect(tool.host).toBe("independent");
    expect(tool.parameters.required).toEqual(["queries"]);
    expect("required" in (tool.parameters.properties.queries ?? {})).toBe(false);
    expect(tool.output.schema.required).toEqual(["sources", "truncated"]);
    expect("required" in tool.output.schema.properties.sources).toBe(false);
    expect(tool.output.schema.properties.sources.items.required).toEqual(["url"]);
    expect("required" in tool.output.schema.properties.sources.items.properties.url).toBe(false);
    expect("required" in tool.output.schema.properties.truncated).toBe(false);
    expect(tool.parameters.properties.channels).toBeDefined();
    expect(tool.parameters.properties.channels?.type).toBe("array");
    expect(tool.timeoutMs).toBe(1_000);
    expect(tool.guidance?.section).toBe("tool:web_search");
    expect(tool.guidance?.order).toBe("TOOL_WEB_SEARCH");
    expect(tool.guidance?.retirement).toBe(
      "The web_search tool is no longer available. Its guidance no longer applies.",
    );
  });

  it("omitting channels keeps the configured default path", async () => {
    const { tool, calls } = harness();
    const result = await tool.execute({ queries: ["one"] }, { signal: signal() });
    expect(calls.length).toBe(1);
    expect(calls[0]?.kind).toBe("default");
    expect("llmProvider" in (calls[0]?.request ?? {})).toBe(false);
    expect(result.sources.map((entry) => entry.url)).toEqual(["https://default.example/1"]);
  });

  it("forwards llmProvider from session requestContext on default path", async () => {
    const { tool, calls } = harness();
    await tool.execute(
      { queries: ["one"] },
      {
        signal: signal(),
        agent: {
          id: "agent-1",
          session: {
            requestContext: () => ({ provider: "deepseek-official" }),
          },
        },
      },
    );
    expect(calls.length).toBe(1);
    expect(calls[0]?.request.llmProvider).toBe("deepseek-official");

    // Blank provider strings are omitted rather than forwarded.
    await tool.execute(
      { queries: ["two"] },
      {
        signal: signal(),
        agent: {
          id: "agent-1",
          session: {
            requestContext: () => ({ provider: "   " }),
          },
        },
      },
    );
    expect(calls.length).toBe(2);
    expect("llmProvider" in (calls[1]?.request ?? {})).toBe(false);
  });

  it("names channels call their registered providers directly", async () => {
    const { tool, calls } = harness();
    const result = await tool.execute(
      { queries: ["one"], channels: ["alpha", "beta"] },
      { signal: signal() },
    );
    expect(calls.length).toBe(0);
    expect(result.sources.map((entry) => entry.url)).toEqual([
      "https://alpha.example/one",
      "https://beta.example/one",
    ]);
  });

  it("treats empty channels array as the configured default path", async () => {
    const { tool, calls } = harness();
    const result = await tool.execute({ queries: ["one"], channels: [] }, { signal: signal() });
    expect(calls.length).toBe(1);
    expect(calls[0]?.kind).toBe("default");
    expect(result.sources.map((entry) => entry.url)).toEqual(["https://default.example/1"]);
  });

  it("rejects unknown and invalid channel lists", async () => {
    const { tool } = harness();
    await expect(
      tool.execute({ queries: ["one"], channels: ["missing"] }, { signal: signal() }),
    ).rejects.toThrow(/unknown search channel "missing"/);
    await expect(
      tool.execute({ queries: ["one"], channels: "alpha" }, { signal: signal() }),
    ).rejects.toThrow(/channels must be an array of provider ids/);
  });

  it("merges multiple queries per channel under the result cap", async () => {
    const { tool } = harness({ maxResults: 1 });
    const result = await tool.execute(
      { queries: ["one", "two"], channels: ["alpha"] },
      { signal: signal() },
    );
    expect(result.sources.length).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.content).toMatch(/### one \[alpha\]/);
    expect(result.content).toMatch(/### two \[alpha\]/);
  });

  it("degrades gracefully on partial channel failure without aborting healthy siblings", async () => {
    let healthySignal: AbortSignal | undefined;
    const providers = new Map<string, WebSearchProviderLike>([
      [
        "healthy",
        {
          id: "healthy",
          available: () => true,
          async search(request, sig) {
            healthySignal = sig;
            await new Promise((resolve) => setTimeout(resolve, 25));
            expect(sig?.aborted).toBe(false);
            return {
              content: `ok ${request.query}`,
              sources: [source(`https://healthy.example/${request.query}`, "Healthy")],
              truncated: false,
            };
          },
        },
      ],
      [
        "flaky",
        {
          id: "flaky",
          available: () => true,
          async search() {
            throw new Error("HTTP 429 rate limited");
          },
        },
      ],
    ]);

    const { tool } = harness({ providers });
    const callerController = new AbortController();
    const result = await tool.execute(
      { queries: ["topic"], channels: ["flaky", "healthy"] },
      { signal: callerController.signal },
    );

    expect(healthySignal).toBe(callerController.signal);
    expect(healthySignal?.aborted).toBe(false);
    expect(result.sources.map((entry) => entry.url)).toEqual(["https://healthy.example/topic"]);
    expect(Object.keys(result).sort()).toEqual(["content", "sources", "truncated"]);
    expect(result.content).toMatch(/### topic \[healthy\]/);
    expect(result.content).toMatch(/Partial search warning/);
    expect(result.content).toMatch(/topic \[flaky\]: HTTP 429 rate limited/);

    const rendered = tool.output.render({}, result)[0]?.text ?? "";
    expect(rendered).toMatch(/Partial search warning/);
    expect(rendered).toMatch(/https:\/\/healthy\.example\/topic/);
  });

  it("aggregates all failure reasons when every multi-channel search fails", async () => {
    const providers = new Map<string, WebSearchProviderLike>([
      [
        "one",
        {
          id: "one",
          available: () => true,
          async search() {
            throw new Error("one timed out");
          },
        },
      ],
      [
        "two",
        {
          id: "two",
          available: () => true,
          async search() {
            throw new Error("two 503 unavailable");
          },
        },
      ],
    ]);
    const { tool } = harness({ providers });
    await expect(
      tool.execute({ queries: ["q"], channels: ["one", "two"] }, { signal: signal() }),
    ).rejects.toThrow(
      /All web searches failed[\s\S]*q \[one\]: one timed out[\s\S]*q \[two\]: two 503 unavailable/,
    );
  });

  it("preserves the direct error when a single search request fails", async () => {
    const singleError = new Error("exact single failure");
    const providers = new Map<string, WebSearchProviderLike>([
      [
        "only",
        {
          id: "only",
          available: () => true,
          async search() {
            throw singleError;
          },
        },
      ],
    ]);
    const { tool } = harness({ providers });
    await expect(
      tool.execute({ queries: ["q"], channels: ["only"] }, { signal: signal() }),
    ).rejects.toBe(singleError);
  });

  it("throws the abort error when the caller signal aborts", async () => {
    const { tool: preAbortedTool, calls } = harness();
    const customReason = new Error("user cancelled");
    await expect(
      preAbortedTool.execute({ queries: ["q"] }, { signal: AbortSignal.abort(customReason) }),
    ).rejects.toBe(customReason);
    expect(calls.length).toBe(0);

    const callerController = new AbortController();
    const providers = new Map<string, WebSearchProviderLike>([
      [
        "fast",
        {
          id: "fast",
          available: () => true,
          async search(request) {
            return {
              sources: [source(`https://fast.example/${request.query}`, "Fast")],
              truncated: false,
            };
          },
        },
      ],
      [
        "slow",
        {
          id: "slow",
          available: () => true,
          async search(_request, sig) {
            return await new Promise((_resolve, reject) => {
              sig?.addEventListener("abort", () => reject(sig.reason), { once: true });
            });
          },
        },
      ],
    ]);
    const { tool } = harness({ providers });
    const pending = tool.execute(
      { queries: ["q"], channels: ["fast", "slow"] },
      { signal: callerController.signal },
    );
    callerController.abort(new Error("caller aborted mid-flight"));
    await expect(pending).rejects.toThrow(/caller aborted mid-flight/);
  });

  it("computes available channels dynamically in ToolDefinition.guidance", () => {
    let betaAvailable = false;
    const providers = new Map<string, WebSearchProviderLike>([
      ["alpha", provider("alpha")],
      [
        "beta",
        {
          ...provider("beta"),
          available: () => betaAvailable,
        },
      ],
    ]);
    const { tool, providers: registry, web } = harness({ providers });
    const renderGuidance = tool.guidance?.text;
    if (typeof renderGuidance !== "function") {
      throw new Error("expected dynamic guidance.text function");
    }

    const prompt1 = renderGuidance(["web_search"]);
    expect(prompt1).toMatch(/\(alpha\)/);
    expect(prompt1).not.toMatch(/beta/);

    // Toggling availability and registering a late provider are reflected dynamically.
    betaAvailable = true;
    registry.set("gamma", provider("gamma"));
    const prompt2 = renderGuidance(["web_search"]);
    expect(prompt2).toMatch(/\(alpha, beta, gamma\)/);

    // Falls back to listProviders() when searchProviders map is absent.
    web.searchProviders = undefined;
    const prompt3 = renderGuidance(["web_search"]);
    expect(prompt3).toMatch(/\(alpha, beta, gamma\)/);
  });

  it("fails when the registered provider map is unavailable", async () => {
    const { tool, web } = harness();
    web.searchProviders = undefined;
    await expect(
      tool.execute({ queries: ["one"], channels: ["alpha"] }, { signal: signal() }),
    ).rejects.toThrow(/registered search-provider map is unavailable/);
  });
});
