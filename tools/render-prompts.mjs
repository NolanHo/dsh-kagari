#!/usr/bin/env node
/**
 * Real assembled system prompt snapshot & invariant verification tool.
 *
 * Mounts the real built kagari prompt contributors (`persona` from
 * `agent.cordis.yml`, `kagari-constitution`, `kagari-bash`, `kagari-jobs`,
 * `kagari-tool-gate`, `kagari-web-search`, `kagari-skills`) and executes
 * `system-prompt/assemble` waterfall handlers across all 5 runtime tiers
 * (`L0`, `L1`, `L2`, `sidecar:inspector`, `sidecar:infra`) for both `kagari`
 * and `kagari-ptc`.
 *
 * Works standalone without requiring a sibling `deepseek-harness` checkout.
 *
 * Usage:
 *   node tools/render-prompts.mjs                 # print tier/section table
 *   node tools/render-prompts.mjs --check         # assert KV-Cache & isolation invariants
 *   node tools/render-prompts.mjs --out /tmp/dir  # write Markdown prompt snapshots
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRESET_LIB = join(ROOT, "packages", "kagari", "lib", "preset.js");

if (!existsSync(PRESET_LIB)) {
  console.error("render-prompts: built artifacts missing; run `pnpm build` first.");
  process.exit(1);
}

/** Standard DSH section order numbers mirroring `@deepseek-ai/dsh-system-prompt`. */
const SECTION_ORDERS = Object.freeze({
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  PLAN_POLICY: 500,
  TEAM_POLICY: 600,
  PTC_ONLY: 800,
  TOOL_BASH: 1000,
  TOOL_JOBS: 1600,
  TOOL_WEB_SEARCH: 2000,
  TOOLS_SDK: 5000,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
});

const HARNESS_IDENTITY_TEXT = "You are an AI agent powered by DeepSeek Harness.";
const PTC_ONLY_TEXT =
  "`run_code` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.";

/** Hard byte budgets documented in `packages/kagari/PROMPT_ARCHITECTURE.md`. */
const BYTE_CAPS = Object.freeze({
  personaPrefix: 600,
  L0: 18 * 1024,
  L1: 16 * 1024,
  L2: 11 * 1024,
});

