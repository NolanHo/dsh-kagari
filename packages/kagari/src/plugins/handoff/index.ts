/** Compatibility re-export backed by standalone `dsh-handoff`. */
export {
  DEFAULT_RETAIN_RATIO,
  DEFAULT_RETAIN_RECENT_TOKENS,
  DEFAULT_TARGET_CEILING_TOKENS,
  DEFAULT_THRESHOLD_RATIO,
  HandoffEngine,
  KagariHandoffEngine,
  buildHandoffInstruction,
  resolveHandoffBudgets,
  selectBalancedTailCut,
  type HandoffConfig,
  type HandoffInstructionOptions,
  type KagariHandoffConfig,
} from "dsh-handoff";
export { default } from "dsh-handoff";

export const name = "kagari-handoff";
