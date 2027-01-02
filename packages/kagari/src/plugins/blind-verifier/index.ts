/** Compatibility re-export backed by standalone `dsh-quality-gate/blind-verifier`. */
export {
  Config,
  DEFAULT_MAX_REVIEWS,
  DEFAULT_MAX_STEPS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_VERIFIER_MODEL,
  NOTICE_SOURCE_KIND,
  apply,
  buildSessionTurnIndex,
  collectWorkspaceGroundTruth,
  executeReadSessionTurns,
  extractSessionTurns,
  inject,
  parseVerdict,
  type BlindVerifierConfig,
  type BlindVerifierTriggerMode,
} from "dsh-quality-gate/blind-verifier";

export const name = "kagari-blind-verifier";
