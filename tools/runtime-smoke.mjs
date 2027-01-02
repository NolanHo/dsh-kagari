#!/usr/bin/env node
/**
 * Keyless end-to-end integration smoke against a real DSH 0.3.0-rc.1 runtime.
 *
 * Boots an isolated Cordis + DSH runtime inside a temporary directory (no API
 * keys, no network calls, no mutations outside `os.tmpdir()`) and verifies:
 *   1. Real `kagari` and `kagari-ptc` preset composition and dynamic `import()`
 *      of every resolved `file://` plugin row (including workspace-extracted
 *      `dsh-code-structure`, `dsh-web-search/tool`, and `dsh-session-micro-compact`).
 *   2. Every one of the 19 workspace tools passes real DSH
 *      `assertSupportedJsonSchema()` on both `parameters` and `output.schema`,
 *      plus real PTC TypeScript SDK codegen (`renderToolsSdk`).
 *   3. Real tool execution through DSH's `ToolExecutionPipeline` and
 *      `createSuccessResult()` (closed-schema validation + `deepFreeze`):
 *      `bash` foreground, `bash` admission forbidden/held, `job_list`,
 *      `list_agents`, `code_structure`, and `tool_search`.
 *   4. Real `dsh-better-ptc` singleton service mounts and exempts `"wait_agent"`
 *      and `"job_output"` registered by `kagari-agent-wait` and `kagari-jobs`.
 *   5. Real scripted multi-step DSH `agent-loop` turn executing a real tool
 *      call and settling cleanly to `idle`.
 *
 * When the sibling `deepseek-harness` checkout is absent, prints a skip notice
 * and exits 0 (matching `tools/check-surface.mjs` CI behavior).
 *
 * Usage:
 *   DEEPSEEK_HARNESS_DIR=../deepseek-harness node tools/runtime-smoke.mjs
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HARNESS_DIR =
  process.env.DEEPSEEK_HARNESS_DIR?.trim() || resolve(ROOT, "..", "deepseek-harness");

if (
  !existsSync(join(RAW_HARNESS_DIR, "packages")) ||
  !existsSync(join(RAW_HARNESS_DIR, "vendor", "cordis"))
) {
  console.log(`runtime-smoke: skipped (no deepseek-harness checkout at ${RAW_HARNESS_DIR})`);
  process.exit(0);
}

// Canonicalize symlinks so Node's ESM module cache never loads duplicate
// copies of `@deepseek-ai/cordis` or `@deepseek-ai/dsh-scope` under two paths.
const HARNESS_DIR = realpathSync(RAW_HARNESS_DIR);

const PRESET_LIB = join(ROOT, "packages", "kagari", "lib", "preset.js");
if (!existsSync(PRESET_LIB)) {
  console.error("runtime-smoke: built artifacts missing; run `pnpm build` first.");
  process.exit(1);
}

const EXPECTED_WORKSPACE_TOOLS = Object.freeze([
  "subagent",
  "interrupt_agent",
  "send_message",
  "list_agents",
  "wait_agent",
  "bash",
  "job_output",
  "job_list",
  "job_kill",
  "job_bypass",
  "job_spawn",
  "job_input",
  "web_search",
  "skill_index",
  "tool_search",
  "code_structure",
  "kanon_search",
  "session_recall",
  "shell",
]);

/** Index `@deepseek-ai/*` manifests in the sibling DSH checkout. */
function indexHarnessPackages(harnessDir) {
  const pkgMap = new Map();
  const skip = new Set(["node_modules", "lib", "dist", ".git", "target"]);
  function scan(dir, isWorkspacePkg) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const manifestPath = join(full, "package.json");
      if (existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
          if (typeof manifest.name === "string" && manifest.name.startsWith("@deepseek-ai/")) {
            pkgMap.set(manifest.name, { dir: full, manifest, isWorkspacePkg });
          }
        } catch {
          // Ignore malformed fixture manifests inside tests.
        }
      } else {
        scan(full, isWorkspacePkg);
      }
    }
  }
  scan(join(harnessDir, "packages"), true);
  scan(join(harnessDir, "vendor"), false);
  return pkgMap;
}

/** Resolve `@deepseek-ai/*` against the sibling checkout's freshest compiled JS. */
function resolveHarnessSpecifier(pkgMap, specifier) {
  const parts = specifier.split("/");
  const pkgName = parts.slice(0, 2).join("/");
  const subpath = parts.length > 2 ? `./${parts.slice(2).join("/")}` : ".";
  const info = pkgMap.get(pkgName);
  if (info === undefined) return undefined;
  const exp = info.manifest.exports?.[subpath];
  const target =
    typeof exp === "string"
      ? exp
      : (exp?.import ?? exp?.default ?? (subpath === "." ? info.manifest.main : undefined));
  if (typeof target !== "string") return undefined;
  const bundleAbs = join(info.dir, target);
  if (info.isWorkspacePkg) {
    const typesRel = target.replace(/^\.\/lib\/(?!types\/)/, "./lib/types/");
    const typesAbs = join(info.dir, typesRel);
    const hasBundle = existsSync(bundleAbs);
    const hasTypes = existsSync(typesAbs);
    if (hasTypes && (!hasBundle || statSync(typesAbs).mtimeMs > statSync(bundleAbs).mtimeMs)) {
      return pathToFileURL(typesAbs).href;
    }
  }
  return existsSync(bundleAbs) ? pathToFileURL(bundleAbs).href : undefined;
}

