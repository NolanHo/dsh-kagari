/** Compatibility re-export backed by standalone `dsh-quality-gate/exit-guard`. */
export {
  Config,
  DEFAULT_MAX_WAIT_MS,
  NOTICE_SOURCE_KIND,
  apply,
  inject,
  type ExitGuardConfig,
} from "dsh-quality-gate/exit-guard";

export const name = "kagari-exit-guard";
