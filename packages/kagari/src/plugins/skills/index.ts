/** Compatibility re-export backed by standalone `dsh-kagari-skills`. */
export {
  Config,
  apply,
  inject,
  listSkills,
  readSkill,
  skillsDir,
  splitFrontmatter,
  type BundledSkillLoaded,
  type BundledSkillRecord,
  type BundledSkillSummary,
  type FrontmatterSplit,
  type SkillInvocation,
  type SkillResourceBase,
  type SkillsPluginConfig,
  type SkillsProviderContext,
} from "dsh-kagari-skills";

export const name = "kagari-skills";