/** Register an in-process ESM resolve hook targeting the real DSH checkout. */
function installHarnessResolveHook(pkgMap) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "../package.json" &&
        typeof context.parentURL === "string" &&
        context.parentURL.includes("/lib/types/")
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        if (!existsSync(resolve(parentDir, specifier))) {
          const fallbackPkg = resolve(parentDir, "../../package.json");
          if (existsSync(fallbackPkg)) {
            return { shortCircuit: true, url: pathToFileURL(fallbackPkg).href };
          }
        }
      }
      if (specifier.startsWith("@deepseek-ai/")) {
        const resolved = resolveHarnessSpecifier(pkgMap, specifier);
        if (resolved !== undefined) {
          return { shortCircuit: true, url: resolved };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

/** Collect every plugin row recursively (flattening `cordis:group` containers). */
function flattenRows(rows, out = []) {
  for (const row of rows) {
    out.push(row);
    if (Array.isArray(row?.config)) {
      flattenRows(row.config, out);
    }
  }
  return out;
}

/** Run one named phase and print its timing summary. */
async function runPhase(label, fn) {
  const start = performance.now();
  const detail = await fn();
  const elapsedMs = Math.round(performance.now() - start);
  console.log(`  [PASS] ${label} (${elapsedMs}ms)${detail ? ` — ${detail}` : ""}`);
  return { label, elapsedMs, detail };
}

/** Wait for an agent to transition to `idle`. */
function waitForIdle(ctx, agent, timeoutMs = 10_000) {
  return new Promise((resolveIdle, rejectIdle) => {
    const timer = setTimeout(() => {
      dispose();
      rejectIdle(new Error(`agent "${agent.id}" did not reach idle within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") {
        clearTimeout(timer);
        dispose();
        resolveIdle();
      }
    });
  });
}

/** Extract rendered text blocks from a DSH tool execution result. */
function resultText(result) {
  if (!Array.isArray(result?.content)) return "";
  return result.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

const totalStart = performance.now();
const harnessPackages = indexHarnessPackages(HARNESS_DIR);
installHarnessResolveHook(harnessPackages);

// Import real DSH 0.3.0-rc.1 runtime modules through the resolve hook.
const [
  cordisMod,
  toolsMod,
  ptcMod,
  nativeRegMod,
  systemPromptMod,
  llmMod,
  sessionMod,
  sessionStoreMod,
  sessionDataPersistedMod,
  sessionProjMod,
  sessionPersistenceJsonlMod,
  agentMod,
  agentLoopMod,
  jobsLocalMod,
  subprocessLocalMod,
  bashLocalMod,
  shellEnvMod,
] = await Promise.all([
  import("@deepseek-ai/cordis"),
  import("@deepseek-ai/dsh-tools"),
  import("@deepseek-ai/dsh-tool-registry-ptc"),
  import("@deepseek-ai/dsh-tool-registry-native"),
  import("@deepseek-ai/dsh-system-prompt"),
  import("@deepseek-ai/dsh-llm"),
  import("@deepseek-ai/dsh-session"),
  import("@deepseek-ai/dsh-session-store"),
  import("@deepseek-ai/dsh-session-data-persisted"),
  import("@deepseek-ai/dsh-session-projection"),
  import("@deepseek-ai/dsh-session-persistence-jsonl"),
  import("@deepseek-ai/dsh-agent"),
  import("@deepseek-ai/dsh-agent-loop"),
  import("@deepseek-ai/dsh-jobs-local"),
  import("@deepseek-ai/dsh-subprocess-local"),
  import("@deepseek-ai/dsh-bash-local"),
  import("@deepseek-ai/dsh-shell-env"),
]);

const { Context, Service } = cordisMod;
const { assertSupportedJsonSchema, projectToolSchema, default: ToolsService } = toolsMod;
const { jsonSchemaToTs, renderToolsSdk } = ptcMod;
const { LlmAdapter, ToolCallId, createUserMessage, default: LlmRuntime } = llmMod;
const { SessionId } = sessionMod;
const { default: SessionStore } = sessionStoreMod;
const { default: PersistedSessionDataService } = sessionDataPersistedMod;
const { default: SessionProjectionRegistry } = sessionProjMod;
const { default: SystemPrompt } = systemPromptMod;
const { default: AgentRegistry } = agentMod;
const { default: AgentLoop } = agentLoopMod;
const { default: LocalJobRegistry } = jobsLocalMod;
const { default: LocalSubprocessRuntime } = subprocessLocalMod;
const { default: LocalBashExecutor } = bashLocalMod;

const requireFromKagari = createRequire(join(ROOT, "packages", "kagari", "package.json"));
const betterPtcPath = requireFromKagari.resolve("dsh-better-ptc");
const betterPtcMod = await import(pathToFileURL(betterPtcPath).href);

/** Minimal Cordis service wrapping a temp working directory for isolated runs. */
class SmokeWorkingDirectory extends Service {
  constructor(ctx, rootDir) {
    super(ctx, "workingDirectory");
    this.rootDir = rootDir;
  }

  async ensure() {
    return this.rootDir;
  }

  get() {
    return this.rootDir;
  }
}

/** Minimal Cordis service exposing a real prototype `run()` method for `dsh-better-ptc`. */
class SmokePtcRuntime extends Service {
  constructor(ctx) {
    super(ctx, "ptcRuntime");
    this.language = "typescript";
    this.programFormat = "function-body";
    this.timeout = 30_000;
    this.retainsState = false;
    this.calls = [];
  }

  async run(spec) {
    this.calls.push({ timeoutMs: spec.timeoutMs, hasSignal: spec.signal !== undefined });
    for (const ns of spec.bindings ?? []) {
      for (const fn of Object.values(ns?.functions ?? {})) {
        if (typeof fn === "function") await fn({});
      }
    }
    return { ok: true, stdout: "", stderr: "" };
  }
}

/** Minimal Cordis service stubs for host surfaces that require external state/network. */
class SmokeSubagents extends Service {
  constructor(ctx) {
    super(ctx, "subagents");
  }

  async listChildren() {
    return [];
  }

  async listDescendants() {
    return [];
  }

  async sendMessage() {
    return "smoke-msg-1";
  }

  async interrupt() {
    return undefined;
  }
}

class SmokeSessionTitle extends Service {
  constructor(ctx) {
    super(ctx, "sessionTitle");
  }

  async set() {
    return undefined;
  }
}

class SmokeWeb extends Service {
  constructor(ctx) {
    super(ctx, "web");
    this.searchProviders = new Map();
  }

  listProviders() {
    return { search: [] };
  }

  async search() {
    return { sources: [], truncated: false };
  }
}

class SmokeSkills extends Service {
  constructor(ctx) {
    super(ctx, "skills");
    this.providers = [];
  }

  registerProvider(factory) {
    const provider = factory();
    this.providers.push(provider);
    return () => {
      const idx = this.providers.indexOf(provider);
      if (idx !== -1) this.providers.splice(idx, 1);
    };
  }

  async snapshot() {
    const skills = [];
    for (const provider of this.providers) {
      const entries = await provider.list();
      skills.push(...entries);
    }
    return { skills, complete: true };
  }
}

class SmokeMnemonMemory extends Service {
  constructor(ctx) {
    super(ctx, "mnemonMemory");
    this.contributions = [];
  }

  installContributions(contribution) {
    this.contributions.push(contribution);
    return () => {
      const idx = this.contributions.indexOf(contribution);
      if (idx !== -1) this.contributions.splice(idx, 1);
    };
  }
}

/** Deterministic scripted LLM adapter for headless multi-step agent-loop smoke. */
class ScriptedSmokeAdapter extends LlmAdapter {
  constructor(script) {
    super();
    this.script = [...script];
    this.requests = [];
  }

  overrideModelInfo(provider, model) {
    return { provider, id: model, name: model };
  }

  resolveModel(provider, model) {
    return Promise.resolve(this.overrideModelInfo(provider, model));
  }

  async *stream(options) {
    this.requests.push(options);
    const entry = this.script.shift();
    if (entry === undefined) throw new Error("ScriptedSmokeAdapter: script exhausted");
    const chunks = typeof entry === "function" ? entry(options) : entry;
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw new Error("aborted");
      yield chunk;
    }
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), "dsh-kagari-runtime-smoke-"));
const prevDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = tmpDir;

let ctx;
let failed = false;
let disposeError;
const harnessPkgVersion = harnessPackages.get("@deepseek-ai/dsh-tools")?.manifest?.version ?? "?";
console.log(`runtime-smoke: DSH ${harnessPkgVersion} (${HARNESS_DIR})`);

const kagariRequire = createRequire(join(ROOT, "packages", "kagari", "package.json"));

try {
  // ── Phase 1: Preset composition & dynamic import verification ─────────────
  await runPhase("1. preset composition & dynamic imports (all 4 presets)", async () => {
    const { loadPresets } = await import(pathToFileURL(PRESET_LIB).href);
    const presets = loadPresets();
    assert.deepEqual(
      presets.map((preset) => preset.id),
      ["kagari", "kagari-ptc", "kagari-worker-ptc", "kagari-worker"],
      "expected kagari, kagari-ptc, kagari-worker-ptc, and kagari-worker presets",
    );

    const extractedRows = new Map([
      ["kagari-admission", "tools/shell-policy"],
      ["kagari-skills", "harness/skills"],
      ["kagari-exit-guard", "harness/quality-gate"],
      ["kagari-dirty-edit-guard", "harness/quality-gate"],
      ["kagari-blind-verifier", "harness/quality-gate"],
      ["kagari-handoff", "harness/handoff"],
      ["kagari-observation-pack", "harness/observation-pack"],
      ["kagari-web-search", "web/search"],
    ]);

    const importedUrls = new Set();
    let hostRowsChecked = 0;

    for (const preset of presets) {
      const flat = flattenRows(preset.plugins);
      assert.ok(flat.length > 15, `preset "${preset.id}" unexpectedly small (${flat.length} rows)`);

      for (const [rowId, pathHint] of extractedRows) {
        const found = flat.find((row) => row?.id === rowId);
        assert.ok(found !== undefined, `${preset.id}: missing extracted row "${rowId}"`);
        assert.equal(
          typeof found.name,
          "string",
          `${preset.id}: row "${rowId}" name must be a string`,
        );
        assert.ok(
          found.name.startsWith("file://") && found.name.includes("/lib/"),
          `${preset.id}: row "${rowId}" must resolve to a lib/ file:// URL (got ${found.name})`,
        );
        assert.ok(
          found.name.includes(pathHint),
          `${preset.id}: row "${rowId}" URL "${found.name}" missing "${pathHint}"`,
        );
      }

      if (preset.id === "kagari-ptc" || preset.id === "kagari-worker-ptc") {
        const ptcRow = flat.find((row) => row?.id === "tool-registry-ptc");
        assert.equal(
          ptcRow?.name,
          "@deepseek-ai/dsh-tool-registry-ptc",
          `${preset.id} must mount @deepseek-ai/dsh-tool-registry-ptc`,
        );
      }

      for (const row of flat) {
        if (typeof row?.name !== "string" || row.name.startsWith("cordis:")) continue;
        if (row.name.startsWith("file://")) {
          const absPath = fileURLToPath(row.name);
          assert.ok(
            existsSync(absPath),
            `${preset.id}: resolved plugin missing on disk: ${absPath}`,
          );
          if (!importedUrls.has(row.name)) {
            const mod = await import(row.name);
            const isCordisPlugin =
              typeof mod.apply === "function" || typeof mod.default === "function";
            assert.equal(
              isCordisPlugin,
              true,
              `${preset.id}: ${row.id} (${row.name}) must export apply() or a Cordis service class`,
            );
            assert.ok(
              typeof mod.name === "string" && mod.name.length > 0,
              `${preset.id}: ${row.id} (${row.name}) must export non-empty name`,
            );
            if (mod.inject !== undefined) {
              assert.ok(
                Array.isArray(mod.inject) ||
                  (typeof mod.inject === "object" && mod.inject !== null),
                `${preset.id}: ${row.id} inject must be an array or object`,
              );
            }
            importedUrls.add(row.name);
          }
          continue;
        }
        if (row.name.startsWith("@deepseek-ai/") && row.disabled !== true) {
          const resolved = resolveHarnessSpecifier(harnessPackages, row.name);
          assert.ok(
            resolved !== undefined,
            `${preset.id}: host row "${row.id}" (${row.name}) did not resolve in ${HARNESS_DIR}`,
          );
          hostRowsChecked += 1;
          continue;
        }
        if (row.disabled !== true) {
          let resolvedPkg;
          try {
            resolvedPkg = kagariRequire.resolve(row.name);
          } catch (error) {
            throw new Error(
              `${preset.id}: bare plugin row "${row.id}" (${row.name}) did not resolve from packages/kagari`,
              { cause: error },
            );
          }
          assert.ok(existsSync(resolvedPkg), `${preset.id}: resolved ${row.name} missing on disk`);
          hostRowsChecked += 1;
        }
      }
    }

    return `${presets.length} presets, ${importedUrls.size} unique file:// plugins imported, ${hostRowsChecked} host rows resolved`;
  });

  // ── Boot real isolated Cordis / DSH runtime ───────────────────────────────
  ctx = new Context();
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionStore);
  await ctx.plugin(PersistedSessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  await ctx.plugin(nativeRegMod);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(AgentLoop, {});
  await ctx.plugin(LocalSubprocessRuntime);
  await ctx.plugin(LocalBashExecutor, { cwd: tmpDir });
  await ctx.plugin(shellEnvMod, { dshHome: tmpDir });
  await ctx.plugin(LocalJobRegistry);
  await ctx.plugin(SmokeWorkingDirectory, tmpDir);
  await ctx.plugin(SmokePtcRuntime);
  await ctx.plugin(betterPtcMod);
  await ctx.plugin(SmokeSubagents);
  await ctx.plugin(sessionPersistenceJsonlMod, {
    root: join(tmpDir, "sessions"),
    compression: "none",
  });
  await ctx.plugin(SmokeSessionTitle);
  await ctx.plugin(SmokeWeb);
  await ctx.plugin(SmokeSkills);

  // Mount every workspace tool-providing plugin + constitution/skills onto the real DSH runtime.
  const [
    constitutionMod,
    skillsMod,
    spawnMod,
    controlMod,
    agentWaitMod,
    bashMod,
    jobsMod,
    admissionMod,
    interactiveMod,
    webSearchMod,
    skillIndexMod,
    toolGateMod,
    codeStructureMod,
    memoryMod,
    recallMod,
    shelloutMod,
  ] = await Promise.all([
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "constitution", "index.js"))
        .href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "skills", "index.js")).href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "spawn", "index.js")).href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "control", "index.js")).href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "agent-wait", "index.js"))
        .href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "bash", "index.js")).href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "jobs", "index.js")).href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "admission", "index.js"))
        .href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "interactive", "index.js"))
        .href
    ),
    import(pathToFileURL(join(ROOT, "packages", "web", "search", "lib", "tool.js")).href),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "skill-index", "index.js"))
        .href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "kagari", "lib", "plugins", "tool-gate", "index.js"))
        .href
    ),
    import(
      pathToFileURL(join(ROOT, "packages", "tools", "code-structure", "lib", "index.js")).href
    ),
    import(pathToFileURL(join(ROOT, "packages", "memory", "lib", "index.js")).href),
    import(pathToFileURL(join(ROOT, "packages", "session", "recall", "lib", "index.js")).href),
    import(pathToFileURL(join(ROOT, "packages", "shellout", "host", "lib", "index.js")).href),
  ]);

  await ctx.plugin(constitutionMod);
  await ctx.plugin(skillsMod);
  await ctx.plugin(spawnMod, { roles: {} });
  await ctx.plugin(controlMod);
  await ctx.plugin(agentWaitMod);
  await ctx.plugin(bashMod);
  await ctx.plugin(jobsMod);
  await ctx.plugin(admissionMod);
  await ctx.plugin(interactiveMod);
  await ctx.plugin(webSearchMod);
  await ctx.plugin(skillIndexMod);
  await ctx.plugin(toolGateMod);
  await ctx.plugin(codeStructureMod);
  // Mount `dsh-kagari-memory` BEFORE `mnemonMemory` exists to verify `kanon_search`
  // mounts cleanly under real Cordis 4 even without `dsh-mnemon`, then attach
  // `SmokeMnemonMemory` so reactive `ctx.inject(["mnemonMemory"], ...)` fires.
  await ctx.plugin(memoryMod, {
    endpoint: "http://127.0.0.1:1",
    cwd: tmpDir,
    writeEnabled: false,
  });
  assert.ok(
    ctx.tools.get("kanon_search") !== undefined,
    "dsh-kagari-memory must register kanon_search even before mnemonMemory is present",
  );
  await ctx.plugin(SmokeMnemonMemory);
  await ctx.plugin(recallMod);

  const shelloutHosts = new shelloutMod.ShelloutHosts({
    hosts: { smoke: { ssh: "smoke" } },
    autoAliases: false,
    config: shelloutMod.resolveConfig({ hosts: { smoke: { ssh: "smoke" } } }),
  });
  await shelloutMod.registerShellTool(ctx, {
    hosts: shelloutHosts,
    readScript: async () => {
      throw new Error("runtime-smoke: shell script upload not exercised");
    },
  });

  // ── Phase 2: All 19 workspace tools schema + PTC SDK compilation ──────────
  await runPhase("2. 19 workspace tools schema + PTC TypeScript SDK codegen", () => {
    const defs = ctx.tools.getAll();
    const byName = new Map(defs.map((def) => [def.name, def]));

    const missing = EXPECTED_WORKSPACE_TOOLS.filter((toolName) => !byName.has(toolName));
    assert.deepEqual(missing, [], `missing registered workspace tools: ${missing.join(", ")}`);

    const sdkSchemas = [];
    for (const toolName of EXPECTED_WORKSPACE_TOOLS) {
      const def = byName.get(toolName);
      assert.ok(def !== undefined, `tool "${toolName}" missing`);
      assertSupportedJsonSchema(def.parameters);
      assertSupportedJsonSchema(def.output.schema);

      const tsParams = jsonSchemaToTs(def.parameters);
      const tsOutput = jsonSchemaToTs(def.output.schema);
      assert.notEqual(tsParams, "unknown", `tool "${toolName}" parameters degraded to TS unknown`);
      assert.notEqual(
        tsOutput,
        "unknown",
        `tool "${toolName}" output.schema degraded to TS unknown`,
      );

      sdkSchemas.push({
        ...projectToolSchema(def, false),
        output: def.output.schema,
      });
    }

    const tsSdk = renderToolsSdk(sdkSchemas, "function-body");
    assert.ok(tsSdk.length > 500, "renderToolsSdk output unexpectedly short");

    for (const toolName of EXPECTED_WORKSPACE_TOOLS) {
      assert.ok(tsSdk.includes(toolName), `renderToolsSdk missing "${toolName}"`);
    }

    // Exclude `declare function inspect(...values: unknown[]): void;` emitted by DSH 0.3.0+ PTC SDK header.
    const sdkWithoutInspect = tsSdk.replace(
      /declare function inspect\(\.\.\.values: unknown\[\]\): void;/g,
      "",
    );
    assert.ok(
      !/:\s*unknown\b/.test(sdkWithoutInspect),
      "renderToolsSdk emitted fallback `unknown` type",
    );

    return `${EXPECTED_WORKSPACE_TOOLS.length}/19 tools validated; TS SDK ${tsSdk.length}B`;
  });

  // ── Phase 3: Real tool execution through DSH ToolExecutionPipeline ────────
  await runPhase("3. real tool execution & createSuccessResult() validation", async () => {
    const adapter = new ScriptedSmokeAdapter([]);
    ctx.llm.registerAdapter(["mock-exec"], adapter);
    const smokeAgent = await ctx.agentLoop.create(SessionId("smoke-tool-exec"), {
      provider: "mock-exec",
      model: "mock",
    });

    let callSeq = 0;
    async function runTool(toolName, args) {
      callSeq += 1;
      const callId = ToolCallId(`smoke-call-${callSeq}`);
      const signal = new AbortController().signal;
      const batch = await ctx.tools.execute({
        agent: smokeAgent,
        signal,
        calls: [{ callId, name: toolName, arguments: args }],
      });
      assert.equal(batch.results.length, 1, `${toolName}: expected 1 batch result`);
      return batch.results[0].result;
    }

    // 3a. bash foreground success
    const bashOk = await runTool("bash", { command: "echo smoke-ok" });
    assert.notEqual(bashOk.isError, true, `bash echo failed: ${resultText(bashOk)}`);
    assert.equal(bashOk.value?.kind, "foreground");
    assert.equal(bashOk.value?.exitCode, 0);
    assert.ok(bashOk.value?.stdout?.text?.includes("smoke-ok"), "bash stdout missing smoke-ok");
    assert.ok(Object.isFrozen(bashOk.value), "createSuccessResult must deepFreeze value");

    // 3b. bash admission forbidden (`rm -rf /`)
    const bashForbidden = await runTool("bash", { command: "rm -rf /" });
    assert.equal(bashForbidden.isError, true, "rm -rf / must be blocked by kagari-admission");
    assert.ok(
      resultText(bashForbidden).includes("rm-rf-root") ||
        resultText(bashForbidden).toLowerCase().includes("forbidden"),
      `unexpected forbidden text: ${resultText(bashForbidden)}`,
    );

    // 3c. bash admission held (`sleep 120`)
    const bashHeld = await runTool("bash", { command: "sleep 120" });
    assert.equal(bashHeld.isError, true, "sleep 120 must be held by kagari-admission");
    const heldOutput = resultText(bashHeld);
    assert.ok(heldOutput.includes("silent-wait"), `expected silent-wait rule in: ${heldOutput}`);
    assert.ok(heldOutput.includes("job_bypass"), `expected job_bypass guidance in: ${heldOutput}`);
    const heldJobMatch = /\[job ([^\s\]]+) is held/.exec(heldOutput);
    assert.ok(heldJobMatch !== null, `could not parse held job id from: ${heldOutput}`);
    const heldJobId = heldJobMatch[1];

    // 3d. job_list closed structured output validated by real DSH createSuccessResult()
    const jobListRes = await runTool("job_list", {});
    assert.notEqual(jobListRes.isError, true, `job_list failed: ${resultText(jobListRes)}`);
    assert.ok(Array.isArray(jobListRes.value?.jobs), "job_list.jobs must be an array");
    assert.ok(
      jobListRes.value.jobs.some((job) => job.id === heldJobId),
      `job_list must include active held job ${heldJobId}`,
    );
    assert.equal(typeof jobListRes.value?.total, "number", "job_list.total must be a number");
    assert.equal(
      typeof jobListRes.value?.omittedFinished,
      "number",
      "job_list.omittedFinished must be a number",
    );
    assert.equal(jobListRes.value?.status, "all", "job_list.status must default to all");
    assert.ok(Object.isFrozen(jobListRes.value), "job_list value must be frozen");

    // Clean up held job immediately via job_kill so no TTL timer lingers.
    const killRes = await runTool("job_kill", { job_id: heldJobId });
    assert.notEqual(killRes.isError, true, `job_kill failed: ${resultText(killRes)}`);
    assert.equal(
      killRes.value?.outcome,
      "cancellation-requested",
      `expected cancellation-requested outcome, got: ${JSON.stringify(killRes.value)}`,
    );
    assert.ok(Object.isFrozen(killRes.value), "job_kill value must be frozen");

    // 3e. list_agents closed structured output validated by real DSH createSuccessResult()
    const agentsRes = await runTool("list_agents", {});
    assert.notEqual(agentsRes.isError, true, `list_agents failed: ${resultText(agentsRes)}`);
    assert.ok(Array.isArray(agentsRes.value), "list_agents without agent ref returns roster array");
    assert.ok(Object.isFrozen(agentsRes.value), "list_agents value must be frozen");

    // 3f. code_structure on a real temp TypeScript file
    const sampleTs = join(tmpDir, "sample.ts");
    writeFileSync(
      sampleTs,
      [
        "export interface SmokeWidget { readonly id: string; }",
        "export function renderSmokeWidget(widget: SmokeWidget): string {",
        "  return widget.id;",
        "}",
        "",
      ].join("\n"),
    );
    const codeStructRes = await runTool("code_structure", {
      action: "outline",
      path: sampleTs,
    });
    assert.notEqual(
      codeStructRes.isError,
      true,
      `code_structure failed: ${resultText(codeStructRes)}`,
    );
    assert.ok(
      resultText(codeStructRes).includes("renderSmokeWidget"),
      `code_structure outline missing symbol: ${resultText(codeStructRes)}`,
    );
    assert.ok(Object.isFrozen(codeStructRes.value), "code_structure value must be frozen");

    // 3g. tool_search activating deferred group `memory` (`mnemon_remember`)
    const unregisterMnemonStub = ctx.tools.register({
      name: "mnemon_remember",
      description: "Smoke fixture tool in deferred group `memory`.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: { text: { type: "string" } },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["ok"],
          properties: { ok: { type: "boolean" } },
        },
        render: () => [{ type: "text", text: "ok" }],
      },
      execute: () => ({ ok: true }),
    });
    try {
      assert.equal(
        ctx.tools.get("mnemon_remember", smokeAgent),
        undefined,
        "mnemon_remember must be deferred before tool_search(memory)",
      );
      const searchRes = await runTool("tool_search", { query: "memory" });
      assert.notEqual(searchRes.isError, true, `tool_search failed: ${resultText(searchRes)}`);
      assert.ok(
        Array.isArray(searchRes.value?.activated) &&
          searchRes.value.activated.includes("mnemon_remember"),
        `tool_search("memory") did not activate mnemon_remember: ${JSON.stringify(searchRes.value)}`,
      );
      assert.ok(Object.isFrozen(searchRes.value), "tool_search value must be frozen");
      assert.notEqual(
        ctx.tools.get("mnemon_remember", smokeAgent),
        undefined,
        "mnemon_remember must become visible on agent after tool_search(memory)",
      );
    } finally {
      unregisterMnemonStub();
    }

    return "bash ok/forbidden/held, job_list, job_kill, list_agents, code_structure, tool_search(memory)";
  });

  // ── Phase 4: Real dsh-better-ptc singleton service & exemption checks ─────
  await runPhase("4. dsh-better-ptc singleton exemptions (wait_agent + job_output)", async () => {
    const betterPtc = ctx.get("betterPtc");
    assert.ok(betterPtc !== undefined, "ctx.betterPtc must be mounted");
    assert.equal(typeof betterPtc.register, "function", "betterPtc.register must be a function");

    const ptcRuntime = ctx.get("ptcRuntime");
    assert.ok(ptcRuntime !== undefined, "ctx.ptcRuntime must be mounted");

    // Probe real deadline-pausing wrapper installed on ptcRuntime's prototype.
    ptcRuntime.calls.length = 0;
    await ptcRuntime.run({
      timeoutMs: 250,
      bindings: [{ functions: { wait_agent: async () => "ok" } }],
    });
    assert.equal(
      ptcRuntime.calls.at(-1)?.timeoutMs,
      null,
      'dsh-better-ptc must pause deadline (timeoutMs: null) for "wait_agent"',
    );

    await ptcRuntime.run({
      timeoutMs: 250,
      bindings: [{ functions: { job_output: async () => "ok" } }],
    });
    assert.equal(
      ptcRuntime.calls.at(-1)?.timeoutMs,
      null,
      'dsh-better-ptc must pause deadline (timeoutMs: null) for "job_output"',
    );

    // Control check: non-exempt tool keeps its original timeoutMs.
    await ptcRuntime.run({
      timeoutMs: 250,
      bindings: [{ functions: { bash: async () => "ok" } }],
    });
    assert.equal(
      ptcRuntime.calls.at(-1)?.timeoutMs,
      250,
      'dsh-better-ptc must NOT pause deadline for non-exempt tool "bash"',
    );

    return "wait_agent & job_output paused (timeoutMs: null); bash control kept timeoutMs: 250";
  });

  // ── Phase 5: Real scripted multi-step DSH agent-loop turn ─────────────────
  await runPhase("5. scripted multi-step DSH agent-loop turn (keyless)", async () => {
    const toolCallId = ToolCallId("loop-smoke-bash-1");
    // Compute output dynamically so the expected token never appears verbatim in
    // the user message or tool arguments (prevents tautological step-2 checks).
    const expectedOutput = "agent-loop-smoke-ok";
    const argsJson = JSON.stringify({ command: "printf '%s-%s' agent-loop smoke-ok" });
    let sawToolResultInStep2 = false;

    const adapter = new ScriptedSmokeAdapter([
      // Step 1: call real `bash` tool
      [
        { type: "block-start", index: 0, blockType: "tool-call" },
        {
          type: "tool-call-delta",
          index: 0,
          id: toolCallId,
          name: "bash",
          argumentsDelta: argsJson,
        },
        {
          type: "block-end",
          index: 0,
          block: { type: "tool-call", id: toolCallId, name: "bash", arguments: argsJson },
        },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 8 } },
        { type: "finish", reason: { kind: "tool-calls" } },
      ],
      // Step 2: verify real tool message carrying computed stdout reached model request
      (options) => {
        const toolMessages = (options.messages ?? []).filter((msg) => msg?.role === "tool");
        sawToolResultInStep2 = toolMessages.some((msg) =>
          JSON.stringify(msg).includes(expectedOutput),
        );
        const reply = `Smoke turn complete: ${expectedOutput}`;
        return [
          { type: "block-start", index: 0, blockType: "text" },
          { type: "text-delta", index: 0, text: reply },
          { type: "block-end", index: 0, block: { type: "text", text: reply } },
          { type: "usage", usage: { inputTokens: 24, outputTokens: 10 } },
          { type: "finish", reason: { kind: "stop" } },
        ];
      },
    ]);

    ctx.llm.registerAdapter(["mock-loop"], adapter);
    const loopAgent = await ctx.agentLoop.create(SessionId("smoke-agent-loop"), {
      provider: "mock-loop",
      model: "mock-scripted",
    });

    const idlePromise = waitForIdle(ctx, loopAgent);
    loopAgent.followup(
      createUserMessage({
        content: [{ type: "text", text: "Run the shell check and report its stdout." }],
        source: { kind: "user" },
      }),
    );
    await idlePromise;

    assert.equal(adapter.requests.length, 2, "expected 2 LLM steps (tool call + final reply)");
    const systemMsg = adapter.requests[0]?.messages?.[0];
    const systemText =
      systemMsg?.role === "system"
        ? systemMsg.content
            .filter((block) => block?.type === "text")
            .map((block) => block.text)
            .join("")
        : "";
    assert.ok(
      systemText.includes("# kagari constitution"),
      "real agent-loop system prompt missing kagari:constitution",
    );
    assert.ok(
      !systemText.includes("You are an AI agent powered by DeepSeek Harness."),
      "real agent-loop system prompt failed to strip harness:identity",
    );
    assert.equal(
      sawToolResultInStep2,
      true,
      "step 2 model request did not receive real bash tool message with computed stdout",
    );

    const events = loopAgent.session.snapshotEvents();
    const eventTypes = events.map((event) => event.type);
    assert.ok(eventTypes.includes("user/message"), "session log missing user/message");
    assert.ok(eventTypes.includes("assistant/message"), "session log missing assistant/message");
    const toolResultEvents = events.filter((event) => event.type === "tool/result");
    assert.ok(toolResultEvents.length > 0, "session log missing tool/result");
    const okToolResult = toolResultEvents.find(
      (event) =>
        event.data?.message?.isError !== true &&
        JSON.stringify(event.data?.message ?? event.data ?? event).includes(expectedOutput),
    );
    assert.ok(
      okToolResult !== undefined,
      `session tool/result did not carry non-error computed stdout "${expectedOutput}"`,
    );

    return `2 steps, ${events.length} session events, real tool/result delivered`;
  });

  const totalMs = Math.round(performance.now() - totalStart);
  console.log(`runtime-smoke: all 5 phases passed in ${totalMs}ms`);
} catch (error) {
  failed = true;
  throw error;
} finally {
  try {
    if (ctx !== undefined) {
      await ctx.fiber.dispose();
    }
  } catch (err) {
    disposeError = err;
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (!failed && disposeError !== undefined) {
  throw disposeError;
}