/** Portable leak/secret patterns that must never appear in assembled prompts. */
const LEAK_RULES = Object.freeze([
  {
    label: "host machine path",
    re: /(?:^|[\s(`"'])(?:\/Users\/|\/home\/|\/root\/|\/data\/user\/)[A-Za-z0-9._-]+/,
  },
  {
    label: "loopback endpoint",
    re: /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?\b/i,
  },
  {
    label: "API key / token prefix",
    re: /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    label: "private key header",
    re: new RegExp("-----BEGIN [A-Z ]*" + "PRIVATE KEY-----"),
  },
  {
    label: "uninterpolated prompt variable",
    re: /\{\{[a-z][a-z0-9_]*\}\}/,
  },
]);

const TIER_SPECS = Object.freeze([
  {
    label: "L0",
    tierKey: "root",
    fileSlug: "L0",
    agent: {
      id: "prompt-snapshot-root",
      session: {
        header: { id: "prompt-snapshot-root", delegationDepth: 0 },
        snapshotEvents: () => [],
      },
    },
  },
  {
    label: "L1",
    tierKey: "coordinator",
    fileSlug: "L1",
    agent: {
      id: "prompt-snapshot-coordinator",
      session: {
        header: {
          id: "prompt-snapshot-coordinator",
          parentSession: "prompt-snapshot-root",
          delegationDepth: 1,
          tier: "coordinator",
        },
        snapshotEvents: () => [],
      },
    },
  },
  {
    label: "L2",
    tierKey: "worker",
    fileSlug: "L2",
    agent: {
      id: "prompt-snapshot-worker",
      session: {
        header: {
          id: "prompt-snapshot-worker",
          parentSession: "prompt-snapshot-root",
          delegationDepth: 1,
          tier: "worker",
        },
        snapshotEvents: () => [],
      },
    },
  },
  {
    label: "sidecar:inspector",
    tierKey: "sidecar:inspector",
    fileSlug: "sidecar-inspector",
    agent: {
      id: "prompt-snapshot-inspector",
      session: {
        header: {
          id: "prompt-snapshot-inspector",
          parentSession: "prompt-snapshot-root",
          delegationDepth: 1,
        },
        snapshotEvents: () => [],
      },
    },
  },
  {
    label: "sidecar:infra",
    tierKey: "sidecar:infra",
    fileSlug: "sidecar-infra",
    agent: {
      id: "mnemon-snapshot-infra",
      session: {
        header: { id: "mnemon-snapshot-infra", delegationDepth: 0 },
        snapshotEvents: () => [],
      },
    },
  },
]);

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseCliArgs(argv) {
  let check = false;
  let outDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
      continue;
    }
    if (arg === "--out") {
      const next = argv[i + 1]?.trim();
      if (next === undefined || next === "" || next.startsWith("-")) {
        throw new Error("render-prompts: --out requires a directory path");
      }
      outDir = resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length).trim();
      if (value === "" || value.startsWith("-")) {
        throw new Error("render-prompts: --out requires a directory path");
      }
      outDir = resolve(value);
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node tools/render-prompts.mjs [--check] [--out <dir>]\n" +
          "  default       print tier-by-tier section table & parity summary\n" +
          "  --check       assert KV-Cache parity, sidecar isolation, caps, and zero leaks\n" +
          "  --out <dir>   write Markdown snapshots for kagari & kagari-ptc tiers",
      );
      process.exit(0);
    }
    throw new Error(`render-prompts: unknown argument "${arg}"`);
  }
  return { check, outDir };
}

/** Deterministic code-unit ordering matching DSH `SystemPrompt`. */
function compareSections(left, right) {
  if (left.order !== right.order) return left.order - right.order;
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

/** Flatten nested `cordis:group` preset rows. */
function flattenRows(rows, out = []) {
  for (const row of rows) {
    out.push(row);
    if (Array.isArray(row?.config)) flattenRows(row.config, out);
  }
  return out;
}

/**
 * Render deterministic standalone TypeScript SDK declarations for `kagari-ptc`.
 * Note: covers only the prompt-contributing tool plugins mounted in this
 * standalone harness (`bash`, `jobs`, `tool-gate`, `web-search`); full 19-tool
 * PTC SDK codegen is verified by `tools/runtime-smoke.mjs`.
 */
function renderStandalonePtcSdk(toolDefs) {
  const sorted = [...toolDefs].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const lines = [
    "## Writing code for run_code",
    "",
    "Program-only SDK bindings:",
    "```ts",
    "declare const tools: {",
  ];
  for (const def of sorted) {
    const props = Object.keys(def.parameters?.properties ?? {}).sort();
    const sig = props.length === 0 ? "Record<string, never>" : `{ ${props.join(", ")} }`;
    lines.push(`  ${def.name}(args: ${sig}): Promise<unknown>;`);
  }
  lines.push("};", "```");
  return lines.join("\n");
}

/**
 * Create a self-contained DSH-faithful prompt assembly harness implementing
 * `SystemPrompt.section`, `SystemPrompt.getSectionOrder`, `tools.register`,
 * `skills.registerProvider/snapshot`, and `system-prompt/assemble` waterfalls.
 */
function createPromptHarness() {
  const sections = new Map();
  const tools = new Map();
  const deniedByAgent = new WeakMap();
  const skillProviders = [];
  const assembleHandlers = [];
  const eventListeners = new Map();
  const disposers = [];

  const systemPrompt = {
    getSectionOrder(key) {
      return SECTION_ORDERS[key];
    },
    section(entry) {
      if (!Number.isFinite(entry.order)) {
        throw new TypeError(`prompt section "${entry.name}" order must be finite`);
      }
      sections.set(entry.name, entry);
      return () => {
        if (sections.get(entry.name) === entry) sections.delete(entry.name);
      };
    },
    async assemble(context = {}) {
      const ordered = [...sections.values()].sort(compareSections);
      const initial = {
        sections: ordered.map((entry) => ({
          name: entry.name,
          order: entry.order,
          text: typeof entry.text === "function" ? entry.text(context) : entry.text,
          ...(entry.interpolate !== undefined ? { interpolate: entry.interpolate } : {}),
        })),
        contexts: [],
        variables: {},
      };

      const dispatch = (index, current) => {
        if (index >= assembleHandlers.length) return Promise.resolve(current);
        const handler = assembleHandlers[index];
        return Promise.resolve(handler(current, context, () => dispatch(index + 1, current)));
      };

      const transformed = await dispatch(0, initial);
      const orderByName = new Map(ordered.map((entry) => [entry.name, entry.order]));
      const renderedSections = (transformed?.sections ?? [])
        .filter((entry) => typeof entry?.text === "string" && entry.text.length > 0)
        .map((entry) => ({
          name: entry.name,
          order: typeof entry.order === "number" ? entry.order : (orderByName.get(entry.name) ?? 0),
          text: entry.text,
          bytes: utf8Bytes(entry.text),
        }));

      const fullPrompt = renderedSections.map((entry) => entry.text).join("\n\n");
      return {
        sections: renderedSections,
        fullPrompt,
        totalBytes: utf8Bytes(fullPrompt),
        sha256: sha256(fullPrompt),
      };
    },
  };

  const skillsService = {
    registerProvider(factory) {
      const provider = factory();
      skillProviders.push(provider);
      return () => {
        const idx = skillProviders.indexOf(provider);
        if (idx !== -1) skillProviders.splice(idx, 1);
      };
    },
    async snapshot() {
      const collected = [];
      for (const provider of skillProviders) {
        const items = await provider.list();
        collected.push(...items);
      }
      return { skills: collected, complete: true };
    },
  };

  const isToolDenied = (toolName, scope) => {
    if (scope === undefined || scope === null || typeof scope !== "object") return false;
    const denied = deniedByAgent.get(scope);
    return denied !== undefined && denied.has(toolName);
  };

  const toolsService = {
    register(definition) {
      tools.set(definition.name, definition);
      return () => {
        if (tools.get(definition.name) === definition) tools.delete(definition.name);
      };
    },
    get(toolName, scope) {
      const def = tools.get(toolName);
      if (def === undefined) return undefined;
      return isToolDenied(toolName, scope) ? undefined : def;
    },
    getAll(scope) {
      const visible = [];
      for (const def of tools.values()) {
        if (!isToolDenied(def.name, scope)) visible.push(def);
      }
      return visible;
    },
    restrict() {
      return () => {};
    },
  };

  const services = new Map([
    ["systemPrompt", systemPrompt],
    ["skills", skillsService],
    ["tools", toolsService],
    ["workingDirectory", { ensure: async () => ROOT }],
  ]);

  const ctx = {
    get(key) {
      return services.get(key);
    },
    provide(key, value) {
      services.set(key, value);
    },
    effect(run) {
      const dispose = run();
      if (typeof dispose === "function") disposers.push(dispose);
      return typeof dispose === "function" ? dispose : () => {};
    },
    on(event, listener) {
      if (event === "system-prompt/assemble") {
        assembleHandlers.push(listener);
        return () => {
          const idx = assembleHandlers.indexOf(listener);
          if (idx !== -1) assembleHandlers.splice(idx, 1);
        };
      }
      const list = eventListeners.get(event) ?? [];
      list.push(listener);
      eventListeners.set(event, list);
      return () => {
        const idx = list.indexOf(listener);
        if (idx !== -1) list.splice(idx, 1);
      };
    },
    async emitAgentCreated(agent) {
      for (const listener of eventListeners.get("agent/created") ?? []) {
        await listener({ agent, source: "user" });
      }
    },
    attachScopedAgent(baseAgent) {
      const denied = new Set();
      const scoped = {
        ...baseAgent,
        ctx: {
          tools: {
            restrict({ deny = [] }) {
              for (const toolName of deny) denied.add(toolName);
              return () => {
                for (const toolName of deny) denied.delete(toolName);
              };
            },
          },
        },
      };
      deniedByAgent.set(scoped, denied);
      return scoped;
    },
    systemPrompt,
    skills: skillsService,
    tools: toolsService,
    agents: { get: () => undefined, list: () => [] },
    shell: {},
    shellEnv: { resolve: () => ({}), collect: () => ({}) },
    workingDirectory: { ensure: async () => ROOT },
    jobs: {
      start: () => "prompt-job",
      list: () => [],
      attachController: () => () => {},
      events: { subscribe: () => () => {} },
    },
    web: {
      searchProviders: new Map(),
      listProviders: () => ({ search: [] }),
      search: async () => ({ sources: [], truncated: false }),
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    disposeAll() {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // Best-effort cleanup.
        }
      }
    },
  };

  return ctx;
}

/** Assemble all 5 runtime tiers for one loaded preset definition. */
async function assemblePreset(preset, plugins) {
  const ctx = createPromptHarness();
  try {
    // 1. DSH core identity opener (`harness:identity`, order -1000).
    ctx.systemPrompt.section({
      name: "harness:identity",
      order: SECTION_ORDERS.HARNESS_IDENTITY,
      text: HARNESS_IDENTITY_TEXT,
    });

    // 2. Real `persona` prefix from `agent.cordis.yml` (`deployment:persona-prefix`, order 0).
    const flat = flattenRows(preset.plugins);
    const personaRow = flat.find((row) => row?.id === "persona");
    const personaPrefix =
      typeof personaRow?.config?.prefix === "string" ? personaRow.config.prefix : "";
    ctx.systemPrompt.section({
      name: "deployment:persona-prefix",
      order: SECTION_ORDERS.DEPLOYMENT_PERSONA_PREFIX,
      text: personaPrefix,
    });

    // 3. Mount real kagari prompt/tool plugins with their preset row configs.
    const configOf = (id) => flat.find((row) => row?.id === id)?.config;
    plugins.skills.apply(ctx, configOf("kagari-skills"));
    plugins.constitution.apply(ctx);
    plugins.bash.apply(ctx, configOf("kagari-bash"));
    plugins.jobs.apply(ctx, configOf("kagari-jobs"));
    plugins.toolGate.apply(ctx, configOf("kagari-tool-gate"));
    plugins.webSearch.apply(ctx, configOf("kagari-web-search"));

    // 4. For `kagari-ptc`, register PTC root registry prompt sections (`tools:ptc-only` + `tools:sdk`).
    const isPtc = flat.some((row) => row?.id === "tool-registry-ptc");
    if (isPtc) {
      ctx.systemPrompt.section({
        name: "tools:ptc-only",
        order: SECTION_ORDERS.PTC_ONLY,
        text: PTC_ONLY_TEXT,
        interpolate: false,
      });
      ctx.systemPrompt.section({
        name: "tools:sdk",
        order: SECTION_ORDERS.TOOLS_SDK,
        text: (context) =>
          renderStandalonePtcSdk(ctx.tools.getAll(context?.scope ?? context?.agent)),
        interpolate: false,
      });
    }

    const tiers = new Map();
    for (const spec of TIER_SPECS) {
      const scopedAgent = ctx.attachScopedAgent(spec.agent);
      await ctx.emitAgentCreated(scopedAgent);
      const assembled = await ctx.systemPrompt.assemble({
        agent: scopedAgent,
        scope: scopedAgent,
      });
      tiers.set(spec.label, { spec, ...assembled });
    }
    return { presetId: preset.id, isPtc, tiers };
  } finally {
    ctx.disposeAll();
  }
}

/** Print a concise tier-by-tier section table and invariant status lines. */
function printSummary(results) {
  for (const result of results) {
    console.log(`\n=== ${result.presetId} ===`);
    console.log(
      `${"Tier".padEnd(19)} ${"Total".padStart(8)}  ${"SHA-256 (12)".padEnd(12)}  Sections (order:bytes)`,
    );
    console.log("-".repeat(96));
    for (const spec of TIER_SPECS) {
      const entry = result.tiers.get(spec.label);
      const sectionList = entry.sections
        .map((sec) => `${sec.name}(${sec.order}:${sec.bytes}B)`)
        .join(", ");
      console.log(
        `${spec.label.padEnd(19)} ${`${entry.totalBytes}B`.padStart(8)}  ${entry.sha256.slice(0, 12)}  ${sectionList}`,
      );
    }
    const l0 = result.tiers.get("L0");
    const inspector = result.tiers.get("sidecar:inspector");
    const infra = result.tiers.get("sidecar:infra");
    const kvParity = l0.sha256 === inspector.sha256;
    const infraHasConstitution = infra.sections.some((sec) => sec.name === "kagari:constitution");
    const infraHasPersona = infra.sections.some((sec) => sec.name === "deployment:persona-prefix");
    const taskTiersStripIdentity = ["L0", "L1", "L2", "sidecar:inspector"].every(
      (label) => !result.tiers.get(label).sections.some((sec) => sec.name === "harness:identity"),
    );
    console.log(
      `  KV-Cache parity (L0 === sidecar:inspector): ${kvParity ? "MATCH" : "MISMATCH"} (${l0.sha256.slice(0, 12)})`,
    );
    console.log(
      `  sidecar:infra isolation: constitution=${infraHasConstitution ? "PRESENT (FAIL)" : "omitted"}, persona-prefix=${infraHasPersona ? "kept" : "MISSING (FAIL)"}`,
    );
    console.log(
      `  harness:identity stripped on task/inspector tiers: ${taskTiersStripIdentity ? "yes" : "NO (FAIL)"}`,
    );
  }
}

/** Write clean Markdown snapshots for every preset and tier into `outDir`. */
function writeSnapshots(results, outDir) {
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const result of results) {
    for (const spec of TIER_SPECS) {
      const entry = result.tiers.get(spec.label);
      const filename = `${result.presetId}-${spec.fileSlug}.md`;
      const fullPath = join(outDir, filename);
      const tableRows = entry.sections.map(
        (sec) => `| \`${sec.name}\` | ${sec.order} | ${sec.bytes} |`,
      );
      const markdown = [
        `<!-- preset: ${result.presetId} | tier: ${spec.label} (${spec.tierKey}) | bytes: ${entry.totalBytes} | sha256: ${entry.sha256} -->`,
        "",
        "| Section | Order | Bytes |",
        "| --- | ---: | ---: |",
        ...tableRows,
        "",
        "---",
        "",
        entry.fullPrompt,
        "",
      ].join("\n");
      writeFileSync(fullPath, markdown, "utf8");
      written.push(filename);
    }
  }
  console.log(`\nrender-prompts: wrote ${written.length} Markdown snapshots to ${outDir}`);
}

/** Validate all KV-Cache, isolation, budget, and leak invariants. */
function checkInvariants(results) {
  const problems = [];

  const loadedIds = results.map((result) => result.presetId);
  for (const requiredPreset of ["kagari", "kagari-ptc"]) {
    if (!loadedIds.includes(requiredPreset)) {
      problems.push(
        `missing required preset "${requiredPreset}" (loaded: ${loadedIds.join(", ")})`,
      );
    }
  }

  for (const result of results) {
    const prefix = result.presetId;
    const l0 = result.tiers.get("L0");
    const l1 = result.tiers.get("L1");
    const l2 = result.tiers.get("L2");
    const inspector = result.tiers.get("sidecar:inspector");
    const infra = result.tiers.get("sidecar:infra");

    // 0. Preset-specific PTC section parity (`kagari-ptc` has PTC sections; `kagari` does not).
    for (const spec of TIER_SPECS) {
      const entry = result.tiers.get(spec.label);
      const hasPtcOnly = entry.sections.some((sec) => sec.name === "tools:ptc-only");
      const hasSdk = entry.sections.some((sec) => sec.name === "tools:sdk");
      if (result.isPtc) {
        if (!hasPtcOnly) problems.push(`${prefix}/${spec.label}: missing tools:ptc-only section`);
        if (!hasSdk) problems.push(`${prefix}/${spec.label}: missing tools:sdk section`);
      } else {
        if (hasPtcOnly) problems.push(`${prefix}/${spec.label}: unexpected tools:ptc-only section`);
        if (hasSdk) problems.push(`${prefix}/${spec.label}: unexpected tools:sdk section`);
      }
    }
    if (result.isPtc) {
      const infraSdk = infra.sections.find((sec) => sec.name === "tools:sdk")?.text ?? "";
      if (infraSdk.includes("tool_search(")) {
        problems.push(`${prefix}/sidecar:infra: tools:sdk leaked tool_search to infra sidecar`);
      }
    }

    // 1. Byte-for-byte L0 === sidecar:inspector SHA-256 KV-Cache parity.
    if (l0.sha256 !== inspector.sha256 || l0.fullPrompt !== inspector.fullPrompt) {
      problems.push(
        `${prefix}: L0 (${l0.sha256.slice(0, 12)}) !== sidecar:inspector (${inspector.sha256.slice(0, 12)})`,
      );
    }

    // 2. sidecar:infra omits kagari:constitution and preserves deployment:persona-prefix & harness:identity.
    if (infra.sections.some((sec) => sec.name === "kagari:constitution")) {
      problems.push(`${prefix}: sidecar:infra must omit kagari:constitution`);
    }
    if (!infra.sections.some((sec) => sec.name === "deployment:persona-prefix")) {
      problems.push(`${prefix}: sidecar:infra must preserve deployment:persona-prefix`);
    }
    if (!infra.sections.some((sec) => sec.name === "harness:identity")) {
      problems.push(`${prefix}: sidecar:infra must preserve harness:identity`);
    }

    // 3. harness:identity stripped on L0, L1, L2, and sidecar:inspector.
    for (const label of ["L0", "L1", "L2", "sidecar:inspector"]) {
      const entry = result.tiers.get(label);
      if (entry.sections.some((sec) => sec.name === "harness:identity")) {
        problems.push(`${prefix}/${label}: harness:identity was not stripped`);
      }
      if (!entry.sections.some((sec) => sec.name === "deployment:persona-prefix")) {
        problems.push(`${prefix}/${label}: missing deployment:persona-prefix`);
      }
      if (!entry.sections.some((sec) => sec.name === "kagari:constitution")) {
        problems.push(`${prefix}/${label}: missing kagari:constitution`);
      }
    }

    // 4. Per-tier byte caps & monotonic tier slimming (L2 < L1 < L0).
    const personaSection = l0.sections.find((sec) => sec.name === "deployment:persona-prefix");
    if (personaSection !== undefined && personaSection.bytes > BYTE_CAPS.personaPrefix) {
      problems.push(
        `${prefix}: deployment:persona-prefix is ${personaSection.bytes}B (cap ${BYTE_CAPS.personaPrefix}B)`,
      );
    }
    for (const [label, cap] of [
      ["L0", BYTE_CAPS.L0],
      ["L1", BYTE_CAPS.L1],
      ["L2", BYTE_CAPS.L2],
    ]) {
      const constSec = result.tiers
        .get(label)
        .sections.find((sec) => sec.name === "kagari:constitution");
      if (constSec === undefined) {
        problems.push(`${prefix}/${label}: kagari:constitution section absent`);
      } else if (constSec.bytes > cap) {
        problems.push(
          `${prefix}/${label}: kagari:constitution is ${constSec.bytes}B (cap ${cap}B)`,
        );
      }
    }
    const l0ConstBytes = l0.sections.find((sec) => sec.name === "kagari:constitution")?.bytes ?? 0;
    const l1ConstBytes = l1.sections.find((sec) => sec.name === "kagari:constitution")?.bytes ?? 0;
    const l2ConstBytes = l2.sections.find((sec) => sec.name === "kagari:constitution")?.bytes ?? 0;
    if (!(l2ConstBytes < l1ConstBytes && l1ConstBytes < l0ConstBytes)) {
      problems.push(
        `${prefix}: expected monotonic tier slimming L2 < L1 < L0 (got L2=${l2ConstBytes}B, L1=${l1ConstBytes}B, L0=${l0ConstBytes}B)`,
      );
    }

    // 5. Portability & leak checks across all assembled tiers.
    for (const spec of TIER_SPECS) {
      const entry = result.tiers.get(spec.label);
      for (const rule of LEAK_RULES) {
        const match = rule.re.exec(entry.fullPrompt);
        if (match !== null) {
          problems.push(
            `${prefix}/${spec.label}: matched forbidden ${rule.label}: ${JSON.stringify(match[0])}`,
          );
        }
      }
      for (const sec of entry.sections) {
        if (sec.name === "kagari:constitution" || sec.name === "deployment:persona-prefix") {
          if (/[\u4e00-\u9fff]/.test(sec.text)) {
            problems.push(`${prefix}/${spec.label}: ${sec.name} contains CJK characters`);
          }
        }
      }
    }
  }

  return problems;
}

const { check, outDir } = parseCliArgs(process.argv.slice(2));

const [
  presetMod,
  constitutionMod,
  skillsMod,
  bashMod,
  jobsMod,
  toolGateMod,
  webSearchMod,
  reviewChildrenMod,
] = await Promise.all([
  import(pathToFileURL(PRESET_LIB).href),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "constitution", "index.js"))
      .href
  ),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "skills", "index.js")).href
  ),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "bash", "index.js")).href
  ),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "jobs", "index.js")).href
  ),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "tool-gate", "index.js")).href
  ),
  import(pathToFileURL(join(ROOT, "packages", "web", "search", "lib", "tool.js")).href),
  import(
    pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "lib", "review-children.js"))
      .href
  ),
]);

