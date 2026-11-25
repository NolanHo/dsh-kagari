import assert from "node:assert/strict";
import test from "node:test";

import {
  STATE_ON_DEMAND,
  STATE_RESIDENT,
  TOOL_NAME,
  apply,
  boundedDescription,
  createTool,
  indexEntries,
  renderIndex,
} from "../presets/kagari/plugins/skill-index/index.js";
import { listSkills } from "../presets/kagari/plugins/skills/index.js";

/** One registry summary with the four invocation combinations reachable here. */
function summary(overrides = {}) {
  return {
    name: "demo",
    description: "a demo skill",
    source: "user-dsh",
    provider: "demo-provider",
    invocation: { modelInvocable: true, userInvocable: true },
    ...overrides,
  };
}

/** A context whose registry returns the given summaries. */
function fakeContext(skills, { complete = true, seen = {} } = {}) {
  return {
    seen,
    skills: {
      async snapshot(options) {
        seen.options = options;
        return { skills, complete };
      },
    },
    workingDirectory: {
      async ensure(agent, signal) {
        seen.ensure = { agent, signal };
        return "/work/project";
      },
    },
    tools: {
      register(tool) {
        seen.tool = tool;
      },
    },
  };
}

test("the definition carries exactly what tools.register() validates", () => {
  const tool = createTool(fakeContext([]));
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.name, "skill_index");
  assert.match(tool.description, /on-demand/); // the reason the tool exists
  assert.match(tool.description, /no catalog entry matches/);
  assert.deepEqual(tool.parameters, { type: "object", properties: {} });
  assert.equal(typeof tool.output.render, "function");
  assert.equal(tool.output.schema.type, "object");
  assert.deepEqual(tool.output.schema.required, ["skills", "complete"]);
  const entry = tool.output.schema.properties.skills.items;
  assert.deepEqual(entry.required, ["name", "description", "state", "source", "provider"]);
  assert.deepEqual(entry.properties.state.enum, [STATE_RESIDENT, STATE_ON_DEMAND]);
});

test("apply registers one tool", () => {
  const ctx = fakeContext([]);
  apply(ctx);
  assert.equal(ctx.seen.tool.name, TOOL_NAME);
});

test("on-demand entries stop being invisible, and skills nobody may invoke stay out", () => {
  const entries = indexEntries([
    summary({ name: "zeta", invocation: { modelInvocable: true, userInvocable: true } }),
    summary({
      name: "cloud",
      path: "/root/.dsh/skills/cloud/SKILL.md",
      invocation: { modelInvocable: false, userInvocable: true },
    }),
    summary({ name: "trusted-only", invocation: { modelInvocable: false, userInvocable: false } }),
  ]);
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.state]),
    [
      ["cloud", STATE_ON_DEMAND],
      ["zeta", STATE_RESIDENT],
    ],
  );
  assert.equal(entries[0].path, "/root/.dsh/skills/cloud/SKILL.md");
  assert.equal(entries[1].path, undefined);
});

test("a long description is collapsed and bounded instead of dropped", () => {
  const long = `${"x".repeat(200)}\n\n${"y".repeat(200)}`;
  const bounded = boundedDescription(long);
  assert.equal(bounded.length, 240);
  assert.ok(bounded.endsWith("..."));
  assert.ok(!bounded.includes("\n"));
  assert.equal(boundedDescription("  short   text  "), "short text");
});

