/** Compatibility re-export backed by standalone `dsh-observation-pack`. */
export {
  Config,
  DEFAULT_FULL_SENDS,
  DEFAULT_HEAD_BYTES,
  DEFAULT_RECALL_LIMIT_BYTES,
  DEFAULT_TAIL_BYTES,
  DEFAULT_THRESHOLD_BYTES,
  ObservationPackStore,
  apply,
  inject,
  sliceUtf8Head,
  sliceUtf8Tail,
  type ObservationPackConfig,
} from "dsh-observation-pack";

export const name = "kagari-observation-pack";
