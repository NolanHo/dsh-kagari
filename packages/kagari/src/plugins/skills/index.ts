/**
 * `kagari-skills` — serve the skills that ship inside this bundle.
 *
 * Some rules belong to kagari itself rather than to the owner's machine: the
 * development SOP is the clearest case. Shipping it as a skill the bundle owns
 * means a fresh download gets it without a second repository, and it keeps the
 * always-on prompt small.
 *
 * The provider reads `presets/kagari/skills/<name>/SKILL.md`, so a skill is just
 * a directory with frontmatter and a body; its sub-files stay on disk and reach
 * the model through `resourceBase`.
 */

import { readFile, readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { PRESET_ROOT } from "../../preset.ts";
import type { KagariContext } from "../../types/dsh.ts";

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
  readonly root?: string;
}

export interface SkillsProviderContext extends KagariContext {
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

export const name = "kagari-skills";

/** The skill registry is the only service this plugin needs. */
export const inject = ["skills"];

/** Bundle-owned skills outrank user directories but lose to project-local ones. */
const BUNDLED_RANK = 600;

/** Directory holding this bundle's skills, resolved from the preset root. */
const PRESET_SKILLS = new URL("skills/", PRESET_ROOT);
export const skillsDir = fileURLToPath(PRESET_SKILLS);

/**
 * Split a skill file into frontmatter and body.
 */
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

/**
 * Read one skill directory into a candidate.
 * @param dir - absolute skill directory.
 */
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

/**
 * List every skill directory under `root`.
 */
export async function listSkills(root: string = skillsDir): Promise<BundledSkillRecord[]> {
  let entries: Dirent<string>[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: BundledSkillRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skill = await readSkill(join(root, entry.name));
    if (skill !== undefined) found.push(skill);
  }
  return found.sort((left, right) => left.name.localeCompare(right.name));
}

export function apply(ctx: SkillsProviderContext, config: SkillsPluginConfig = {}): void {
  const root =
    typeof config.root === "string" && config.root.trim() !== "" ? config.root.trim() : skillsDir;
  ctx.skills.registerProvider(() => ({
    name: "kagari",
    async list() {
      const skills = await listSkills(root);
      // The body is only needed by `get`; the catalog carries the summary.
      return skills.map(({ body: _body, ...candidate }) => candidate);
    },
    async get(candidate) {
      const skill = await listSkills(root).then((all) =>
        all.find((entry) => entry.name === candidate.name),
      );
      if (skill === undefined) return undefined;
      const { body, ...summary } = skill;
      return { ...summary, content: body };
    },
  }));
}
