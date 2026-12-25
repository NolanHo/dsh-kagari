/**
 * Barrel export for NVIDIA SoL-Pi-inspired efficiency & RL telemetry plugins.
 * @module plugins/sol-pi
 */

export * as actionFusionPlugin from "./action-fusion.ts";
export * as economicCompactPlugin from "./economic-compact.ts";
export * as evidenceReducerPlugin from "./evidence-reducer.ts";
export * as hybridPtcPlugin from "./hybrid-ptc.ts";
export * as observationPackPlugin from "./observation-pack.ts";

export {
  EfficiencyLedger,
  type ActionFusionLedgerEntry,
  type EconomicCompactLedgerEntry,
  type EfficiencyLedgerConfig,
  type EfficiencyLedgerEntry,
  type EfficiencyLedgerRecord,
  type EfficiencyLedgerSummary,
  type EvidenceReducerLedgerEntry,
  type HybridPtcLedgerEntry,
  type ObservationPackLedgerEntry,
} from "./ledger.ts";

export {
  FileMutationQueue,
  THEN_RUN_FAILED,
  THEN_RUN_SKIPPED_PREFIX,
  THEN_RUN_SUCCEEDED,
  apply as applyActionFusion,
  canonicalQueueKey,
  checkNoConcurrentModification,
  inject as actionFusionInject,
  name as actionFusionName,
  renderEditAndRunResult,
  resolveToolPath,
  sha256File,
  type ActionFusionConfig,
  type EditAndRunArgs,
  type EditAndRunResult,
  type ThenRunOutcome,
  type ThenRunSpec,
} from "./action-fusion.ts";

export {
  DEFAULT_EXCERPT_HEAD_BYTES,
  DEFAULT_EXCERPT_TAIL_BYTES,
  DEFAULT_FULL_SENDS,
  DEFAULT_THRESHOLD_BYTES,
  HARD_MAX_RECALL_BYTES,
  HARD_MAX_RECALL_LINES,
  ObservationPackStore,
  apply as applyObservationPack,
  inject as observationPackInject,
  isObservationId,
  name as observationPackName,
  type ArchivedObservation,
  type ObsRecallArgs,
  type ObservationPackConfig,
  type ObservationRecallResult,
} from "./observation-pack.ts";

export {
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_QUOTES,
  DEFAULT_MAX_QUOTE_CHARS,
  DEFAULT_MIN_BYTES,
  DIAGNOSTIC_COMMAND_RE,
  FAILURE_SIGNAL_RE,
  LIKELY_SECRET_RE,
  RECEIPT_SCHEMA,
  apply as applyEvidenceReducer,
  archiveDiagnosticLog,
  buildLlmReducerPrompt,
  extractDeterministicReceipt,
  formatReceipt,
  inject as evidenceReducerInject,
  name as evidenceReducerName,
  validateReceipt,
  type ArchivedDiagnosticLog,
  type EvidenceKind,
  type EvidenceReducerConfig,
  type RawEvidenceItem,
  type RawEvidenceReceipt,
  type ReceiptValidationResult,
  type ValidateReceiptOptions,
  type ValidatedEvidenceReceipt,
  type VerifiedEvidenceItem,
} from "./evidence-reducer.ts";

export {
  DEFAULT_CACHE_WRITE_READ_RATIO,
  DEFAULT_FIRST_COMPACTION_REQUEST_SCALE,
  DEFAULT_MEMO_TOKENS,
  DEFAULT_MIN_REQUESTS_SINCE_COMPACTION,
  DEFAULT_RESERVE_TOKENS,
  DEFAULT_SUBSEQUENT_COMPACTION_MARGIN,
  EconomicCompactionController,
  apply as applyEconomicCompact,
  createInitialEconomicState,
  evaluateCompaction,
  name as economicCompactName,
  resolveEconomicConfig,
  type EconomicCompactConfig,
  type EconomicCompactionDecisionKind,
  type EconomicCompactionEvaluation,
  type EconomicCompactionInput,
  type EconomicCompactionReason,
  type EconomicSessionState,
  type ResolvedEconomicCompactConfig,
} from "./economic-compact.ts";

export {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_PARALLEL_SUB_CALLS,
  DEFAULT_MAX_SUB_CALLS,
  DEFAULT_MAX_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  HYBRID_PTC_PROMPT_TEXT,
  HYBRID_PTC_SECTION_NAME,
  HYBRID_PTC_SECTION_ORDER,
  MIN_TIMEOUT_FLOOR_MS,
  apply as applyHybridPtc,
  inject as hybridPtcInject,
  name as hybridPtcName,
  renderRunCodeResult,
  type HybridPtcConfig,
  type RunCodeArgs,
  type RunCodeResult,
} from "./hybrid-ptc.ts";