const plugins = {
  constitution: constitutionMod,
  skills: skillsMod,
  bash: bashMod,
  jobs: jobsMod,
  toolGate: toolGateMod,
  webSearch: webSearchMod,
};

const inspectorSpec = TIER_SPECS.find((spec) => spec.label === "sidecar:inspector");
reviewChildrenMod.markReviewChild(inspectorSpec.agent.id, "complete");

// Isolate `DSH_HOME` so mounting `kagari-bash` never touches the host user's
// `~/.dsh/scratch/ledger.sqlite` or triggers scratch GC against live sessions.
const isolatedDshHome = mkdtempSync(join(tmpdir(), "dsh-kagari-render-prompts-"));
const prevDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = isolatedDshHome;

let results;
try {
  const presets = presetMod.loadPresets();
  results = [];
  for (const preset of presets) {
    results.push(await assemblePreset(preset, plugins));
  }
} finally {
  reviewChildrenMod.clearReviewChild(inspectorSpec.agent.id);
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  rmSync(isolatedDshHome, { recursive: true, force: true });
}

printSummary(results);

if (outDir !== undefined) {
  writeSnapshots(results, outDir);
}

if (check) {
  const problems = checkInvariants(results);
  if (problems.length > 0) {
    console.error("\nrender-prompts: invariant checks failed:");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log("\nrender-prompts: all KV-Cache, isolation, budget, and portability checks passed");
}
