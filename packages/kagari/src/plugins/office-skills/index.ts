/**
 * `kagari-office-skills` — keep the Office capability, pay for one catalog line.
 *
 * The host's `dsh-skill-office` provider lists four skills: the `office` router
 * plus three authoring skills, 385 characters of description in every session's
 * catalog. Its own provider cannot mark any of them on-demand (it hardcodes both
 * invocation flags), and disabling the row would take the three tools with it:
 * the Office tools are admitted only after a successful load of an activation
 * skill, so the skills and the capability stand or fall together.
 *
 * What makes the split possible is that the router alone admits the tools. Keep
 * `office` resident and loadable through the `skill` tool, and the three
 * authoring skills can leave the catalog: the model reads their bodies from the
 * host's asset directory, exactly like every other on-demand skill.
 *
 * So this provider shadows the host's four names from the preset layer, where a
 * nearer layer wins a duplicate name outright. It carries no skill content:
 * descriptions and bodies are read from the configured asset directory at list
 * and get time, so a host upgrade reaches the model without a second copy here.
 * Only the router body is ours, because the host's version tells the model to
 * load the three by name — which is precisely what stops working.
 *
 * Without `assets` this plugin registers no provider and the host serves all
 * four skills unchanged.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { splitFrontmatter, type SkillInvocation, type SkillResourceBase } from "../skills/index.ts";
import type { KagariContext } from "../../types/dsh.ts";

export interface OfficeSkillCandidate {
  readonly name: string;
  readonly description: string;
  readonly rank: number;
  readonly source: "bundled";
  readonly provider: typeof PROVIDER;
  readonly invocation: SkillInvocation;
  readonly path?: string;
  readonly resourceBase: SkillResourceBase;
  readonly locator: string;
}

export interface OfficeSkillLoaded {
  readonly name: string;
  readonly description: string;
  readonly source: "bundled";
  readonly provider: typeof PROVIDER;
  readonly invocation: SkillInvocation;
  readonly path?: string;
  readonly resourceBase: SkillResourceBase;
  readonly content: string;
}

export interface OfficeSkillsConfig {
  readonly assets?: string;
}

export interface OfficeSkillsContext extends KagariContext {
  readonly skills: {
    registerProvider(
      factory: () => {
        readonly name: string;
        list(): Promise<{
          readonly candidates: readonly OfficeSkillCandidate[];
          readonly complete: true;
        }>;
        get(candidate: { readonly name: string }): Promise<OfficeSkillLoaded | undefined>;
      },
    ): unknown;
  };
}

export const name = "kagari-office-skills";

// The skill registry is the only service this plugin needs.
export const inject = ["skills"];

/** Registry provider name; every candidate must report exactly this value. */
export const PROVIDER = "kagari-office";

/** Bundle-owned candidates rank with the built-in skills; the layer already wins. */
const BUNDLED_RANK = 600;

// Model-facing catalog line for the router. The three authoring descriptions
// come from the host assets, so this is the only description kagari owns.
// Prompt surface, model-visible:
//   "Office 文件（Word / PowerPoint / Excel）的创建、读取与编辑：加载后
//    office_render / office_convert / office_recalculate 可用，再按格式读对应正文。"
// 中文：目录行只交代三件事——能力是 Office 文档的创建/读取/编辑、加载本技能会让三个
// office 工具上线、正文要按格式另外读。不写「加载 office-docx」这类会失效的指令，也不
// 写路径（路径在加载后的正文里给，那里能给出真实绝对路径）。
export const DESCRIPTION =
  "Office 文件（Word / PowerPoint / Excel）的创建、读取与编辑：加载后 office_render / office_convert / office_recalculate 可用，再按格式读对应正文。";

/** The one skill that stays resident; loading it admits the Office tools. */
const ROUTER = "office";

/** Authoring skills that move out of the catalog. */
const FORMAT_SKILLS = ["office-docx", "office-pptx", "office-xlsx"] as const;

const FORMAT_LABELS: Readonly<Record<string, string>> = {
  "office-docx": "Word 文档",
  "office-pptx": "PowerPoint 演示文稿",
  "office-xlsx": "Excel 工作簿",
};

interface OfficeAsset {
  readonly description: string;
  readonly body: string;
}

/**
 * Read one skill asset.
 */
