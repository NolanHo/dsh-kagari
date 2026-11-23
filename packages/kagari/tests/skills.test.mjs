import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  apply,
  listSkills,
  readSkill,
  skillsDir,
  splitFrontmatter,
} from "../presets/kagari/plugins/skills/index.js";
import { constitutionText } from "../presets/kagari/plugins/constitution/index.js";

test("splits frontmatter from the body and leaves the body verbatim", () => {
  const { data, body } = splitFrontmatter('---\nname: demo\ndescription: "a demo"\n---\n# Title\n');
  assert.equal(data.name, "demo");
  assert.equal(data.description, "a demo");
  assert.equal(body, "# Title\n");
});

test("a file without frontmatter is all body", () => {
  const { data, body } = splitFrontmatter("# Title\n");
  assert.deepEqual(data, {});
  assert.equal(body, "# Title\n");
});

test("the bundle ships dev-sop with a description and a usable rank", async () => {
  const skills = await listSkills();
  const devSop = skills.find((skill) => skill.name === "dev-sop");
  assert.ok(devSop, `dev-sop is missing from ${skillsDir}`);
  assert.ok(devSop.description.length > 20);
  assert.equal(devSop.rank, 600);
  assert.equal(devSop.source, "bundled");
  assert.equal(devSop.provider, "kagari");
  assert.equal(devSop.invocation.modelInvocable, true);
  assert.deepEqual(devSop.resourceBase, { kind: "directory", path: join(skillsDir, "dev-sop") });
});

test("the router stays small and the domain packs travel beside it", async () => {
  const skills = await listSkills();
  const devSop = skills.find((skill) => skill.name === "dev-sop");
  const bytes = Buffer.byteLength(devSop.body, "utf8");
  assert.ok(bytes < 8192, `router is ${bytes} bytes; the target is under 8 KiB`);
  const packs = join(skillsDir, "dev-sop");
  const { readdir } = await import("node:fs/promises");
  const implement = await readdir(join(packs, "implement"));
  const verify = await readdir(join(packs, "verify"));
  assert.ok(implement.includes("common.md"), "the shared pack is missing");
  assert.ok(verify.includes("debugging.md") && verify.includes("evidence.md"));
});

test("the provider lists a candidate without the body and loads it on demand", async () => {
  let provider;
  const ctx = { skills: { registerProvider: (factory) => void (provider = factory()) } };
  apply(ctx);
  const candidates = await provider.list({ cwd: "/tmp" });
  const devSop = candidates.find((candidate) => candidate.name === "dev-sop");
  assert.ok(devSop);
  assert.equal(devSop.body, undefined, "the catalog must not carry bodies");

  const loaded = await provider.get(devSop, { cwd: "/tmp" });
  assert.ok(loaded.content.includes("Dev SOP"));
  assert.ok(!loaded.content.startsWith("---"), "frontmatter is not part of the body");
});

test("a bundled skill is portable: no owner repository or host path", async () => {
  for (const skill of await listSkills()) {
    assert.doesNotMatch(
      skill.body,
      /nolanho-harness|~\/\.dsh/,
      `${skill.name} names a deployment instead of the bundle`,
    );
    assert.doesNotMatch(
      skill.body,
      /(?:^|[\s`(])\/(?:root|home|data)\//m,
      `${skill.name} carries an absolute host path`,
    );
  }
});

test("every constitution section a bundled skill points at exists", async () => {
  const headings = new Set(
    [...constitutionText().matchAll(/^#{2,3} (.+)$/gm)].map((match) =>
      match[1].trim().toLowerCase(),
    ),
  );
  for (const skill of await listSkills()) {
    for (const [, section] of skill.body.matchAll(/`### ([^`]+)`/g)) {
      assert.ok(
        headings.has(section.trim().toLowerCase()),
        `${skill.name} points at a missing constitution section: ### ${section}`,
      );
    }
  }
});

test("a skill directory without frontmatter is ignored rather than half-listed", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-skills-"));
  try {
    await mkdir(join(base, "broken"), { recursive: true });
    await writeFile(join(base, "broken", "SKILL.md"), "# no frontmatter\n", "utf8");
    await mkdir(join(base, "good"), { recursive: true });
    await writeFile(
      join(base, "good", "SKILL.md"),
      '---\nname: good\ndescription: "works"\n---\nbody\n',
      "utf8",
    );
    const skills = await listSkills(base);
    assert.deepEqual(
      skills.map((skill) => skill.name),
      ["good"],
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("readSkill returns undefined for a directory without SKILL.md", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-skills-"));
  try {
    assert.equal(await readSkill(base), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
