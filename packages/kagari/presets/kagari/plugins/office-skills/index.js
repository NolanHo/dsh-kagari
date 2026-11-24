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
import { join } from "node:path";

import { splitFrontmatter } from "../skills/index.js";

export const name = "kagari-office-skills";

// The skill registry is the only service this plugin needs.
export const inject = ["skills"];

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
const FORMAT_SKILLS = ["office-docx", "office-pptx", "office-xlsx"];

const FORMAT_LABELS = {
  "office-docx": "Word 文档",
  "office-pptx": "PowerPoint 演示文稿",
  "office-xlsx": "Excel 工作簿",
};

/**
 * Read one skill asset.
 * @param {string} root - configured asset directory.
 * @param {string} skillName - skill directory name.
 * @returns {Promise<{description: string, body: string} | undefined>} parsed asset, or undefined when unreadable.
 */
async function readAsset(root, skillName) {
  let text;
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
 * @param {string} root - configured asset directory.
 * @param {ReadonlyArray<string>} present - authoring skills that actually exist.
 * @returns {string} markdown body for the resident `office` skill.
 */
export function routerBody(root, present) {
  const lines = [
    "# Office 任务路由",
    "",
    "本技能加载后，`office_render` / `office_convert` / `office_recalculate` 在下一步的工具列表里；它们不在时，说明这一轮还没加载过 office，先加载它再继续。",
    "",
    "按格式读正文——它们不在会话目录里，直接读文件：",
    "",
    ...present.map(
      (skillName) =>
        `- ${FORMAT_LABELS[skillName] ?? skillName}：\`${join(root, skillName, "SKILL.md").split("\\").join("/")}\``,
    ),
    "",
    "只做渲染、转换或重算而不改内容时，不必读格式正文。读到的正文里出现的相对路径，按该文件所在目录解析。",
    "",
    `完整路由规则（含 PDF 导出与转换的边界）见 \`${join(root, ROUTER, "SKILL.md").split("\\").join("/")}\`；其中「Load office-docx」一句不适用，加载方式以上面的路径为准。`,
    "",
    "临时产物要拷到目标位置；除非用户要求替换，保留已有文件；已加载的技能直接复用。",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Build the shadow candidates from the configured asset directory.
 * @param {string} root - configured asset directory.
 * @returns {Promise<ReadonlyArray<Record<string, any>>>} candidates, or an empty list when the router asset is missing.
 */
export async function listOfficeSkills(root) {
  const router = await readAsset(root, ROUTER);
  // Without the router asset there is nothing to shadow: the host provider must
  // keep serving all four, or the capability disappears.
  if (router === undefined) return [];
  const present = [];
  const formatCandidates = [];
  for (const skillName of FORMAT_SKILLS) {
    const asset = await readAsset(root, skillName);
    if (asset === undefined) continue;
    present.push(skillName);
    formatCandidates.push({
      name: skillName,
      description: asset.description,
      rank: BUNDLED_RANK,
      source: "bundled",
      provider: "kagari",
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
      provider: "kagari",
      invocation: { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: "directory", path: root },
      locator: ROUTER,
    },
    ...formatCandidates,
  ];
}

/**
 * @param {object} ctx - plugin context with `skills`.
 * @param {{ assets?: string }} [config] - configured asset directory; absent means no-op.
 */
export function apply(ctx, config = {}) {
  const assets = typeof config.assets === "string" ? config.assets.trim() : "";
  if (assets === "") return; // No configuration: the host provider serves the four skills.
  ctx.skills.registerProvider(() => ({
    name: "kagari-office",
    async list() {
      return { candidates: await listOfficeSkills(assets), complete: true };
    },
    async get(candidate) {
      const candidates = await listOfficeSkills(assets);
      const summary = candidates.find((entry) => entry.name === candidate.name);
      if (summary === undefined) return undefined;
      const { locator, rank, ...rest } = summary;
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
