/**
 * `kagari-constitution` — unified preset-scoped prompt section carrying the
 * portable work constitution, hierarchy awareness, operating discipline,
 * Team coordination, model economics, expression rules, and workflow routing.
 *
 * 中文说明（不进入 prompt）：本文件合并了原 `kagari:constitution` 与
 * `kagari:discipline`，成为 kagari 预设层唯一的常驻政策与调度纪律来源，彻底消除
 * 跨段重复与互相指路（架构约束与防腐败门禁见 `PROMPT_ARCHITECTURE.md`）。
 *
 * 按四类运行时拓扑动态渲染（`lib/tier.ts`）：
 * - `root`（L0）：完整视图（含面向主人协作、表达形态、部署隔离、团队领导）；
 * - `coordinator`（L1）：中层协调视图（含协作/委派/Team 看板与模型经济性，不含仅面向
 *   终端用户的表达与部署隔离规则）；
 * - `worker`（L2）：精简执行视图（核心不变量 + 向上汇报/并行提议 + 后台作业与工具面，
 *   不含派发与用户交互段落）；
 * - `sidecar:inspector`：只读监察型 Sidecar（如 `kagari-goal-review`），刻意复用 L0
 *   system prompt 前缀以吃满 KV-Cache；
 * - `sidecar:infra`：基础设施型 Sidecar（如 `dsh-mnemon`），仅剥离 `kagari:constitution`，
 *   完整保留 `deployment:persona-prefix` 与 `harness:identity`（`dsh-mnemon` 会用
 *   `deployment:persona-prefix` 覆盖注入自身后台审查指令、`requestId` 与结果 schema）。
 * @module plugins/constitution
 */

import type { KagariContext } from "../../types/dsh.ts";
import { scopeKeyOf } from "../lib/cordis-identity.ts";
import { getWaitByDefault } from "../lib/delegation.ts";
import { SECTION_ORDER } from "../lib/sections.ts";
import { normalizePromptTier, resolvePromptTier, type PromptTier } from "../lib/tier.ts";
import { renderRlConstitutionText, renderTierText } from "./sections.ts";

export const name = "kagari-constitution";

export const inject = ["systemPrompt"];

export interface ConstitutionPluginConfig {
  /** Render the lean headless RL engineering constitution (`<= 4 KiB`) instead of the full interactive constitution. */
  readonly rlMode?: boolean;
}

export interface ConstitutionTextOptions {
  readonly availableSkills?: ReadonlySet<string>;
  readonly tier?: PromptTier | "L0" | "L1" | "L2";
  readonly waitByDefault?: boolean;
  readonly rlMode?: boolean;
}

interface PromptAssemblyContext {
  readonly scope?: unknown;
  readonly agent?: unknown;
  readonly signal?: AbortSignal;
  readonly [key: string]: unknown;
}

interface PromptSectionRecord {
  readonly name?: string;
  readonly order?: number;
  readonly text?: string;
  readonly [key: string]: unknown;
}

interface PromptAssemblyResult {
  readonly sections?: readonly PromptSectionRecord[];
  readonly [key: string]: unknown;
}

interface SkillsSnapshotServiceLike {
  snapshot?(options: Record<string, unknown>): Promise<{
    readonly skills?: readonly { readonly name?: unknown }[];
  }>;
}

interface WorkingDirectoryServiceLike {
  ensure?(scope: unknown, signal?: AbortSignal): Promise<string>;
}

/**
 * Render the unified kagari constitution prompt text.
 * @param options - optional tier, available skill set, and wait posture overrides.
 * @returns the assembled section body.
 */
export function constitutionText(options: ConstitutionTextOptions = {}): string {
  const tier = normalizePromptTier(options?.tier);
  if (options?.rlMode === true) {
    return renderRlConstitutionText(tier);
  }
  const availableSkills = options?.availableSkills;
  const waitByDefault =
    typeof options?.waitByDefault === "boolean" ? options.waitByDefault : getWaitByDefault();
  return renderTierText(tier, availableSkills, waitByDefault);
}

/**
 * Read currently visible skill names for one assembly context, failing open.
 */
