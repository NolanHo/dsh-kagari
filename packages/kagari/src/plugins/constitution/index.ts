/**
 * `kagari-constitution` — single-layer preset prompt section carrying portable
 * work principles, evidence discipline, 24/7 autonomy rules, hard safety gates,
 * and workflow skill routing.
 *
 * Restraint invariants (docs/HARNESS_DESIGN.md):
 * - Single flat layer (no L0/L1/L2 tier state machine).
 * - Never repeats official tool schemas, background-job mechanics, or PTC syntax.
 * - Drops only `kagari:constitution` on infrastructure sidecars (`dsh-mnemon`),
 *   leaving their own `deployment:persona-prefix` instructions intact.
 * - Strips generic `harness:identity` on normal kagari sessions so `persona`
 *   remains the single opener.
 * @module plugins/constitution
 */

import type { KagariContext } from "../../types/dsh.ts";
import { isMnemonManagedAgent } from "../lib/mnemon.ts";
import { SECTION_ORDER } from "../lib/sections.ts";
import { renderConstitutionText } from "./sections.ts";

export const name = "kagari-constitution";

export const inject = ["systemPrompt"] as const;

export interface ConstitutionConfig {
  /**
   * Encourage the model to proactively call `goal(set)` on multi-step tasks.
   * Defaults to `false` so interactive sessions enter Goal mode only when the
   * user explicitly invokes `/goal` or asks for unattended execution.
   */
  readonly proactiveGoal?: boolean;
}

export interface ConstitutionTextOptions {
  readonly availableSkills?: ReadonlySet<string>;
  readonly proactiveGoal?: boolean;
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
 * @param options - optional available skill set for conditional workflow rows.
 * @returns the assembled section body.
 */
export function constitutionText(options: ConstitutionTextOptions = {}): string {
  return renderConstitutionText(options.availableSkills, options.proactiveGoal === true);
}

/** Read currently visible skill names for one assembly context, failing open. */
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

export function apply(ctx: KagariContext, config: ConstitutionConfig = {}): void {
  const proactiveGoal = config.proactiveGoal === true;
  ctx.effect?.(
    () =>
      ctx.systemPrompt?.section({
        name: "kagari:constitution",
        order: SECTION_ORDER.constitution,
        text: (context: PromptAssemblyContext = {}) =>
          isMnemonManagedAgent(context.agent) ? "" : constitutionText({ proactiveGoal }),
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

        const isInfraSidecar = isMnemonManagedAgent(context?.agent);
        let availableSkills: ReadonlySet<string> | undefined;
        if (!isInfraSidecar) {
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

        const nextText = isInfraSidecar ? "" : constitutionText({ availableSkills, proactiveGoal });
        let changed = false;
        const sections: PromptSectionRecord[] = [];
        for (const section of result.sections) {
          if (isInfraSidecar) {
            if (section?.name === "kagari:constitution") {
              changed = true;
              continue;
            }
            sections.push(section);
            continue;
          }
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
