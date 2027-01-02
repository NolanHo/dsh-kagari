/** Compatibility re-export backed by standalone `dsh-shell-policy/admission`. */
export {
  DEFAULT_RULES,
  apply,
  createCommandEvaluator,
  evaluate,
  inject,
  type AdmissionPluginConfig,
  type AdmissionRuleConfig,
  type AdmissionScopeConfig,
  type CommandEvaluateOptions,
} from "dsh-shell-policy/admission";

export const name = "kagari-admission";
