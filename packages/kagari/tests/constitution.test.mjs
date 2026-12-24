import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { apply, constitutionText, inject, name } from "../lib/plugins/constitution/index.js";
import { INTERACTION_GUIDANCE } from "../lib/plugins/lib/brief.js";
import { resetWaitByDefault, setWaitByDefault } from "../lib/plugins/lib/delegation.js";
import { clearReviewChild, markReviewChild } from "../lib/plugins/lib/review-children.js";
import { SECTION_ORDER } from "../lib/plugins/lib/sections.js";
import { clearAgentTier, markAgentTier } from "../lib/plugins/lib/tier.js";
import { skillsDir } from "../lib/plugins/skills/index.js";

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

/** Split the prompt text into heading -> body blocks. */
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

/** Parse the routing table into trigger -> skill rows. */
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
    for (const [, skillName] of skill.matchAll(/`([a-z][a-z-]*)`/g)) found.add(skillName);
  }
  return [...found];
}

/** Every language name the platform can display. */
function languageNames() {
  const display = new Intl.DisplayNames(["en"], { type: "language" });
  const names = new Set();
  for (let first = 97; first <= 122; first += 1) {
    for (let second = 97; second <= 122; second += 1) {
      const code = String.fromCharCode(first, second);
      const label = display.of(code);
      if (label === undefined || label.toLowerCase() === code) continue;
      if (!/^[A-Za-z][A-Za-z -]*$/.test(label)) continue;
      names.add(label.toLowerCase());
    }
  }
  return [...names];
}

resetWaitByDefault();
const text = constitutionText({ waitByDefault: true });

test("registers one unified constitution section as the sole preset policy/discipline layer", () => {
  resetWaitByDefault();
  const registered = section(apply);
  assert.equal(name, "kagari-constitution");
  assert.deepEqual(inject, ["systemPrompt"]);
  assert.equal(registered.name, "kagari:constitution");
  assert.equal(registered.order, SECTION_ORDER.constitution);
  assert.equal(typeof registered.text, "function", "the section reads the live text");
  assert.equal(registered.text(), constitutionText({ waitByDefault: true }));
});

/**
 * Digest of the persistence section as reviewed.
 * Must stay verbatim byte-for-byte unless intentionally re-reviewed.
 */
const PERSISTENCE_SHA256 = "c5163bbcfbeaf18636b82a919fd5e680acb79b39dba41dee0e53b3ff6f5b60f2";

