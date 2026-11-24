import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DESCRIPTION,
  PROVIDER,
  apply,
  listOfficeSkills,
  routerBody,
} from "../presets/kagari/plugins/office-skills/index.js";

/** Write one asset directory with the given frontmatter description and body. */
async function asset(root, name, { description, body }) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(
    join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}\n`,
    "utf8",
  );
}

/** A host-shaped asset tree: the router plus three authoring skills. */
async function assetTree() {
  const root = await mkdtemp(join(tmpdir(), "office-assets-"));
  await asset(root, "office", {
    description: "host router description",
    body: "# Office task routing\n\nLoad `office-docx` to edit Word files.",
  });
  await asset(root, "office-docx", {
    description: "docx asset description",
    body: "# Word documents",
  });
  await asset(root, "office-pptx", {
    description: "pptx asset description",
    body: "# Presentations",
  });
  await asset(root, "office-xlsx", { description: "xlsx asset description", body: "# Workbooks" });
  return root;
}

/** Capture the provider a plugin registers. */
function fakeContext() {
  let provider;
  return {
    ctx: { skills: { registerProvider: (factory) => void (provider = factory()) } },
    provider: () => provider,
  };
}

test("one resident router, three on-demand skills carrying real read paths", async (t) => {
  const root = await assetTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  const candidates = await listOfficeSkills(root);
  assert.deepEqual(
    candidates.map((entry) => [entry.name, entry.invocation.modelInvocable]),
    [
      ["office", true],
      ["office-docx", false],
      ["office-pptx", false],
      ["office-xlsx", false],
    ],
  );
  const docx = candidates.find((entry) => entry.name === "office-docx");
  assert.equal(docx.invocation.userInvocable, true, "the user still reaches it with /name");
  assert.equal(docx.path, join(root, "office-docx", "SKILL.md"));
  assert.deepEqual(docx.resourceBase, { kind: "directory", path: join(root, "office-docx") });
  assert.equal(candidates[0].path, undefined, "the router body is generated, so it has no file");
});

test("descriptions come from the assets, not from this repository", async (t) => {
  const root = await assetTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  const before = (await listOfficeSkills(root)).find((entry) => entry.name === "office-docx");
  assert.equal(before.description, "docx asset description");
  // Rewrite the asset and re-list: the catalog text must follow the host, which
  // is what keeps a host upgrade from needing an edit here.
  await asset(root, "office-docx", { description: "rewritten upstream", body: "# Word documents" });
  const after = (await listOfficeSkills(root)).find((entry) => entry.name === "office-docx");
  assert.equal(after.description, "rewritten upstream");
  assert.equal(before.description !== DESCRIPTION, true);
});

test("the router body carries the configured paths and never the stale load-by-name instruction", async (t) => {
  const root = await assetTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = routerBody(root, ["office-docx", "office-pptx", "office-xlsx"]);
  assert.match(body, /office_render/);
  assert.ok(
    body.includes(join(root, "office-docx", "SKILL.md")),
    "the read path is absolute and real",
  );
  assert.ok(body.includes(join(root, "office-xlsx", "SKILL.md")));
  assert.match(body, /「Load office-docx」一句不适用/);
  // The host router's two PDF boundaries are load-bearing for tool choice and
  // for what gets delivered, and an export-only task never opens a format body.
  assert.match(body, /office_convert.*不接 PDF/);
  assert.match(body, /%PDF-/);
  assert.match(body, /加载后仍不在/);
});

test("the provider serves the generated router and the untouched asset bodies", async (t) => {
  const root = await assetTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { ctx, provider } = fakeContext();
  apply(ctx, { assets: root });
  const registry = provider();
  const listed = await registry.list({ cwd: "/tmp" });
  assert.equal(listed.candidates.length, 4);
  assert.equal(listed.complete, true);
  const router = await registry.get({ name: "office" });
  assert.ok(router.content.includes(join(root, "office-pptx", "SKILL.md")));
  assert.equal(router.locator, undefined, "the definition drops the registry-only fields");
  assert.equal(router.rank, undefined);
  const docx = await registry.get({ name: "office-docx" });
  assert.equal(
    docx.content.trim(),
    "# Word documents",
    "the body is verbatim apart from frontmatter",
  );
  assert.doesNotMatch(docx.content, /^---/m, "frontmatter must not reach the model");
  assert.equal(
    await registry.get({ name: "office-xlsx" }).then((entry) => entry.name),
    "office-xlsx",
  );
});

test("a missing router asset shadows nothing, so the host keeps serving all four", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "office-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await asset(root, "office-docx", { description: "docx", body: "# Word" });
  assert.deepEqual(await listOfficeSkills(root), []);
});

test("a missing authoring asset drops only that entry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "office-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await asset(root, "office", { description: "router", body: "# Office" });
  await asset(root, "office-docx", { description: "docx", body: "# Word" });
  const names = (await listOfficeSkills(root)).map((entry) => entry.name);
  assert.deepEqual(names, ["office", "office-docx"]);
});

test("every candidate reports exactly the registered provider name", async (t) => {
  const root = await assetTree();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { ctx, provider } = fakeContext();
  apply(ctx, { assets: root });
  const registry = provider();
  assert.equal(registry.name, PROVIDER);
  // The registry rejects a candidate whose provider differs from the registered
  // name, and that rejection throws outside the provider's own error handling.
  for (const candidate of (await registry.list({ cwd: "/tmp" })).candidates) {
    assert.equal(
      candidate.provider,
      PROVIDER,
      `${candidate.name} must carry the registration name`,
    );
  }
  for (const name of ["office", "office-docx"]) {
    assert.equal((await registry.get({ name })).provider, PROVIDER);
  }
});

test("without an assets directory the plugin registers nothing", () => {
  const { ctx, provider } = fakeContext();
  apply(ctx, {});
  apply(ctx, { assets: "   " });
  assert.equal(provider(), undefined);
});

test("a relative assets path is refused, because it would resolve against the cwd", () => {
  const warnings = [];
  const { ctx, provider } = fakeContext();
  ctx.logger = { warn: (message) => warnings.push(message) };
  apply(ctx, { assets: "skills/office" });
  assert.equal(provider(), undefined);
  assert.match(warnings.join("\n"), /assets must be an absolute directory/);
});

test("the module exports the description the catalog shows", () => {
  assert.ok(DESCRIPTION.length < 186, "the router line must be shorter than the host's 186 chars");
  assert.match(DESCRIPTION, /office_render/);
});
