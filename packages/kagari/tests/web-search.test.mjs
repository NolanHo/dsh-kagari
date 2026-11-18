import assert from "node:assert/strict";
import test from "node:test";
import { apply, inject, name } from "../presets/kagari/plugins/web-search/index.js";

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

function harness(options = {}) {
  const calls = [];
  const providers = new Map([
    ["alpha", provider("alpha")],
    ["beta", provider("beta")],
  ]);
  const registered = [];
  const sections = [];
  let webSearchCalls = 0;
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
      async search(request, signal) {
        webSearchCalls += 1;
        calls.push({ kind: "default", query: request.query, signal });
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
  const result = await tool.execute({ queries: ["one"] }, { signal: AbortSignal.abort() });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "default");
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://default.example/1"],
  );
});

test("names channels call their registered providers directly", async () => {
  const { tool, calls } = harness();
  const result = await tool.execute(
    { queries: ["one"], channels: ["alpha", "beta"] },
    { signal: AbortSignal.abort() },
  );
  assert.equal(calls.length, 0, "the default ctx.web.search path is not used");
  assert.deepEqual(
    result.sources.map((entry) => entry.url),
    ["https://alpha.example/one", "https://beta.example/one"],
  );
});

test("rejects unknown and empty channel lists", async () => {
  const { tool } = harness();
  await assert.rejects(
    () =>
      tool.execute({ queries: ["one"], channels: ["missing"] }, { signal: AbortSignal.abort() }),
    /unknown search channel "missing"/,
  );
  await assert.rejects(
    () => tool.execute({ queries: ["one"], channels: [] }, { signal: AbortSignal.abort() }),
    /channels must contain at least one provider id/,
  );
});

test("merges multiple queries per channel under the result cap", async () => {
  const { tool } = harness({ maxResults: 1 });
  const result = await tool.execute(
    { queries: ["one", "two"], channels: ["alpha"] },
    { signal: AbortSignal.abort() },
  );
  assert.equal(result.sources.length, 1);
  assert.equal(result.truncated, true);
  assert.match(result.content, /### one \[alpha\]/);
  assert.match(result.content, /### two \[alpha\]/);
});

test("fails when the registered provider map is unavailable", async () => {
  const { tool, ctx } = harness();
  ctx.web.searchProviders = undefined;
  await assert.rejects(
    () => tool.execute({ queries: ["one"], channels: ["alpha"] }, { signal: AbortSignal.abort() }),
    /registered search-provider map is unavailable/,
  );
});