/** Load-bearing rule anchors for every top-level section in the L0 view. */
const ANCHORS = {
  "kagari constitution": [/ships with the preset/i, /single portable layer/i],
  "Hierarchy and your role": [
    /L0 \(Root Lead\)/i,
    /L1 \(Coordinator\)/i,
    /L2 \(Leaf Worker\)/i,
    /Sidecar \(inspector \/ infra\)/i,
    /Your active role — L0 \(Root Lead\)/i,
  ],
  "Scope and precedence": [
    /Host-enforced policy/i,
    /never repeal a rule/i,
    /`CONFLICT:` with both sources/i,
  ],
  "Evidence and honesty": [
    /passing linter is not runtime behavior/i,
    /Output is evidence/i,
    /token usage or context pressure/i,
    /estimate human time/i,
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
  "Before you act": [
    /Inspect, then judge/i,
    /"undecidable" into "decidable"/i,
    /Break debug spirals/i,
  ],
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
    /Durable teammates, not disposable scripts/i,
    /PARALLEL_SUGGESTION:/i,
    /questions never reach the user verbatim/i,
    /Model economics and handoff boundaries/i,
    /default unlimited model pool/i,
    /scarce strong model pool/i,
    /Anti-lossy-handoff/i,
    /Choose the carrier before writing a prompt/i,
    /Multi-tier delegation follows the session hierarchy/i,
    /Same-turn fan-out/i,
    /Heavy shared resources/i,
    /persona and skill text are not loaded automatically/i,
    /git-workflow\/pr-review\.md/i,
    /Agent Teams stays enabled on L0 and L1/i,
    /In plan mode, write the task graph into the spec/i,
    /subagent\(\{ prompt, task_id \}\)/i,
    /expected_revision` from the `subagent` result/i,
    /write_scopes` is advisory, not a filesystem lock/i,
    /Review is a separate carrier by construction/i,
    /touches more than one file/i,
    /changes a test or a contract/i,
    /cannot be undone by one command/i,
    /below all three the author reviews alone/i,
    /two axes, two corpora/i,
    /reviewer.*code-quality-reviewer/i,
    /union of blocking and should-fix findings/i,
    /strictest verdict/i,
    /single-model twin/i,
    /never reported as the gate passed/i,
  ],
  "Execution & runtime discipline": [
    /Goal pause & complete gates/i,
    /read-only Sidecar reviewer/i,
    /Async first, never poll/i,
    /job_output\(\{ job_id, match \}\)/i,
    /foreground budget is fixed at 60 seconds/i,
    /`promoted` result is your own mistake/i,
    /Never wrap commands in `timeout`/i,
    /code_structure/i,
    /tool_search/i,
  ],
  "Language and expression": [
    /Reply in Chinese by default/i,
    /Reason in English whatever the reply language/i,
    /Answer or act first/i,
    /State a failure matter-of-factly/i,
  ],
  Expression: [
    /Understand the reader/i,
    /make completed wins visible/i,
    /Suppress tangents/i,
    /Cap final-response lists to ~5 ranked items/i,
    /Question shape/i,
    /Before sending/i,
  ],
  "Hard gates": [/explicit authorization/i, /`rm -rf \/`/i, /`killall`/i],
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

function bodyOf(source, heading) {
  return blocks(source).get(heading).replace(/\s+/g, " ");
}

function sectionDigest(source, heading) {
  return createHash("sha256").update(blocks(source).get(heading)).digest("hex");
}

test("every section carries its load-bearing rule", () => {
  const bodies = blocks(text);

  assert.deepEqual(
    [...bodies.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.keys(ANCHORS).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    "every heading needs an anchor set, and every anchor set needs its heading",
  );
  for (const [heading, patterns] of Object.entries(ANCHORS)) {
    const body = bodyOf(text, heading);
    for (const pattern of patterns) {
      assert.match(body, pattern, `section "${heading}" lost its rule: ${pattern}`);
    }
  }
  assert.ok(text.replace(/\s+/g, " ").includes(INTERACTION_GUIDANCE.replace(/\s+/g, " ")));
});

test("the persistence anchors fail on a weakened rule", () => {
  const sec = "Persistence and budget";
  const body = bodyOf(text, sec);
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
      !ANCHORS[sec].every((pattern) => pattern.test(weakened)),
      `the anchors accept a weakened rule: ${why}`,
    );
  }
});

test("the persistence section matches the digest it was reviewed at", () => {
  const sec = "Persistence and budget";
  assert.equal(
    sectionDigest(text, sec),
    PERSISTENCE_SHA256,
    "the section text changed; review the diff, then update PERSISTENCE_SHA256",
  );
  const raw = blocks(text).get(sec);
  const indented = raw.replace(/^(?=.)/gm, "    ");
  const mutated = text.replace(raw, indented);
  assert.notEqual(mutated, text);
  assert.equal(bodyOf(mutated, sec), bodyOf(text, sec));
  assert.notEqual(sectionDigest(mutated, sec), PERSISTENCE_SHA256);
});

