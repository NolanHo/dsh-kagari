import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  apply,
  constitutionText,
  inject,
  name,
} from "../presets/kagari/plugins/constitution/index.js";
import {
  apply as applyDiscipline,
  disciplineText,
} from "../presets/kagari/plugins/discipline/index.js";
import { skillsDir } from "../presets/kagari/plugins/skills/index.js";
import { SECTION_ORDER } from "../presets/kagari/plugins/lib/sections.js";

function section(register) {
  let registered;
  register({
    effect(run) {
      run();
      return () => {};
    },
    systemPrompt: {
      section(config) {
        registered = config;
      },
    },
  });
  return registered;
}

/** Split the prompt text into heading → body blocks. */
function blocks(source) {
  const found = new Map();
  const headings = [...source.matchAll(/^(#{1,2}) (.+)$/gm)].filter(
    (heading) => (source.slice(0, heading.index).match(/```/g)?.length ?? 0) % 2 === 0,
  );
  for (const [index, heading] of headings.entries()) {
    const start = heading.index + heading[0].length;
    const end = index + 1 < headings.length ? headings[index + 1].index : source.length;
    found.set(heading[2].trim(), source.slice(start, end).trim());
  }
  return found;
}

/** Parse the routing table into trigger → skill rows. */
function routes(source) {
  const rows = new Map();
  for (const line of source.split("\n")) {
    if (!line.startsWith("|") || !line.endsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 2 || cells[0] === "Trigger" || cells[0] === "---") continue;
    rows.set(cells[0], cells[1]);
  }
  return rows;
}

/** Skill names named in the routing table's skill column. */
function routedSkills(source) {
  const found = new Set();
  for (const skill of routes(source).values()) {
    for (const [, name] of skill.matchAll(/`([a-z][a-z-]*)`/g)) found.add(name);
  }
  return [...found];
}

/**
 * Every language name the platform can display.
 *
 * The two-letter codes cover the common BCP-47 tags; filtering out codes the
 * platform echoes back keeps the list to real names.
 */
function languageNames() {
  const display = new Intl.DisplayNames(["en"], { type: "language" });
  const names = new Set();
  for (let first = 97; first <= 122; first += 1) {
    for (let second = 97; second <= 122; second += 1) {
      const code = String.fromCharCode(first, second);
      const name = display.of(code);
      if (name === undefined || name.toLowerCase() === code) continue;
      if (!/^[A-Za-z][A-Za-z -]*$/.test(name)) continue;
      names.add(name.toLowerCase());
    }
  }
  return [...names];
}

const text = constitutionText();

test("registers the constitution ahead of the scheduler discipline", () => {
  const registered = section(apply);
  assert.equal(name, "kagari-constitution");
  assert.deepEqual(inject, ["systemPrompt"]);
  assert.equal(registered.name, "kagari:constitution");
  assert.equal(registered.order, SECTION_ORDER.constitution);
  assert.equal(typeof registered.text, "function", "the section reads the live text");
  assert.equal(registered.text(), constitutionText());

  const discipline = section(applyDiscipline);
  assert.equal(discipline.order, SECTION_ORDER.discipline);
  assert.ok(
    SECTION_ORDER.constitution < SECTION_ORDER.discipline,
    "policy precedes the scheduler mechanics it constrains",
  );
});

/**
 * Digest of the persistence section as reviewed.
 *
 * The anchors and the mutation table show which rule a diff touches; this
 * constant pins the text itself. The body is hashed after its outer whitespace
 * is trimmed, so internal indentation and line breaks count. An edit that does
 * not come with an updated constant fails the test; whether the edit is right is
 * a reviewer's call, and text outside the section is outside this guard.
 */
const PERSISTENCE_SHA256 = "c5163bbcfbeaf18636b82a919fd5e680acb79b39dba41dee0e53b3ff6f5b60f2";

/**
 * The load-bearing rule of each section.
 *
 * An anchor is a tripwire, not a proof: deleting a phrase a rule depends on
 * fails the suite, but an edit that keeps the phrase and changes what it means
 * does not — that needs a reviewer, and the same goes for a harmless paraphrase,
 * which the anchors reject too. The mutation test below records the weakenings
 * this table has been shown to catch.
 */
const ANCHORS = {
  "kagari constitution": [/ships with the preset/i, /portable layer/i],
  "Scope and precedence": [/Host-enforced policy/i, /never repeal a rule/i],
  "Evidence and honesty": [
    /passing linter is not runtime behavior/i,
    /token usage or context pressure/i,
    /estimate human time/i,
    // Records and reports: the portable half of what `secretary` used to carry.
    /how a human reads the work/i,
    /the difficulty and its resolution/i,
    /the lessons that stay useful/i,
    /knowledge that outlives the task/i,
    /a record standing in for a verification/i,
  ],
  "Persistence and budget": [
    /failure is expected and permitted:/i,
    /a data point, not a verdict/i,
    /is not by itself a verdict/i,
    /volume of negative feedback/i,
    /neither justifies trading the task for an easier one/i,
    /no deadline, no token ceiling, no charge for tokens or time/i,
    /completion is the only objective, bounded by `## Evidence and honesty` and the host's limits/i,
    /a second failure of the same problem escalates per `## Delegation`/i,
    /never buys a smaller scope/i,
    /stop at a clear divergence that evidence and a stated default cannot settle/i,
    /two defensible options/i,
    /a call only the owner can make/i,
    /and ask the superior to decide/i,
    /the user, or the session that spawned a child/i,
    /cheaper than a silent wrong turn/i,
  ],
  "Before you act": [/Inspect, then judge/i, /"undecidable" into "decidable"/i],
  "Editing and artifacts": [
    /editing tools, not with a script/i,
    /`edit` with its diff hidden/i,
    /parser, AST query, or language server/i,
    /never dropped beside the source file/i,
  ],
  "Working with the user": [
    /minimize owner attention cost/i,
    /runs to completion or to a real blocker/i,
    /never close a turn by asking whether to continue/i,
    /reversible, rollback-capable operations.*pre-authorized by the goal/i,
    /never stop the loop to ask permission/i,
    /local env and configured secret stores.*runtime memory, and past session recall/i,
  ],
  "Collaboration & delegation": [
    /enters collaboration mode/i,
    /questions never reach the user verbatim/i,
    /Choose the carrier before writing a prompt/i,
    /Multi-tier delegation follows the session hierarchy/i,
    /Heavy shared resources/i,
    /persona and skill text are not loaded automatically/i,
    /git-workflow\/pr-review\.md/i,
    /Review is a separate carrier by construction/i,
    // The review gate's criteria are the constitution's alone.
    /touches more than one file/i,
    /changes a test or a contract/i,
    /cannot be undone by one command/i,
    /below all three the author reviews alone/i,
    /two axes, two corpora/i,
    /union of blocking and should-fix findings/i,
    /strictest verdict/i,
    /single-model twin/i,
    /never reported as the gate passed/i,
  ],
  "Language and expression": [
    /Reply in Chinese by default/i,
    /Reason in English whatever the reply language/i,
    /Answer or act first/i,
  ],
  "Hard gates": [/explicit authorization/i, /`rm -rf \/`/i, /`killall`/i],
  Expression: [/Understand the reader/i, /Question shape/i, /Before sending/i],
  "Project scope": [/repository root, toolchain, package manager/i, /never overrides/i],
  "Shell and processes": [
    /non-interactive commands/i,
    /never how a file gets edited/i,
    /recursive\s+`find`/i,
  ],
  "Remote execution": [/`host` naming a configured alias/i, /remote host belong/i],
  Currency: [/official documentation/i, /installed version/i],
  "Deployment verification and test isolation": [
    /read-only/i,
    /isolated instance/i,
    /belongs to the owner/i,
  ],
  "Workflow routing": [/Load the skill before acting/i, /not a blocker/i],
};

/** One section's body as a single-line projection. */
function bodyOf(source, heading) {
  return blocks(source).get(heading).replace(/\s+/g, " ");
}

/** The sha256 of one section's reviewed text, after its outer whitespace is trimmed. */
function sectionDigest(source, heading) {
  return createHash("sha256").update(blocks(source).get(heading)).digest("hex");
}

test("every section carries its load-bearing rule", () => {
  const bodies = blocks(text);

  assert.deepEqual(
    [...bodies.keys()].sort(),
    Object.keys(ANCHORS).sort(),
    "every heading needs an anchor set, and every anchor set needs its heading",
  );
  for (const [heading, patterns] of Object.entries(ANCHORS)) {
    // Prompt lines are hard-wrapped, so match against a single-line projection.
    const body = bodyOf(text, heading);
    for (const pattern of patterns) {
      assert.match(body, pattern, `section "${heading}" lost its rule: ${pattern}`);
    }
  }
});

// The digest above is the tripwire for an edit to the section's text; the anchors
// are the readable map of what it says. They have to fail when a rule is weakened, not
// merely when it disappears, so the table below records the weakenings this gate
// has been shown to catch — a string match cannot decide meaning, so a sentence
// that reads differently here needs a reviewer, not another anchor.
test("the persistence anchors fail on a weakened rule", () => {
  const section = "Persistence and budget";
  const body = bodyOf(text, section);
  const weakenings = [
    ["Neither justifies trading", "Consider", "the prohibition becomes a suggestion"],
    [
      "no deadline, no token ceiling, no charge",
      "a deadline, a token ceiling, a charge",
      "the budget promise is inverted",
    ],
    ["Stop at a clear divergence", "Consider a divergence", "the stop action becomes advisory"],
    [
      "two defensible options, or a call only the owner can make",
      "one hard choice",
      "the branches that define a divergence collapse",
    ],
    [
      "the user, or the session that spawned a child",
      "whoever seems senior",
      "the recipient of a divergence is dropped",
    ],
    ["is not by itself a verdict", "is by itself a verdict", "the feedback qualifier is negated"],
    [
      "and ask the superior to decide",
      "and do not ask the superior to decide",
      "the ask action is negated",
    ],
    ["A second failure", "A tenth failure", "the escalation trigger is widened"],
    [
      "the same problem escalates per",
      "the same problem no longer escalates per",
      "the escalation is negated",
    ],
    [
      "bounded by `## Evidence and honesty` and the host's limits",
      "bounded by convenience, not `## Evidence and honesty`",
      "the bound is detached from its object",
    ],
    [
      "expected and permitted:",
      "expected and permitted only once:",
      "the permission is restricted",
    ],
    [
      "Completion is the only objective",
      "Saving effort is the only objective",
      "the objective's subject is replaced",
    ],
    ["cannot settle", "can settle", "the stop condition's polarity is flipped"],
    ["that evidence and a stated default cannot settle ", "", "the stop condition is deleted"],
  ];
  for (const [from, to, why] of weakenings) {
    assert.ok(body.includes(from), `the section no longer says "${from}"; revisit this table`);
    const weakened = body.replace(from, to);
    assert.ok(
      !ANCHORS[section].every((pattern) => pattern.test(weakened)),
      `the anchors accept a weakened rule: ${why}`,
    );
  }
});

test("the persistence section matches the digest it was reviewed at", () => {
  const section = "Persistence and budget";
  assert.equal(
    sectionDigest(text, section),
    PERSISTENCE_SHA256,
    "the section text changed; review the diff, then update PERSISTENCE_SHA256",
  );

  // Indenting the section turns its policy into a code block. The probe
  // re-indents it inside the whole text, so a helper that collapsed whitespace
  // would fail this assertion instead of hiding the change.
  const raw = blocks(text).get(section);
  const indented = raw.replace(/^(?=.)/gm, "    ");
  const mutated = text.replace(raw, indented);
  assert.notEqual(mutated, text, "the probe must change the section");
  assert.equal(
    bodyOf(mutated, section),
    bodyOf(text, section),
    "collapsing whitespace hides the change, which is why the digest cannot collapse",
  );
  assert.notEqual(
    sectionDigest(mutated, section),
    PERSISTENCE_SHA256,
    "a structure-only change must not keep the reviewed digest",
  );
});

test("keeps the hard gates enforceable", () => {
  assert.match(text, /`rm -rf \/`/);
  assert.match(text, /`chmod -R 777 \/`/);
  assert.match(text, /no `pkill`, no `killall`/);
  assert.match(text, /SIGTERM/);
  assert.match(text, /`kill -9 <PID>`/);
  assert.match(text, /names the exact target and operation/i);
});

test("routes each trigger to its skill, one row per pair", () => {
  assert.deepEqual(Object.fromEntries(routes(text)), {
    "Software development: writing or changing code": "`dev-sop`",
    "Locating files, definitions, or references; syntax-aware rewrite": "`code-search`",
    "Private facts, documentation, or memory writes":
      "the runtime's memory search tools (read directly); load its memory skill before writes",
    "Any search, fact check, or page read": "`search-sop`",
    "Dispatching, delivery chains, or staged collaboration": "`delivery`",
    "Hard, repeated, or non-converging problems; analysis with a decision": "`delivery` (consult)",
    "Git, commit, branch, PR, review": "`git-workflow`",
    "Remote hosts, long background jobs, or interactive PTY sessions": "`remote-ops`",
    "No catalog entry matches, a specialist domain, or an unknown skill choice": "`skill-search`",
  });
});

test("the review gate keeps one home and the schedule points at it", () => {
  const discipline = disciplineText(false).replace(/\s+/g, " ");
  assert.match(discipline, /constitution's `### Review gate`/, "the schedule must name the home");
  assert.doesNotMatch(
    discipline,
    /disagreement is a finding|two independent reviews, not one/i,
    "the gate's criteria moved back into the schedule",
  );
});

test("default workflow routes resolve exclusively to bundled skills", () => {
  const skills = routedSkills(text);
  assert.ok(skills.length > 0);
  for (const skill of skills) {
    assert.ok(
      existsSync(join(skillsDir, skill, "SKILL.md")),
      `default routing table names a skill the bundle does not ship: ${skill}`,
    );
  }
});

test("optional workflow routes appear only when the runtime reports them installed", async () => {
  assert.equal(routes(text).has("Credentials or secrets in a command"), false);
  const withSecrets = constitutionText({ availableSkills: new Set(["secrets"]) });
  assert.equal(routes(withSecrets).get("Credentials or secrets in a command"), "`secrets`");
  assert.ok(
    Buffer.byteLength(withSecrets) <= 21504,
    `constitution with optional routes grew to ${Buffer.byteLength(withSecrets)} bytes`,
  );

  let assembleHandler;
  let registered;
  apply({
    effect(run) {
      run();
      return () => {};
    },
    on(event, handler) {
      if (event === "system-prompt/assemble") assembleHandler = handler;
      return () => {};
    },
    get(key) {
      if (key === "skills") {
        return {
          async snapshot() {
            return { complete: true, skills: [{ name: "secrets" }] };
          },
        };
      }
      return undefined;
    },
    systemPrompt: {
      section(config) {
        registered = config;
      },
    },
  });
  assert.equal(typeof assembleHandler, "function");
  const assembled = await assembleHandler(
    { sections: [{ name: registered.name, order: registered.order, text: registered.text() }] },
    {},
    async () => ({
      sections: [{ name: registered.name, order: registered.order, text: registered.text() }],
    }),
  );
  assert.equal(
    routes(assembled.sections[0].text).get("Credentials or secrets in a command"),
    "`secrets`",
  );
});

test("stays portable: no absolute paths, endpoints, accounts, or CJK", () => {
  assert.doesNotMatch(
    text,
    /(?:^|[\s`(])\/(?:root|home|data|etc|usr|opt|srv|var|tmp|mnt|Users)\//m,
    "an absolute host path leaked into the shipped prompt",
  );
  assert.doesNotMatch(
    text,
    /(?:localhost|\b127\.0\.0\.1\b|\b0\.0\.0\.0\b|\[::1\]|::1)/i,
    "a loopback endpoint leaked",
  );
  assert.doesNotMatch(text, /:\d{2,5}\b/, "a concrete port leaked");
  assert.doesNotMatch(text, /\bport\s+\d{2,5}\b/i, "a concrete port leaked");
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "prompt text must not carry CJK characters");

  // Ask the platform for every language name instead of enumerating a few: a
  // hand-picked list passes the next language somebody injects (Arabic, Hindi,
  // Finnish, Latin …) and the gate would be decorative.
  //
  // The expression section is the one place allowed to name a language: it
  // declares the reply language. Scan the rest of the text, then require that
  // the section names exactly that one language and nothing else.
  const expression = blocks(text).get("Language and expression") ?? "";
  const elsewhere = text.replace(expression, "");
  for (const language of languageNames()) {
    assert.ok(
      !new RegExp(`\\b${language}\\b`, "i").test(elsewhere),
      `a language preference leaked into the prompt: ${language}`,
    );
  }
  assert.deepEqual(
    languageNames()
      .filter((language) => new RegExp(`\\b${language}\\b`, "i").test(expression))
      .sort(),
    ["chinese", "english"],
    "the expression section names only the reply language and the artifact language",
  );

  // Owner accounts, private services, and machine-specific toolchains stay in
  // the workspace instructions, so the case-insensitive match covers both the
  // capitalized name and any lowercase route.
  const lowered = text.toLowerCase();
  for (const token of [
    "kanon",
    "nolanho",
    "feishu",
    "lark",
    "codex",
    "claude",
    "deepseek",
    "mise",
    "justfile",
    "pnpm",
    "yarn",
    "note.py",
    "~/.dsh",
  ]) {
    assert.ok(!lowered.includes(token), `constitution leaked owner-specific token: ${token}`);
  }
});

// The budget tracks the portable policy set, not a ceiling to grow into: it
// moves only when a rule belongs in the always-on layer, and 17408 (17 KiB)
// locks in the tightened always-on budget with ~1 KiB headroom.
test("keeps a byte budget so workspace rules cannot creep back in", () => {
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes <= 17408, `constitution grew to ${bytes} bytes; move detail into a skill`);
});

test("assembled preset sections name only references the deployment resolves", () => {
  for (const [label, body] of [
    ["constitution", text],
    ["discipline", disciplineText(false)],
  ]) {
    // Role bodies live in the harness generator repository, not in the deployed
    // skill tree, so a bare `subagents/...` path cannot be opened at runtime.
    assert.doesNotMatch(body, /subagents\/README\.md/, `${label} points at an unreadable path`);
  }
});

test("runtime-derived prompt tiering filters root, coordinator, and worker views", async () => {
  const rootText = constitutionText({ tier: "root" });
  const coordText = constitutionText({ tier: "coordinator" });
  const workerText = constitutionText({ tier: "worker" });

  // Root matches default byte-for-byte.
  assert.equal(rootText, text);

  // Worker keeps core invariants (including verbatim Persistence and budget)
  // and drops root/lead-only sections.
  const workerBlocks = blocks(workerText);
  assert.equal(sectionDigest(workerText, "Persistence and budget"), PERSISTENCE_SHA256);
  for (const kept of [
    "Scope and precedence",
    "Evidence and honesty",
    "Persistence and budget",
    "Before you act",
    "Editing and artifacts",
    "Hard gates",
    "Project scope",
    "Shell and processes",
    "Remote execution",
    "Currency",
    "Language and expression",
    "Workflow routing",
  ]) {
    assert.ok(workerBlocks.has(kept), `worker must keep "${kept}"`);
  }
  for (const dropped of [
    "Working with the user",
    "Collaboration & delegation",
    "Expression",
    "Deployment verification and test isolation",
  ]) {
    assert.equal(workerBlocks.has(dropped), false, `worker must omit "${dropped}"`);
  }
  assert.equal(
    routes(workerText).has("Dispatching, delivery chains, or staged collaboration"),
    false,
  );
  assert.ok(
    Buffer.byteLength(workerText) < Buffer.byteLength(rootText) * 0.65,
    "worker constitution should save substantial prompt bytes",
  );

  // Coordinator keeps Collaboration & delegation while omitting root-only sections.
  const coordBlocks = blocks(coordText);
  assert.ok(coordBlocks.has("Collaboration & delegation"));
  assert.equal(coordBlocks.has("Working with the user"), false);
  assert.equal(coordBlocks.has("Expression"), false);
  assert.equal(coordBlocks.has("Deployment verification and test isolation"), false);

  // Live section registration derives tier from agent header + toolSet.
  const registered = section(apply);
  const workerContext = {
    agent: { session: { header: { parentSession: "root-1", delegationDepth: 1 } } },
    toolSet: { view: () => new Map([["bash", {}]]) },
  };
  const coordContext = {
    agent: { session: { header: { parentSession: "root-1", delegationDepth: 1 } } },
    toolSet: {
      view: () =>
        new Map([
          ["bash", {}],
          ["subagent", {}],
        ]),
    },
  };
  assert.equal(registered.text(workerContext), workerText);
  assert.equal(registered.text(coordContext), coordText);
  assert.equal(registered.text({ agent: { session: { header: {} } } }), rootText);
});
