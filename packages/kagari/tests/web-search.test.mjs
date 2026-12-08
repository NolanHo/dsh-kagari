import assert from "node:assert/strict";
import test from "node:test";
import { apply, inject, name } from "../lib/plugins/web-search/index.js";

function source(url, title = url) {
  return { url, title, snippet: `${title} snippet` };
}

function provider(id) {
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

function signal() {
  return new AbortController().signal;
}

function harness(options = {}) {
  const calls = [];
  const providers =
    options.providers ??
    new Map([
      ["alpha", provider("alpha")],
      ["beta", provider("beta")],
    ]);
  const registered = [];
  const sections = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
      get(toolName) {
        return registered.some((definition) => definition.name === toolName) ? {} : undefined;
      },
    },
    systemPrompt: {
      getSectionOrder() {
        return 1;
      },
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
    web: {
      searchProviders: providers,
      listProviders() {
        return { search: [...providers.values()].map((entry) => ({ id: entry.id })), fetch: [] };
      },
      async search(request, sig) {
        calls.push({ kind: "default", request, query: request.query, signal: sig });
        return { sources: [source("https://default.example/1", "Default")], truncated: false };
      },
    },
  };
  apply(ctx, {
    maxResults: options.maxResults ?? 10,
    maxQueries: 10,
    summaryMaxChars: 80,
    timeoutMs: 1_000,
  });
  return {
    ctx,
    calls,
    providers,
    registered,
    sections,
    tool: registered.find((entry) => entry.name === "web_search"),
  };
}

test("registers one channel-aware web_search tool and prompt section", () => {
  const { tool, sections } = harness();
  assert.equal(name, "kagari-web-search");
  assert.deepEqual(inject, ["tools", "web", "systemPrompt"]);
  assert.equal(tool.name, "web_search");
  assert.deepEqual(tool.parameters.required, ["queries"]);
  assert.equal("required" in tool.parameters.properties.queries, false);
  assert.deepEqual(tool.output.schema.required, ["sources", "truncated"]);
  assert.equal("required" in tool.output.schema.properties.sources, false);
  assert.deepEqual(tool.output.schema.properties.sources.items.required, ["url"]);
  assert.equal("required" in tool.output.schema.properties.sources.items.properties.url, false);
  assert.equal("required" in tool.output.schema.properties.truncated, false);
  assert.ok(tool.parameters.properties.channels);
  assert.equal(tool.parameters.properties.channels.type, "array");
  assert.equal(tool.timeoutMs, 1_000);
  assert.equal(sections[0].name, "tool:web_search");
});

test("omitting channels keeps the configured default path", async () => {
  const { tool, calls } = harness();
  const result = await tool.execute({ queries: ["one"] }, { signal: signal() });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "default");
  assert.equal("llmProvider" in calls[0].request, false);
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://default.example/1"],
  );
});

test("forwards llmProvider from session requestContext on default path", async () => {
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
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.llmProvider, "deepseek-official");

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
  assert.equal(calls.length, 2);
  assert.equal("llmProvider" in calls[1].request, false);
});

test("names channels call their registered providers directly", async () => {
  const { tool, calls } = harness();
  const result = await tool.execute(
    { queries: ["one"], channels: ["alpha", "beta"] },
    { signal: signal() },
  );
  assert.equal(calls.length, 0, "the default ctx.web.search path is not used");
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://alpha.example/one", "https://beta.example/one"],
  );
});

test("treats empty channels array as the configured default path", async () => {
  const { tool, calls } = harness();
  const result = await tool.execute({ queries: ["one"], channels: [] }, { signal: signal() });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "default");
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://default.example/1"],
  );
});

test("rejects unknown and invalid channel lists", async () => {
  const { tool } = harness();
  await assert.rejects(
    () => tool.execute({ queries: ["one"], channels: ["missing"] }, { signal: signal() }),
    /unknown search channel "missing"/,
  );
  await assert.rejects(
    () => tool.execute({ queries: ["one"], channels: "alpha" }, { signal: signal() }),
    /channels must be an array of provider ids/,
  );
});

