import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { apply, constitutionText, inject, name } from "../lib/plugins/constitution/index.js";
import { SECTION_ORDER } from "../lib/plugins/lib/sections.js";
import { skillsDir } from "../lib/plugins/skills/index.js";

function mountConstitution() {
  let registeredSection;
  let assembleListener;
  apply({
    effect(run) {
      run();
      return () => {};
    },
    systemPrompt: {
      section(config) {
        registeredSection = config;
      },
    },
    on(event, handler) {
      if (event === "system-prompt/assemble") assembleListener = handler;
      return () => {};
    },
  });
  return { registeredSection, assembleListener };
}

function blocks(source) {
  const found = new Map();
  const headings = [...source.matchAll(/^(#{1,2}) (.+)$/gm)];
  for (const [index, heading] of headings.entries()) {
    const start = heading.index + heading[0].length;
    const end = index + 1 < headings.length ? headings[index + 1].index : source.length;
    found.set(heading[2].trim(), source.slice(start, end).trim());
  }
  return found;
}

const PERSISTENCE_SHA256 = "c5163bbcfbeaf18636b82a919fd5e680acb79b39dba41dee0e53b3ff6f5b60f2";

test("registers one unified constitution section with expected name and order", () => {
  const { registeredSection } = mountConstitution();
  assert.equal(name, "kagari-constitution");
  assert.deepEqual(inject, ["systemPrompt"]);
  assert.equal(registeredSection.name, "kagari:constitution");
  assert.equal(registeredSection.order, SECTION_ORDER.constitution);
  assert.equal(registeredSection.text({}), constitutionText());
  assert.equal(registeredSection.text({ agent: { id: "mnemon-worker-1" } }), "");
});

test("keeps Persistence and budget section verbatim byte-for-byte", () => {
  const parsed = blocks(constitutionText());
  const persistence = parsed.get("Persistence and budget");
  assert.ok(persistence, "Persistence and budget section is required");
  const digest = createHash("sha256").update(persistence).digest("hex");
  assert.equal(digest, PERSISTENCE_SHA256);
});

test("contains required operating principles without retired tool references", () => {
  const text = constitutionText();
  assert.match(text, /Host-enforced policy/);
  assert.match(text, /passing linter is not runtime behavior/);
  assert.doesNotMatch(text, /proactively call `goal` \(`set`\)/);
  assert.match(constitutionText({ proactiveGoal: true }), /proactively call `goal` \(`set`\)/);
  assert.doesNotMatch(text, /`code_structure`/);
  assert.doesNotMatch(text, /`tool_search`/);
  assert.doesNotMatch(text, /`edit_and_run`/);
  assert.doesNotMatch(text, /`job_spawn`/);
});

test("routes only existing bundled skills and filters optional skills by availability", () => {
  const withoutSecrets = constitutionText({ availableSkills: new Set(["dev-sop"]) });
  assert.doesNotMatch(withoutSecrets, /`secrets`/);

  const withSecrets = constitutionText({ availableSkills: new Set(["dev-sop", "secrets"]) });
  assert.match(withSecrets, /`secrets`/);

  for (const bundled of ["dev-sop", "code-search", "search-sop", "git-workflow", "remote-ops"]) {
    assert.ok(existsSync(join(skillsDir, bundled, "SKILL.md")), `missing bundled skill ${bundled}`);
  }
});

test("assemble strips harness:identity on normal sessions and drops kagari:constitution on mnemon sidecars", async () => {
  const { assembleListener } = mountConstitution();
  const baseSections = [
    { name: "harness:identity", text: "generic" },
    { name: "kagari:constitution", text: "old" },
    { name: "other", text: "keep" },
  ];

  const normal = await assembleListener({}, { agent: { id: "sess-1" } }, async () => ({
    sections: baseSections,
  }));
  assert.equal(
    normal.sections.some((s) => s.name === "harness:identity"),
    false,
  );
  assert.equal(
    normal.sections.some((s) => s.name === "kagari:constitution"),
    true,
  );

  const mnemon = await assembleListener({}, { agent: { id: "mnemon-review-1" } }, async () => ({
    sections: baseSections,
  }));
  assert.equal(
    mnemon.sections.some((s) => s.name === "kagari:constitution"),
    false,
  );
  assert.equal(
    mnemon.sections.some((s) => s.name === "harness:identity"),
    true,
  );
});
