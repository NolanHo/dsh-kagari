/**
 * `dsh-kagari-skills` — standalone portable engineering SOP skill provider for
 * any DeepSeek Harness preset (`standard`, `ptc`, `kagari`, `kagari-worker-ptc`,
 * or custom presets).
 *
 * Reads `<package>/skills/<name>/SKILL.md`, exposes frontmatter summaries to
 * `ctx.skills.registerProvider(...)`, and supports optional `include` / `exclude`
 * allow/deny lists so minimal Worker presets can pick only the SOPs they need.
 * @module dsh-kagari-skills
 */

import { readFile, readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Schema from "@deepseek-ai/schemastery";
import { parse as parseYaml } from "yaml";

export interface FrontmatterSplit {
  readonly data: Record<string, unknown>;
  readonly body: string;
}

export interface SkillInvocation {
  readonly modelInvocable: boolean;
  readonly userInvocable: boolean;
}

export interface SkillResourceBase {
  readonly kind: "directory";
  readonly path: string;
}

export interface BundledSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly rank: number;
  readonly locator: string;
  readonly source: "bundled";
  readonly provider: "kagari";
  readonly invocation: SkillInvocation;
  readonly path: string;
  readonly resourceBase: SkillResourceBase;
}

export interface BundledSkillRecord extends BundledSkillSummary {
  readonly body: string;
}

export interface BundledSkillLoaded extends BundledSkillSummary {
  readonly content: string;
}

export interface SkillsPluginConfig {
  /** Override root directory containing `<skill>/SKILL.md` directories. */
  readonly root?: string;
  /** Optional allowlist of skill names to expose (empty = all skills). */
  readonly include?: readonly string[];
  /** Optional denylist of skill names to omit. */
  readonly exclude?: readonly string[];
}

export const Config = Schema.object({
  root: Schema.string().default("").volatile(),
  include: Schema.array(Schema.string()).default([]).volatile(),
  exclude: Schema.array(Schema.string()).default([]).volatile(),
});

export interface SkillsProviderContext {
  readonly skills: {
    registerProvider(
      factory: () => {
        readonly name: string;
        list(): Promise<BundledSkillSummary[]>;
        get(candidate: { readonly name: string }): Promise<BundledSkillLoaded | undefined>;
      },
    ): unknown;
  };
}

export const name = "dsh-kagari-skills";

/** The skill registry is the only service this plugin needs. */
export const inject = ["skills"] as const;

/** Bundle-owned skills outrank user directories but lose to project-local ones. */
const BUNDLED_RANK = 600;

/** Directory holding this package's bundled skills. */
const BUNDLED_SKILLS = new URL("../skills/", import.meta.url);
export const skillsDir = fileURLToPath(BUNDLED_SKILLS);

function unwrapVolatileValue<T>(value: unknown): T | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    "get" in value &&
    typeof (value as { readonly get?: unknown }).get === "function"
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

/** Split a skill file into frontmatter and body. */
export function splitFrontmatter(text: string): FrontmatterSplit {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (match === null) return { data: {}, body: text };
  const body = text.slice(match[0].length);
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch {
    return { data: {}, body };
  }
  return {
    data:
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {},
    body,
  };
}

/** Read one skill directory into a candidate record. */
export async function readSkill(dir: string): Promise<BundledSkillRecord | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  const { data, body } = splitFrontmatter(text);
  const skillName =
    typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim() : undefined;
  const description = typeof data.description === "string" ? data.description.trim() : undefined;
  if (skillName === undefined || description === undefined || description === "") return undefined;
  const onDemand = data.onDemand === true || data.disableModelInvocation === true;
  return {
    name: skillName,
    description,
    ...(typeof data.whenToUse === "string" ? { whenToUse: data.whenToUse } : {}),
    rank: BUNDLED_RANK,
    locator: dir,
    source: "bundled",
    provider: "kagari",
    invocation: { modelInvocable: !onDemand, userInvocable: true },
    path: join(dir, "SKILL.md"),
    resourceBase: { kind: "directory", path: dir },
    body,
  };
}

/** List every skill directory under `root`, optionally filtered by `include`/`exclude`. */
export async function listSkills(
  root: string = skillsDir,
  filter?: { readonly include?: readonly string[]; readonly exclude?: readonly string[] },
): Promise<BundledSkillRecord[]> {
  let entries: Dirent<string>[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const includeSet =
    filter?.include !== undefined && filter.include.length > 0
      ? new Set(filter.include.map((s) => s.trim()).filter(Boolean))
      : undefined;
  const excludeSet =
    filter?.exclude !== undefined && filter.exclude.length > 0
      ? new Set(filter.exclude.map((s) => s.trim()).filter(Boolean))
      : undefined;

  const found: BundledSkillRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skill = await readSkill(join(root, entry.name));
    if (skill === undefined) continue;
    if (includeSet !== undefined && !includeSet.has(skill.name)) continue;
    if (excludeSet !== undefined && excludeSet.has(skill.name)) continue;
    found.push(skill);
  }
  return found.sort((left, right) => left.name.localeCompare(right.name));
}

export function apply(ctx: SkillsProviderContext, config: SkillsPluginConfig = {}): void {
  const resolveRoot = () => {
    const raw = unwrapVolatileValue<string>(config.root);
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : skillsDir;
  };
  const resolveFilter = () => ({
    include: unwrapVolatileValue<readonly string[]>(config.include),
    exclude: unwrapVolatileValue<readonly string[]>(config.exclude),
  });

  ctx.skills.registerProvider(() => ({
    name: "kagari",
    async list() {
      const skills = await listSkills(resolveRoot(), resolveFilter());
      return skills.map(({ body: _body, ...candidate }) => candidate);
    },
    async get(candidate) {
      const skills = await listSkills(resolveRoot(), resolveFilter());
      const skill = skills.find((entry) => entry.name === candidate.name);
      if (skill === undefined) return undefined;
      const { body, ...summary } = skill;
      return { ...summary, content: body };
    },
  }));
}
