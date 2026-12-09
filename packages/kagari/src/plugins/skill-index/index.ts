/**
 * `kagari-skill-index` — the runtime-derived index of every reachable skill.
 *
 * The session catalog carries one line per resident skill. A skill marked
 * `disable-model-invocation: true` is deliberately absent from it: the `skill`
 * tool refuses that name, so a plain read of the file is the only model-side
 * entrance. Excluding a specialist skill from every turn's catalog is worth
 * that price; going blind is not. This tool is the price, kept small: it lists
 * what the calling agent can actually reach, read from `ctx.skills.snapshot()`
 * at call time, so the answer follows the registry instead of a generated file
 * that drifts away from it.
 *
 * Why a plain definition object instead of `defineTool`: a preset plugin cannot
 * resolve `@deepseek-ai/dsh-tools` from its own directory (measured:
 * ERR_MODULE_NOT_FOUND — the host's copy lives in the profile, not on the
 * plugin's resolution path), and declaring the dependency would install a
 * workspace copy at another version beside the instance already running.
 * `tools.register()` validates the same fields at runtime (name, description,
 * JSON-Schema parameters, `output.render`, a supported output schema), so the
 * definition is written directly in the shape that boundary accepts.
 *
 * Prompt surface (model-visible tool description):
 *   "List every skill visible to this session, including the on-demand ones the
 *    catalog omits, with the file path to read. Call it when no catalog entry
 *    matches the task, before concluding that no skill applies."
 * 中文：模型可见的工具描述，分两句——第一句说列什么：本会话可见的全部技能，含目录
 * 故意省略的按需技能，并给出该读的文件路径；第二句说什么时候调：目录里没有匹配项
 * 时先调它，再判断「没有适用技能」。无参数，调用一次即得全集；描述里不点名任何
 * 具体技能，名单只由运行时注册表决定。
 */

import type {
  AgentLike,
  ContentBlockLike,
  KagariContext,
  ToolExecLike,
  ToolResultLike,
  ToolsServiceLike,
} from "../../types/dsh.ts";

export interface RawSkillResourceBase {
  readonly kind: string;
  readonly path?: unknown;
  readonly url?: unknown;
  readonly description?: unknown;
}

export interface NormalizedResourceBase {
  readonly kind: string;
  readonly path?: string;
  readonly url?: string;
  readonly description?: string;
}

export interface SkillSummaryInput {
  readonly name: string;
  readonly description: string;
  readonly source: unknown;
  readonly provider: unknown;
  readonly whenToUse?: unknown;
  readonly path?: unknown;
  readonly resourceBase?: RawSkillResourceBase;
  readonly invocation: {
    readonly modelInvocable: boolean;
    readonly userInvocable: boolean;
  };
  readonly [key: string]: unknown;
}

export interface SkillIndexEntry {
  readonly name: string;
  readonly description: string;
  readonly state: typeof STATE_RESIDENT | typeof STATE_ON_DEMAND;
  readonly source: string;
  readonly provider: string;
  readonly whenToUse?: string;
  readonly path?: string;
  readonly resourceBase?: NormalizedResourceBase;
}

export interface SkillIndexValue {
  readonly complete: boolean;
  readonly skills: readonly SkillIndexEntry[];
}

export interface SkillIndexContext extends KagariContext {
  readonly skills: {
    snapshot(options: {
      readonly cwd: string;
      readonly signal?: AbortSignal;
      readonly scope: AgentLike;
    }): Promise<{ readonly skills: readonly SkillSummaryInput[]; readonly complete: boolean }>;
  };
  readonly workingDirectory: {
    ensure(agent: AgentLike, signal?: AbortSignal): Promise<string>;
  };
  readonly tools: ToolsServiceLike;
}

export const name = "kagari-skill-index";

// `skills` reads the registry; `workingDirectory` resolves the agent cwd so a
// project-scoped skill is discovered exactly as the catalog discovered it;
// `tools` owns the registration.
export const inject = ["skills", "tools", "workingDirectory"];

export const TOOL_NAME = "skill_index";

// The session catalog bounds a description at 500 units because it is paid every
// turn. The index is paid only when discovery runs, so it can afford the full
// routing text — but never an unbounded provider string.
const DESCRIPTION_MAX_LENGTH = 240;

/** A skill with a catalog line; the `skill` tool loads it. */
export const STATE_RESIDENT = "resident";
/** A skill kept out of the catalog; only a read of its path reaches it. */
export const STATE_ON_DEMAND = "on-demand";

/**
 * Normalise one provider description for the listing.
 * @param description - provider description, possibly multiline.
 * @returns single-line text bounded by DESCRIPTION_MAX_LENGTH.
 */
