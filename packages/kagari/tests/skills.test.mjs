import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { constitutionText } from "../lib/plugins/constitution/index.js";
import {
  apply,
  listSkills,
  readSkill,
  skillsDir,
  splitFrontmatter,
} from "../lib/plugins/skills/index.js";

const rolesDir = fileURLToPath(new URL("../presets/kagari/roles/", import.meta.url));

/** Recursively list files under a directory. */
async function walkFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const RETIRED_SURFACES_RE =
  /\b(?:job_wait|kagari-runner|kagari-job-wait|kagari-job-condition|subagent_read|wait_for|secretary)\b/;
const DEPLOYMENT_LEAK_RE = /nolanho-harness|~\/\.dsh|\bkanon\b|\bmagpie\b/i;
const ABS_HOST_PATH_RE = /(?:^|[\s`(])\/(?:root|home|data)\//m;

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

test("dev-sop stays flat (5 crisp files) and within byte budgets", async () => {
  const skills = await listSkills();
  const devSop = skills.find((skill) => skill.name === "dev-sop");
  const entryBytes = Buffer.byteLength(devSop.body, "utf8");
  assert.ok(entryBytes <= 3584, `dev-sop SKILL.md is ${entryBytes} bytes; budget is <= 3584`);

  const devSopDir = join(skillsDir, "dev-sop");
  const entries = await readdir(devSopDir, { withFileTypes: true });
  assert.deepEqual(
    entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    [],
    "dev-sop must stay flat without nested subdirectories",
  );
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(files, ["SKILL.md", "debugging.md", "engineering.md", "evidence.md", "tdd.md"]);

  let totalBytes = 0;
  for (const file of files) {
    totalBytes += Buffer.byteLength(await readFile(join(devSopDir, file), "utf8"), "utf8");
  }
  assert.ok(totalBytes <= 16384, `dev-sop total is ${totalBytes} bytes; budget is <= 16384`);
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

test("readSkill supports optional onDemand / disableModelInvocation frontmatter", async () => {
  const base = await mkdtemp(join(tmpdir(), "kagari-skills-ondemand-"));
  try {
    await mkdir(join(base, "a"), { recursive: true });
    await writeFile(
      join(base, "a", "SKILL.md"),
      '---\nname: a\ndescription: "opt-in"\nonDemand: true\n---\nbody\n',
      "utf8",
    );
    await mkdir(join(base, "b"), { recursive: true });
    await writeFile(
      join(base, "b", "SKILL.md"),
      '---\nname: b\ndescription: "opt-in"\ndisableModelInvocation: true\n---\nbody\n',
      "utf8",
    );
    const skillA = await readSkill(join(base, "a"));
    const skillB = await readSkill(join(base, "b"));
    assert.deepEqual(skillA.invocation, { modelInvocable: false, userInvocable: true });
    assert.deepEqual(skillB.invocation, { modelInvocable: false, userInvocable: true });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the bundle ships all 7 portable workflow skills within byte budgets", async () => {
  const skills = await listSkills();
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const expected = {
    delivery: 4608,
    "code-search": 4096,
    "git-workflow": 2560,
    "search-sop": 4300,
    "dev-sop": 3584,
    "remote-ops": 3584,
    "skill-search": 2048,
  };
  assert.deepEqual(
    [...byName.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.keys(expected).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  for (const [skillName, maxEntryBytes] of Object.entries(expected)) {
    const skill = byName.get(skillName);
    assert.ok(skill, `${skillName} is missing from ${skillsDir}`);
    assert.equal(skill.rank, 600);
    assert.equal(skill.source, "bundled");
    assert.equal(skill.provider, "kagari");
    assert.equal(skill.invocation.modelInvocable, true, `${skillName} should be resident`);
    const entryBytes = Buffer.byteLength(skill.body, "utf8");
    assert.ok(
      entryBytes <= maxEntryBytes,
      `${skillName} SKILL.md is ${entryBytes} bytes; budget is <= ${maxEntryBytes}`,
    );
  }
});

test("bundled skills, roles, and assembled prompts stay portable and free of retired names", async () => {
  const skillFiles = await walkFiles(skillsDir);
  const roleFiles = await walkFiles(rolesDir);
  for (const file of [...skillFiles, ...roleFiles]) {
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(
      content,
      RETIRED_SURFACES_RE,
      `${file} references a retired tool, plugin, or skill`,
    );
    assert.doesNotMatch(
      content,
      DEPLOYMENT_LEAK_RE,
      `${file} leaks a private deployment or internal codename`,
    );
    assert.doesNotMatch(content, ABS_HOST_PATH_RE, `${file} carries an absolute host path`);
  }

  // Rendered model-visible prompt sections must stay equally clean.
  for (const [label, rendered] of [
    ["constitution(root,wait)", constitutionText({ tier: "root", waitByDefault: true })],
    ["constitution(coordinator)", constitutionText({ tier: "coordinator", waitByDefault: false })],
    ["constitution(worker)", constitutionText({ tier: "worker", waitByDefault: false })],
  ]) {
    assert.doesNotMatch(rendered, RETIRED_SURFACES_RE, `${label} names a retired surface`);
    assert.doesNotMatch(rendered, DEPLOYMENT_LEAK_RE, `${label} leaks a private deployment name`);
    assert.doesNotMatch(rendered, ABS_HOST_PATH_RE, `${label} carries an absolute host path`);
  }
});

test("every relative skill link and constitution reference resolves cleanly", async () => {
  const skillFiles = await walkFiles(skillsDir);
  for (const file of skillFiles) {
    const content = await readFile(file, "utf8");
    for (const [, target] of content.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
      if (/^(?:https?:|mailto:)/i.test(target)) continue;
      const resolved = resolve(dirname(file), target);
      assert.ok(existsSync(resolved), `${file} has broken relative link: ${target}`);
    }
  }

  // Skill sub-file paths referenced from the constitution (e.g. git-workflow/pr-review.md).
  for (const [, skillRef] of constitutionText().matchAll(/`([a-z][a-z-]+\/[a-z0-9._-]+\.md)`/g)) {
    assert.ok(
      existsSync(join(skillsDir, skillRef)),
      `constitution points at a missing skill sub-file: ${skillRef}`,
    );
  }

  // Preset section headings referenced by bundled skills.
  const presetText = constitutionText();
  const headings = new Set(
    [...presetText.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1].trim().toLowerCase()),
  );
  for (const skill of await listSkills()) {
    for (const [, hashes, section] of skill.body.matchAll(/`(##{1,2}) ([^`]+)`/g)) {
      assert.ok(
        headings.has(section.trim().toLowerCase()),
        `${skill.name} points at a missing preset section: ${hashes} ${section}`,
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

test("malformed YAML frontmatter degrades gracefully without breaking listSkills for valid siblings", async () => {
  const broken = splitFrontmatter('---\nname: "unclosed\n  bad: [yaml\n---\n# Body\n');
  assert.deepEqual(broken.data, {});
  assert.equal(broken.body, "# Body\n");

  const base = await mkdtemp(join(tmpdir(), "kagari-skills-bad-yaml-"));
  try {
    await mkdir(join(base, "corrupt"), { recursive: true });
    await writeFile(
      join(base, "corrupt", "SKILL.md"),
      '---\nname: "unclosed\n  bad: [yaml\n---\n# Broken\n',
      "utf8",
    );
    await mkdir(join(base, "healthy"), { recursive: true });
    await writeFile(
      join(base, "healthy", "SKILL.md"),
      '---\nname: healthy\ndescription: "healthy sibling skill"\n---\n# Healthy\n',
      "utf8",
    );
    assert.equal(await readSkill(join(base, "corrupt")), undefined);
    const skills = await listSkills(base);
    assert.deepEqual(
      skills.map((skill) => skill.name),
      ["healthy"],
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