async function resolveAvailableSkills(
  ctx: KagariContext,
  context: PromptAssemblyContext | undefined,
): Promise<ReadonlySet<string> | undefined> {
  if (typeof ctx.get !== "function") return undefined;
  const skills = ctx.get("skills") as SkillsSnapshotServiceLike | undefined;
  if (skills === undefined || typeof skills.snapshot !== "function") return undefined;
  try {
    const scope = context?.scope;
    const workingDirectory = ctx.get("workingDirectory") as WorkingDirectoryServiceLike | undefined;
    let cwd: string | undefined;
    if (
      scope !== undefined &&
      workingDirectory !== undefined &&
      typeof workingDirectory.ensure === "function"
    ) {
      cwd = await workingDirectory.ensure(scope, context?.signal);
    }
    const snapshot = await skills.snapshot({
      ...(cwd === undefined ? {} : { cwd }),
      ...(context?.signal === undefined ? {} : { signal: context.signal }),
      ...(scope === undefined ? {} : { scope }),
    });
    const list = Array.isArray(snapshot?.skills) ? snapshot.skills : [];
    const names = new Set<string>();
    for (const item of list) {
      if (typeof item?.name === "string" && item.name !== "") names.add(item.name);
    }
    return names;
  } catch {
    return undefined;
  }
}

/**
 * Register the unified constitution section and preset-scoped assembly cleanup:
 * - strips generic `harness:identity` on kagari task/inspector sessions so kagari owns its opener;
 * - strips ONLY `kagari:constitution` on `sidecar:infra` (preserving `deployment:persona-prefix`,
 *   which `dsh-mnemon` shadows to pass its idle-review instructions, `requestId`, and result schema);
 * - keeps L0 prefix verbatim on `sidecar:inspector` for KV-Cache reuse.
 * @param ctx - plugin context.
 */
export function apply(ctx: KagariContext, config: ConstitutionPluginConfig = {}): void {
  const postureScope = scopeKeyOf(ctx);
  const rlMode = config?.rlMode === true;
  ctx.effect?.(
    () =>
      ctx.systemPrompt?.section({
        name: "kagari:constitution",
        order: SECTION_ORDER.constitution,
        text: (context: PromptAssemblyContext = {}) =>
          constitutionText({
            tier: resolvePromptTier(context),
            waitByDefault: getWaitByDefault(postureScope),
            rlMode,
          }),
      }),
    "kagari-constitution.section()",
  );

  if (typeof ctx.on !== "function") return;
  const skillCache = new WeakMap<object, ReadonlySet<string>>();
  ctx.effect?.(() => {
    if (typeof ctx.on !== "function") return undefined;
    return ctx.on(
      "system-prompt/assemble",
      async (
        _assembly: unknown,
        context: PromptAssemblyContext | undefined,
        next: () => Promise<PromptAssemblyResult | undefined>,
      ) => {
        const result = await next();
        if (!Array.isArray(result?.sections)) return result;

        const tier = resolvePromptTier(context);
        let availableSkills: ReadonlySet<string> | undefined;
        if (!rlMode && tier !== "sidecar:infra") {
          const cacheKey = context?.scope ?? context?.agent;
          const objectKey =
            cacheKey !== undefined && cacheKey !== null && typeof cacheKey === "object"
              ? cacheKey
              : undefined;
          availableSkills = objectKey !== undefined ? skillCache.get(objectKey) : undefined;
          if (availableSkills === undefined) {
            availableSkills = await resolveAvailableSkills(ctx, context);
            if (availableSkills !== undefined && objectKey !== undefined) {
              skillCache.set(objectKey, availableSkills);
            }
          }
        }

        const nextText = constitutionText({
          tier,
          availableSkills,
          waitByDefault: getWaitByDefault(postureScope),
          rlMode,
        });
        let changed = false;
        const sections: PromptSectionRecord[] = [];
        for (const section of result.sections) {
          // Infrastructure Sidecars (e.g. dsh-mnemon) shadow `deployment:persona-prefix`
          // with their own instructions, `requestId`, and `mnemon_subagent_result` schema.
          // Drop ONLY `kagari:constitution` and leave all infra-owned sections intact.
          if (tier === "sidecar:infra") {
            if (section?.name === "kagari:constitution") {
              changed = true;
              continue;
            }
            sections.push(section);
            continue;
          }
          // Strip DSH's generic one-line identity opener inside kagari task/inspector sessions.
          if (section?.name === "harness:identity") {
            changed = true;
            continue;
          }
          if (section?.name === "kagari:constitution") {
            if (section.text !== nextText) {
              changed = true;
              sections.push({ ...section, text: nextText });
            } else {
              sections.push(section);
            }
            continue;
          }
          sections.push(section);
        }
        return changed ? { ...result, sections } : result;
      },
    );
  }, "kagari-constitution.assemble");
}