test("the listing says how each state is reached", () => {
  const text = renderIndex({
    complete: true,
    skills: indexEntries([
      summary({
        name: "cloud",
        path: "/root/.dsh/skills/cloud/SKILL.md",
        invocation: { modelInvocable: false, userInvocable: true },
      }),
      summary({ name: "kanon" }),
    ]),
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "2 skills are visible to this session: 1 resident, 1 on demand.");
  assert.ok(text.includes("read: /root/.dsh/skills/cloud/SKILL.md"));
  assert.ok(text.includes("Resident — already in the session catalog"));
  assert.ok(!text.includes("read: undefined"));
});

test("an entry with no path falls back to the resource base, then says so", () => {
  const render = (overrides) =>
    renderIndex({
      complete: true,
      skills: indexEntries([
        summary({
          name: "remote",
          invocation: { modelInvocable: false, userInvocable: true },
          ...overrides,
        }),
      ]),
    });
  // A url base is where relative resources resolve, not a fetchable body.
  const url = render({ resourceBase: { kind: "url", url: "https://example.test/base/" } });
  assert.match(url, /relative resources resolve against https:\/\/example\.test\/base\//);
  assert.doesNotMatch(url, /read: https/);
  assert.match(
    render({ resourceBase: { kind: "directory", path: "/srv/skills/remote" } }),
    /resource base is the directory \/srv\/skills\/remote/,
  );
  assert.match(
    render({ resourceBase: { kind: "opaque", description: "behind the vendor API" } }),
    /the provider manages it: behind the vendor API/,
  );
  assert.match(render({}), /no path reported and no resource base, so this entry cannot be opened/);
});

test("routing guidance and provenance travel with each entry", () => {
  const [entry] = indexEntries([
    summary({
      name: "cloud",
      provider: "kagari",
      whenToUse: "  when a task touches an\n aliyun account  ",
      resourceBase: { kind: "directory", path: "/root/.dsh/skills/cloud" },
      invocation: { modelInvocable: false, userInvocable: true },
    }),
  ]);
  assert.equal(entry.provider, "kagari");
  assert.equal(entry.whenToUse, "when a task touches an aliyun account");
  assert.deepEqual(entry.resourceBase, { kind: "directory", path: "/root/.dsh/skills/cloud" });
  const text = renderIndex({ complete: true, skills: [entry] });
  assert.match(text, /when: when a task touches an aliyun account/);
});

test("incomplete discovery is disclosed in the listing", () => {
  const text = renderIndex({ complete: false, skills: indexEntries([summary({})]) });
  assert.match(text, /Discovery is incomplete/);
});

test("execute resolves the agent cwd and scope, then projects the snapshot", async () => {
  const agent = { id: "agent-1" };
  const signal = new AbortController().signal;
  const ctx = fakeContext([
    summary({
      name: "cloud",
      path: "/p/SKILL.md",
      invocation: { modelInvocable: false, userInvocable: true },
    }),
  ]);
  const tool = createTool(ctx);
  const value = await tool.execute({}, { agent, signal });
  assert.deepEqual(ctx.seen.ensure, { agent, signal });
  assert.deepEqual(ctx.seen.options, { cwd: "/work/project", signal, scope: agent });
  assert.equal(value.complete, true);
  assert.equal(value.skills[0].name, "cloud");
});

test("an agent-less context fails loudly instead of reporting no skills", async () => {
  const ctx = fakeContext([summary({})]);
  const tool = createTool(ctx);
  await assert.rejects(
    () => tool.execute({}, { signal: new AbortController().signal }),
    /needs an agent context/,
  );
  assert.equal(ctx.seen.options, undefined, "no snapshot is taken without a scope");
});

test("arguments that are not an object are rejected", async () => {
  const tool = createTool(fakeContext([summary({})]));
  const exec = { agent: { id: "agent-1" }, signal: new AbortController().signal };
  for (const args of ["x", null, [1], 7]) {
    await assert.rejects(() => tool.execute(args, exec), /takes no arguments/);
  }
  await tool.execute({}, exec);
});

test("the count reads correctly for a single skill", () => {
  const text = renderIndex({ complete: true, skills: indexEntries([summary({})]) });
  assert.equal(text.split("\n")[0], "1 skill is visible to this session: 1 resident, 0 on demand.");
});

test("the bundle ships skill-search, and it routes through the tool", async () => {
  const skills = await listSkills();
  const search = skills.find((skill) => skill.name === "skill-search");
  assert.ok(search, "skill-search is missing from the bundled skills");
  assert.equal(search.invocation.modelInvocable, true);
  assert.match(search.description, /skill_index/);
  assert.match(search.body, /skill_index/);
  assert.match(search.body, /on-demand/);
});

test("the tool carries a card so the Host does not dump empty arguments", () => {
  const tool = createTool(fakeContext([]));
  assert.deepEqual(tool.presentCall(), { card: "generic", title: "Skill index" });
  const result = tool.presentResult({}, { content: [{ type: "text", text: "row-one" }] });
  assert.equal(result.title, "Skill index");
  assert.equal(result.content[0].text, "row-one");
});
