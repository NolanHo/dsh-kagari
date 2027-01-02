/** Compatibility re-export backed by standalone `dsh-quality-gate/dirty-edit`. */
export {
  Config,
  DEFAULT_MAX_NUDGES,
  NOTICE_SOURCE_KIND,
  analyzePtcCode,
  apply,
  inject,
  isShellMutationCommand,
  isVerificationCommand,
  type DirtyEditGuardConfig,
} from "dsh-quality-gate/dirty-edit";

export const name = "kagari-dirty-edit-guard";