export function boundedDescription(description: unknown): string {
  const normalized = String(description).replaceAll(/\s+/gu, " ").trim();
  if (normalized.length <= DESCRIPTION_MAX_LENGTH) return normalized;
  return `${normalized.slice(0, DESCRIPTION_MAX_LENGTH - 3)}...`;
}

function coerceLocatorString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof URL) return value.href;
  return JSON.stringify(value) ?? "";
}

/**
 * Normalise one provider resource base for the listing.
 * @param base - provider-declared resource base.
 * @returns `kind` plus whichever locator it carries.
 */
export function normalizeResourceBase(base: RawSkillResourceBase): NormalizedResourceBase {
  return {
    kind: String(base.kind),
    ...(base.path === undefined ? {} : { path: coerceLocatorString(base.path) }),
    ...(base.url === undefined ? {} : { url: coerceLocatorString(base.url) }),
    ...(base.description === undefined
      ? {}
      : { description: boundedDescription(base.description) }),
  };
}

/**
 * Project registry summaries into listing entries, on-demand first.
 *
 * A skill with both invocation controls off stays reachable only through a
 * trusted in-process `ctx.skills.get()`, so it is not the model's business and
 * is dropped here rather than advertised.
 *
 * `whenToUse` is routing guidance the session catalog omits on purpose (it is
 * paid every turn); the index is paid only when discovery runs, so it carries
 * the field when a provider supplies one. `provider` and `resourceBase` travel
 * for consumers that are not the model: the former names who serves the body,
 * the latter is the read target when a provider reports no file path.
 * @param skills - invocation-neutral summaries.
 * @returns entries sorted on-demand first, then by name.
 */
export function indexEntries(skills: readonly SkillSummaryInput[]): SkillIndexEntry[] {
  return skills
    .filter((skill) => skill.invocation.modelInvocable || skill.invocation.userInvocable)
    .map((skill): SkillIndexEntry => ({
      name: skill.name,
      description: boundedDescription(skill.description),
      state: skill.invocation.modelInvocable ? STATE_RESIDENT : STATE_ON_DEMAND,
      source: String(skill.source),
      provider: String(skill.provider),
      ...(skill.whenToUse === undefined ? {} : { whenToUse: boundedDescription(skill.whenToUse) }),
      ...(skill.path === undefined ? {} : { path: coerceLocatorString(skill.path) }),
      ...(skill.resourceBase === undefined
        ? {}
        : { resourceBase: normalizeResourceBase(skill.resourceBase) }),
    }))
    .sort((left, right) => {
      if (left.state !== right.state) return left.state === STATE_ON_DEMAND ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
}

/**
 * How an on-demand entry is opened, from the richest locator the provider gave.
 *
 * The registry defines a resource base as what a loaded body resolves its
 * relative resources against — not as the body's own location. A base is
 * therefore never presented as a read target: a `url` base says where relative
 * resources resolve, a `directory` base says where to look, and neither claims
 * the body is fetchable from there.
 */
function reachText(skill: SkillIndexEntry): string {
  if (skill.path !== undefined) return `read: ${skill.path}`;
  const base = skill.resourceBase;
  if (base?.kind === "url" && base.url !== undefined) {
    return `no path reported; relative resources resolve against ${base.url}, which is not the body itself`;
  }
  if (base?.kind === "directory" && base.path !== undefined) {
    return `no path reported; its resource base is the directory ${base.path} — list it to find the body`;
  }
  if (base?.kind === "opaque") {
    return `no path reported; the provider manages it: ${base.description ?? "opaque"}`;
  }
  return "no path reported and no resource base, so this entry cannot be opened";
}

/** One listing line; on-demand entries also carry how to reach them. */
function entryLine(skill: SkillIndexEntry): string {
  const parts = [`- \`${skill.name}\` (${skill.source}) ${skill.description}`];
  if (skill.whenToUse !== undefined) parts.push(`when: ${skill.whenToUse}`);
  if (skill.state === STATE_ON_DEMAND) parts.push(reachText(skill));
  return parts.join(" — ");
}

/**
 * Render one listing as the text the model reads.
 * @param value - canonical tool value.
 * @returns model-facing listing.
 */
export function renderIndex(value: SkillIndexValue): string {
  const onDemand = value.skills.filter((skill) => skill.state === STATE_ON_DEMAND);
  const resident = value.skills.filter((skill) => skill.state === STATE_RESIDENT);
  const subject = value.skills.length === 1 ? "skill is" : "skills are";
  const lines = [
    `${value.skills.length} ${subject} visible to this session: ${resident.length} resident, ${onDemand.length} on demand.`,
  ];
  if (value.complete === false) {
    lines.push(
      "Discovery is incomplete: a provider failed, so an entry may be missing. Retry once the catalog changes.",
    );
  }
  if (onDemand.length > 0) {
    lines.push(
      "",
      "On demand — no catalog line, and the `skill` tool refuses them: read the path.",
      ...onDemand.map(entryLine),
    );
  }
  if (resident.length > 0) {
    lines.push(
      "",
      "Resident — already in the session catalog; load them with the `skill` tool.",
      ...resident.map(entryLine),
    );
  }
  return lines.join("\n");
}

/**
 * Canonical listing value. The rendered text carries what the model needs to
 * route — description, state, the read target, and `whenToUse` when a provider
 * supplies one. `provider` and `resourceBase` exist for consumers that are not
 * the model, so they do not appear as text of their own.
 */
const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["skills", "complete"],
  properties: {
    complete: { type: "boolean" },
    skills: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "description", "state", "source", "provider"],
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          state: { type: "string", enum: [STATE_RESIDENT, STATE_ON_DEMAND] },
          source: { type: "string" },
          provider: { type: "string" },
          whenToUse: { type: "string" },
          path: { type: "string" },
          resourceBase: {
            type: "object",
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { type: "string", enum: ["directory", "url", "opaque"] },
              path: { type: "string" },
              url: { type: "string" },
              description: { type: "string" },
            },
          },
        },
      },
    },
  },
};