test("merges multiple queries per channel under the result cap", async () => {
  const { tool } = harness({ maxResults: 1 });
  const result = await tool.execute(
    { queries: ["one", "two"], channels: ["alpha"] },
    { signal: signal() },
  );
  assert.equal(result.sources.length, 1);
  assert.equal(result.truncated, true);
  assert.match(result.content, /### one \[alpha\]/);
  assert.match(result.content, /### two \[alpha\]/);
});

test("degrades gracefully on partial channel failure without aborting healthy siblings", async () => {
  let healthySignal;
  const providers = new Map([
    [
      "healthy",
      {
        id: "healthy",
        available: () => true,
        async search(request, sig) {
          healthySignal = sig;
          await new Promise((resolve) => setTimeout(resolve, 25));
          assert.equal(sig.aborted, false, "healthy sibling must not be aborted by failing peer");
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

  assert.equal(healthySignal, callerController.signal);
  assert.equal(healthySignal.aborted, false);
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://healthy.example/topic"],
  );
  assert.deepEqual(Object.keys(result).sort(), ["content", "sources", "truncated"]);
  assert.match(result.content, /### topic \[healthy\]/);
  assert.match(result.content, /Partial search warning/);
  assert.match(result.content, /topic \[flaky\]: HTTP 429 rate limited/);

  const rendered = tool.output.render({}, result)[0].text;
  assert.match(rendered, /Partial search warning/);
  assert.match(rendered, /https:\/\/healthy\.example\/topic/);
});

test("aggregates all failure reasons when every multi-channel search fails", async () => {
  const providers = new Map([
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
  await assert.rejects(
    () => tool.execute({ queries: ["q"], channels: ["one", "two"] }, { signal: signal() }),
    (error) => {
      assert.match(error.message, /All web searches failed/);
      assert.match(error.message, /q \[one\]: one timed out/);
      assert.match(error.message, /q \[two\]: two 503 unavailable/);
      return true;
    },
  );
});

test("preserves the direct error when a single search request fails", async () => {
  const singleError = new Error("exact single failure");
  const providers = new Map([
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
  await assert.rejects(
    () => tool.execute({ queries: ["q"], channels: ["only"] }, { signal: signal() }),
    (error) => error === singleError,
  );
});

test("throws the abort error when the caller signal aborts", async () => {
  const { tool: preAbortedTool, calls } = harness();
  const customReason = new Error("user cancelled");
  await assert.rejects(
    () => preAbortedTool.execute({ queries: ["q"] }, { signal: AbortSignal.abort(customReason) }),
    (error) => error === customReason,
  );
  assert.equal(calls.length, 0);

  const callerController = new AbortController();
  const providers = new Map([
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
            sig.addEventListener("abort", () => reject(sig.reason), { once: true });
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
  await assert.rejects(() => pending, /caller aborted mid-flight/);
});

test("computes available channels dynamically in systemPrompt", () => {
  let betaAvailable = false;
  const providers = new Map([
    ["alpha", provider("alpha")],
    [
      "beta",
      {
        ...provider("beta"),
        available: () => betaAvailable,
      },
    ],
  ]);
  const { sections, providers: registry, ctx } = harness({ providers });

  const prompt1 = sections[0].text({});
  assert.match(prompt1, /\(alpha\)/);
  assert.doesNotMatch(prompt1, /beta/);

  // Toggling availability and registering a late provider are reflected dynamically.
  betaAvailable = true;
  registry.set("gamma", provider("gamma"));
  const prompt2 = sections[0].text({});
  assert.match(prompt2, /\(alpha, beta, gamma\)/);

  // Falls back to listProviders() when searchProviders map is absent.
  ctx.web.searchProviders = undefined;
  const prompt3 = sections[0].text({});
  assert.match(prompt3, /\(alpha, beta, gamma\)/);
});

test("fails when the registered provider map is unavailable", async () => {
  const { tool, ctx } = harness();
  ctx.web.searchProviders = undefined;
  await assert.rejects(
    () => tool.execute({ queries: ["one"], channels: ["alpha"] }, { signal: signal() }),
    /registered search-provider map is unavailable/,
  );
});
