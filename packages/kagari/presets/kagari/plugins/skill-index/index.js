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
 * @param {string} description - provider description, possibly multiline.
 * @returns {string} single-line text bounded by DESCRIPTION_MAX_LENGTH.
 */
export function boundedDescription(description) {
  const normalized = String(description).replaceAll(/\s+/gu, " ").trim();
  if (normalized.length <= DESCRIPTION_MAX_LENGTH) return normalized;
  return `${normalized.slice(0, DESCRIPTION_MAX_LENGTH - 3)}...`;
}

/**
 * Project registry summaries into listing entries, on-demand first.
 *
 * A skill with both invocation controls off stays reachable only through a
 * trusted in-process `ctx.skills.get()`, so it is not the model's business and
 * is dropped here rather than advertised.
 * @param {ReadonlyArray<Record<string, any>>} skills - invocation-neutral summaries.
 * @returns {Array<Record<string, any>>} entries sorted on-demand first, then by name.
 */
export function indexEntries(skills) {
  return skills
    .filter((skill) => skill.invocation.modelInvocable || skill.invocation.userInvocable)
    .map((skill) => ({
      name: skill.name,
      description: boundedDescription(skill.description),
      state: skill.invocation.modelInvocable ? STATE_RESIDENT : STATE_ON_DEMAND,
      source: String(skill.source),
      ...(skill.path === undefined ? {} : { path: String(skill.path) }),
    }))
    .sort((left, right) => {
      if (left.state !== right.state) return left.state === STATE_ON_DEMAND ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
}

/** One listing line; only an on-demand entry carries a read instruction. */
function entryLine(skill) {
  const head = `- \`${skill.name}\` (${skill.source}) ${skill.description}`;
  if (skill.state !== STATE_ON_DEMAND) return head;
  return skill.path === undefined
    ? `${head} — read: the provider reported no path, so this entry cannot be opened`
    : `${head} — read: ${skill.path}`;
}

/**
 * Render one listing as the text the model reads.
 * @param {{complete: boolean, skills: ReadonlyArray<Record<string, any>>}} value - canonical tool value.
 * @returns {string} model-facing listing.
 */
export function renderIndex(value) {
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
 * Canonical listing value. Every field is duplicated in the rendered text; the
 * schema exists so a non-model consumer can read the same answer.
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
        required: ["name", "description", "state", "source"],
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          state: { type: "string", enum: [STATE_RESIDENT, STATE_ON_DEMAND] },
          source: { type: "string" },
          path: { type: "string" },
        },
      },
    },
  },
};

/**
 * Build the `skill_index` tool definition for one context.
 * @param {Record<string, any>} ctx - plugin context with `skills` and `workingDirectory`.
 * @returns {Record<string, any>} the definition `ctx.tools.register()` accepts.
 */
export function createTool(ctx) {
  return {
    name: TOOL_NAME,
    description:
      "List every skill visible to this session, including the on-demand ones the catalog omits, with the file path to read. Call it when no catalog entry matches the task, before concluding that no skill applies.",
    parameters: { type: "object", properties: {} },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: renderIndex(value) }],
    },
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

/**
 * @param {Record<string, any>} ctx - plugin context.
 */
export function apply(ctx) {
  ctx.tools.register(createTool(ctx));
}