test("wait posture is advisory and switches with waitByDefault", () => {
  const waiting = constitutionText({ waitByDefault: true }).replace(/\s+/g, " ");
  const async = constitutionText({ waitByDefault: false }).replace(/\s+/g, " ");
  assert.match(
    waiting,
    /when a spawn leaves no independent work to advance, wait with `wait_agent`/i,
  );
  assert.match(async, /after a spawn, continue independent work immediately/i);
  assert.doesNotMatch(waiting, /after a spawn, continue independent work immediately/i);
  assert.doesNotMatch(async, /when a spawn leaves no independent work to advance/i);
  setWaitByDefault(true);
  assert.equal(section(apply).text(), constitutionText({ waitByDefault: true }));
  resetWaitByDefault();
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
    "Locating files, definitions, or references; AST syntax search": "`code-search`",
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

test("strips harness:identity, isolates sidecar:infra, preserves L0 prefix for sidecar:inspector, and resolves optional routes", async () => {
  assert.equal(routes(text).has("Credentials or secrets in a command"), false);
  const withSecrets = constitutionText({
    availableSkills: new Set(["secrets"]),
    waitByDefault: false,
  });
  assert.equal(routes(withSecrets).get("Credentials or secrets in a command"), "`secrets`");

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

  const baseSections = [
    {
      name: "harness:identity",
      order: -1000,
      text: "You are an AI agent powered by DeepSeek Harness.",
    },
    { name: "deployment:persona-prefix", order: 0, text: "You are kagari." },
    { name: registered.name, order: registered.order, text: registered.text() },
  ];

  // L0 root: strips harness:identity, keeps persona-prefix & constitution with optional route.
  const rootAssembled = await assembleHandler({ sections: baseSections }, {}, async () => ({
    sections: baseSections,
  }));
  assert.equal(
    rootAssembled.sections.some((s) => s.name === "harness:identity"),
    false,
    "harness:identity must be stripped in kagari sessions",
  );
  assert.equal(
    rootAssembled.sections.some((s) => s.name === "deployment:persona-prefix"),
    true,
  );
  const rootConst = rootAssembled.sections.find((s) => s.name === "kagari:constitution");
  assert.equal(routes(rootConst.text).get("Credentials or secrets in a command"), "`secrets`");

  // Sidecar infra (mnemon-*): drops ONLY kagari:constitution, preserving
  // deployment:persona-prefix (which dsh-mnemon shadows with its review
  // instructions, requestId, and mnemon_subagent_result schema) and harness:identity.
  const mnemonSections = [
    baseSections[0],
    {
      name: "deployment:persona-prefix",
      order: 0,
      text: "You are Mnemon's idle reviewer. Call mnemon_subagent_result with requestId=req-123.",
    },
    baseSections[2],
  ];
  const infraAssembled = await assembleHandler(
    { sections: mnemonSections },
    { agent: { id: "mnemon-review-v1-abc", session: { header: {} } } },
    async () => ({ sections: mnemonSections }),
  );
  assert.deepEqual(
    infraAssembled.sections.map((s) => s.name),
    ["harness:identity", "deployment:persona-prefix"],
  );
  assert.match(
    infraAssembled.sections.find((s) => s.name === "deployment:persona-prefix").text,
    /requestId=req-123/,
  );

  // Sidecar inspector (goal-review): keeps L0 prefix verbatim for prompt KV-Cache reuse.
  markReviewChild("inspector-1", "pause");
  try {
    const inspectorAssembled = await assembleHandler(
      { sections: baseSections },
      { agent: { id: "inspector-1", session: { header: { parentSession: "root-1" } } } },
      async () => ({ sections: baseSections }),
    );
    const inspectorConst = inspectorAssembled.sections.find(
      (s) => s.name === "kagari:constitution",
    );
    assert.equal(inspectorConst.text, rootConst.text);
  } finally {
    clearReviewChild("inspector-1");
  }
});

test("stays portable: no absolute paths, endpoints, accounts, vendor names, or CJK", () => {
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
  assert.doesNotMatch(text, /subagents\/README\.md/, "unreadable sibling path leaked");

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
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ["chinese", "english"],
    "the expression section names only the reply language and the artifact language",
  );

  const lowered = text.toLowerCase();
  assert.doesNotMatch(
    text,
    /\bkanon\b/i,
    "constitution leaked standalone private service name: kanon",
  );
  for (const token of [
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

// Anti-rot per-tier byte ceilings (PROMPT_ARCHITECTURE.md).
// Trimmed after moving mechanical schema defaults to tool schemas and situational
// hints to JIT `additionalContexts`: locked well below the previous 23/20/13 KiB caps.
test("enforces anti-rot per-tier byte ceilings for L0, L1, and L2", () => {
  const rootBytes = Buffer.byteLength(constitutionText({ tier: "L0", waitByDefault: false }));
  const coordBytes = Buffer.byteLength(constitutionText({ tier: "L1", waitByDefault: false }));
  const workerBytes = Buffer.byteLength(constitutionText({ tier: "L2", waitByDefault: false }));
  assert.ok(
    rootBytes <= 18432,
    `L0 unified constitution grew to ${rootBytes} bytes (cap 18432); trim redundancy or move situational detail to JIT context/skills`,
  );
  assert.ok(
    coordBytes <= 16384,
    `L1 coordinator constitution grew to ${coordBytes} bytes (cap 16384)`,
  );
  assert.ok(
    workerBytes <= 11264,
    `L2 worker constitution grew to ${workerBytes} bytes (cap 11264)`,
  );
  assert.ok(workerBytes < rootBytes * 0.65, "L2 view should save substantial bytes vs L0");
});

test("explicit L0 / L1 / L2 / Sidecar tiering isolates views and identity banners", () => {
  resetWaitByDefault();
  const rootText = constitutionText({ tier: "root", waitByDefault: true });
  const coordText = constitutionText({ tier: "coordinator", waitByDefault: true });
  const workerText = constitutionText({ tier: "worker", waitByDefault: true });

  assert.equal(rootText, text);
  assert.equal(constitutionText({ tier: "L0", waitByDefault: true }), rootText);
  assert.equal(constitutionText({ tier: "L1", waitByDefault: true }), coordText);
  assert.equal(constitutionText({ tier: "L2", waitByDefault: true }), workerText);
  assert.equal(constitutionText({ tier: "sidecar:inspector", waitByDefault: true }), rootText);
  assert.equal(constitutionText({ tier: "sidecar:infra", waitByDefault: true }), "");

  // Active role identity banners differ accurately per tier.
  assert.match(rootText, /Your active role — L0 \(Root Lead\)/);
  assert.match(coordText, /Your active role — L1 \(Coordinator\)/);
  assert.match(workerText, /Your active role — L2 \(Leaf Worker\)/);

  // Worker keeps core invariants + Upward collaboration (with PARALLEL_SUGGESTION)
  // and drops root/lead-only sections.
  const workerBlocks = blocks(workerText);
  assert.equal(sectionDigest(workerText, "Persistence and budget"), PERSISTENCE_SHA256);
  assert.ok(workerBlocks.has("Upward collaboration"));
  assert.match(workerBlocks.get("Upward collaboration"), /PARALLEL_SUGGESTION:/);
  assert.match(workerBlocks.get("Upward collaboration"), /Durable teammate, not a one-shot script/);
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
  // Worker deferred group listing includes git/media/skills/lsp and omits WORKER_HIDDEN_GROUPS.
  const workerExec = workerBlocks.get("Execution & runtime discipline");
  for (const group of ["`git`", "`media`", "`skills`", "`lsp`"]) {
    assert.ok(workerExec.includes(group), `worker should list deferred group ${group}`);
  }
  for (const hidden of ["`schedule`", "`workflow`", "`recall`", "`schedule_create`"]) {
    assert.equal(
      workerExec.includes(hidden),
      false,
      `worker must omit WORKER_HIDDEN_GROUPS entry ${hidden}`,
    );
  }
  // Root documents stateful Python REPL, ask_user_question 120s auto-select, and memory/recall tools.
  assert.match(rootText, /language: "python", stateful: true/);
  assert.match(rootText, /ask_user_question.*Option 0.*120s/i);
  assert.match(rootText, /`mnemon_recall`/);
  assert.match(rootText, /`kanon_search`/);
  assert.match(rootText, /`tool_search\("recall"\)` -> `session_recall`/);

  // Coordinator keeps Collaboration & delegation + Team coordination while omitting root-only sections.
  const coordBlocks = blocks(coordText);
  assert.ok(coordBlocks.has("Collaboration & delegation"));
  assert.equal(coordBlocks.has("Upward collaboration"), false);
  assert.equal(coordBlocks.has("Working with the user"), false);
  assert.equal(coordBlocks.has("Expression"), false);
  assert.equal(coordBlocks.has("Deployment verification and test isolation"), false);
  assert.match(coordBlocks.get("Execution & runtime discipline"), /\*\*Escalate upward:\*\*/);
  assert.doesNotMatch(
    blocks(rootText).get("Execution & runtime discipline"),
    /\*\*Escalate upward:\*\*/,
  );

  // Explicit tier marks override ambient maxDepth / toolSet ambiguity.
  const registered = section(apply);
  markAgentTier("explicit-l2", "worker");
  markAgentTier("explicit-l1", "coordinator");
  try {
    // Even if a stale toolSet happens to include `subagent`, an explicitly marked L2 stays L2!
    const markedWorkerCtx = {
      agent: {
        id: "explicit-l2",
        session: { header: { parentSession: "root-1", delegationDepth: 1 } },
      },
      toolSet: { view: () => new Map([["subagent", {}]]) },
    };
    const markedCoordCtx = {
      agent: {
        id: "explicit-l1",
        session: { header: { parentSession: "root-1", delegationDepth: 1 } },
      },
    };
    assert.equal(registered.text(markedWorkerCtx), workerText);
    assert.equal(registered.text(markedCoordCtx), coordText);
    assert.equal(registered.text({ agent: { session: { header: {} } } }), rootText);
  } finally {
    clearAgentTier("explicit-l2");
    clearAgentTier("explicit-l1");
  }
});

test("rlMode renders a compact <= 4 KiB RL engineering constitution free of human-UI/24x7/ask-user prose", async () => {
  const rlText = constitutionText({ rlMode: true });
  const rlBytes = Buffer.byteLength(rlText);
  assert.ok(rlBytes > 500, "RL constitution must contain substantive engineering guidance");
  assert.ok(rlBytes <= 4096, `RL constitution exceeded 4 KiB cap: ${rlBytes} bytes`);

  // Must omit interactive human/24x7/worklog/ask-user/Chinese-default prose and CJK.
  for (const forbidden of [
    /24\/7|24x7/i,
    /free token|no token ceiling/i,
    /ask_user_question|ask the superior|owner attention/i,
    /worklog/i,
    /\bChinese\b/i,
    /Understand the reader|Cap final-response lists/i,
    /[\u4e00-\u9fff]/,
    /\/root\//,
  ]) {
    assert.doesNotMatch(rlText, forbidden, `RL constitution leaked forbidden prose: ${forbidden}`);
  }

  // Must encode core RL engineering, verification, hygiene, and lossless recall rules.
  for (const required of [
    /edit_and_run/i,
    /Never modify, weaken, skip, or relax existing tests/i,
    /happy-path-only/i,
    /property or round-trip tests/i,
    /scaling and performance/i,
    /explicit timeouts and output limits/i,
    /job_output\(\{ job_id, wait: true \}\)/,
    /`pkill`.*`killall`/i,
    /xargs -P96/,
    /\/tmp\/\*/,
    /background daemons/i,
    /obs_recall/,
    /kagari_evidence_receipt_v1/,
  ]) {
    assert.match(rlText, required, `RL constitution missed required rule: ${required}`);
  }

  // Infrastructure sidecars still receive empty text in rlMode.
  assert.equal(constitutionText({ tier: "sidecar:infra", rlMode: true }), "");

  // Plugin apply({ rlMode: true }) wires RL text and strips harness:identity without querying skills.
  let skillsCalled = false;
  let assembleHandler;
  let registered;
  apply(
    {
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
              skillsCalled = true;
              return { complete: true, skills: [] };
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
    },
    { rlMode: true },
  );

  assert.equal(registered.text(), rlText);
  const assembled = await assembleHandler(
    { sections: [] },
    {},
    async () => ({
      sections: [
        { name: "harness:identity", order: -1000, text: "Generic identity." },
        { name: "deployment:persona-prefix", order: 0, text: "You are Kagari RL." },
        { name: "kagari:constitution", order: SECTION_ORDER.constitution, text: "stale" },
      ],
    }),
  );
  assert.equal(skillsCalled, false, "rlMode should not pay async skill-snapshot overhead");
  assert.deepEqual(
    assembled.sections.map((s) => s.name),
    ["deployment:persona-prefix", "kagari:constitution"],
  );
  assert.equal(assembled.sections[1].text, rlText);
});