export interface SkillIndexToolDefinition {
  readonly name: typeof TOOL_NAME;
  readonly description: string;
  readonly parameters: { readonly type: "object"; readonly properties: Record<string, never> };
  presentCall(): { readonly card: "generic"; readonly title: string };
  presentResult(
    _args: unknown,
    result: ToolResultLike,
  ): {
    readonly card: "generic";
    readonly title: string;
    readonly content: readonly ContentBlockLike[];
  };
  readonly output: {
    readonly schema: typeof OUTPUT_SCHEMA;
    readonly render: (_args: unknown, value: SkillIndexValue) => readonly ContentBlockLike[];
  };
  isConcurrencySafe(): boolean;
  execute(args: unknown, exec: ToolExecLike): Promise<SkillIndexValue>;
}

/**
 * Build the `skill_index` tool definition for one context.
 * @param ctx - plugin context with `skills` and `workingDirectory`.
 * @returns the definition `ctx.tools.register()` accepts.
 */
export function createTool(ctx: SkillIndexContext): SkillIndexToolDefinition {
  return {
    name: TOOL_NAME,
    description:
      "List every skill visible to this session, including the on-demand ones the catalog omits, with the file path to read. Call it when no catalog entry matches the task, before concluding that no skill applies.",
    parameters: { type: "object", properties: {} },
    // 中文：没有 presentCall 时宿主会把空参数当 JSON 打出「输入 {}」。这张卡把
    // 调用意图说清楚，正文由结果渲染（renderIndex）负责。
    presentCall() {
      return { card: "generic", title: "Skill index" };
    },
    presentResult(_args, result) {
      const text = (result.content ?? []).map((block) => block.text ?? "").join("");
      return { card: "generic", title: "Skill index", content: [{ type: "text", text }] };
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: renderIndex(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent;
      // Every provider in this deployment is mounted per preset revision, so an
      // unscoped read finds none of them and would report "no skills at all" —
      // a wrong answer dressed as an empty one. The host sets `agent` on every
      // model call, so this branch is defensive; fail loudly rather than lie.
      if (agent === undefined) {
        throw new Error(
          `${TOOL_NAME} needs an agent context: skill providers register per preset scope, so an unscoped listing reports no skills at all`,
        );
      }
      // The definition declares no parameters, and the host does not validate
      // arguments centrally, so reject a foreign shape here instead of
      // silently ignoring it.
      if (
        args !== undefined &&
        (args === null || typeof args !== "object" || Array.isArray(args))
      ) {
        throw new Error(`${TOOL_NAME} takes no arguments; received ${JSON.stringify(args)}`);
      }
      // Resolve the agent's cwd: project-scoped skills are only visible for the
      // workspace the catalog itself was built for.
      const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
      const snapshot = await ctx.skills.snapshot({ cwd, signal: exec.signal, scope: agent });
      return { complete: snapshot.complete, skills: indexEntries(snapshot.skills) };
    },
  };
}

export function apply(ctx: SkillIndexContext): void {
  ctx.tools.register(createTool(ctx));
}