async function readAsset(root: string, skillName: string): Promise<OfficeAsset | undefined> {
  let text: string;
  try {
    text = await readFile(join(root, skillName, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  const { data, body } = splitFrontmatter(text);
  const description = typeof data.description === "string" ? data.description.trim() : "";
  if (description === "") return undefined;
  return { description, body };
}

/**
 * Router body, generated with the real asset paths so the model never guesses.
 * @param root - configured asset directory.
 * @param present - authoring skills that actually exist.
 * @returns markdown body for the resident `office` skill.
 */
export function routerBody(root: string, present: readonly string[]): string {
  const path = (skillName: string): string =>
    join(root, skillName, "SKILL.md").split("\\").join("/");
  const lines = [
    "# Office 任务路由",
    "",
    "本技能加载后，`office_render` / `office_convert` / `office_recalculate` 在下一步的工具列表里。加载后仍不在，说明这次部署没挂 office 工具：按纯 Python 库的路径做，别假设工具存在。",
    "",
    "按格式读正文——它们不在会话目录里，直接读文件：",
    "",
    ...present.map(
      (skillName) => `- ${FORMAT_LABELS[skillName] ?? skillName}：\`${path(skillName)}\``,
    ),
    "",
    "只做渲染、转换或重算而不改内容时，不必读格式正文。读到的正文里出现的相对路径，按该文件所在目录解析。",
    "",
    "工具边界（不读格式正文也要守）：",
    "",
    "- `office_convert` 只接 Office 输入，不接 PDF；`format` 指明目标格式。",
    "- 只做 PDF 导出时，先确认拷出来的文件非空且以 `%PDF-` 开头，再交付，不要为它渲染。",
    "- 视觉检查（版式、配色、幻灯片内容）才用 `office_render`；用户说跳过就不渲染。",
    "",
    "临时产物要拷到目标位置；除非用户要求替换，保留已有文件；已加载的技能直接复用。",
    "",
    `完整路由规则见 \`${path(ROUTER)}\`；其中「Load office-docx」一句不适用，加载方式以上面的路径为准。`,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Build the shadow candidates from the configured asset directory.
 * @param root - configured asset directory.
 * @returns candidates, or an empty list when the router asset is missing.
 */
export async function listOfficeSkills(root: string): Promise<OfficeSkillCandidate[]> {
  const router = await readAsset(root, ROUTER);
  // Without the router asset there is nothing to shadow: the host provider must
  // keep serving all four, or the capability disappears.
  if (router === undefined) return [];
  const formatCandidates: OfficeSkillCandidate[] = [];
  for (const skillName of FORMAT_SKILLS) {
    const asset = await readAsset(root, skillName);
    if (asset === undefined) continue;
    formatCandidates.push({
      name: skillName,
      description: asset.description,
      rank: BUNDLED_RANK,
      source: "bundled",
      // The registry rejects a candidate whose provider differs from the
      // registered name, so this must stay in lockstep with PROVIDER.
      provider: PROVIDER,
      // Out of the catalog, still user-invocable by `/name`; the model reads the
      // body from `path`, which is the on-demand contract everywhere else.
      invocation: { modelInvocable: false, userInvocable: true },
      path: join(root, skillName, "SKILL.md"),
      resourceBase: { kind: "directory", path: join(root, skillName) },
      locator: skillName,
    });
  }
  return [
    {
      name: ROUTER,
      description: DESCRIPTION,
      rank: BUNDLED_RANK,
      source: "bundled",
      provider: PROVIDER,
      invocation: { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: "directory", path: root },
      locator: ROUTER,
    },
    ...formatCandidates,
  ];
}

export function apply(ctx: OfficeSkillsContext, config: OfficeSkillsConfig = {}): void {
  const assets = typeof config.assets === "string" ? config.assets.trim() : "";
  if (assets === "") return; // No configuration: the host provider serves the four skills.
  if (!isAbsolute(assets)) {
    // The host provider rejects a relative asset root for the same reason: the
    // resolved directory would depend on the process working directory.
    ctx.logger?.warn?.(
      `kagari-office-skills: assets must be an absolute directory; got "${assets}" — leaving the host skills in place`,
    );
    return;
  }
  ctx.skills.registerProvider(() => ({
    name: PROVIDER,
    async list() {
      return { candidates: await listOfficeSkills(assets), complete: true as const };
    },
    async get(candidate) {
      const candidates = await listOfficeSkills(assets);
      const summary = candidates.find((entry) => entry.name === candidate.name);
      if (summary === undefined) return undefined;
      const { locator: _locator, rank: _rank, ...rest } = summary;
      if (candidate.name === ROUTER) {
        const present = candidates
          .filter((entry) => entry.name !== ROUTER)
          .map((entry) => entry.name);
        return { ...rest, content: routerBody(assets, present) };
      }
      const asset = await readAsset(assets, candidate.name);
      if (asset === undefined) return undefined;
      return { ...rest, content: asset.body };
    },
  }));
}
