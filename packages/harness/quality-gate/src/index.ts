/**
 * `dsh-quality-gate` — composable delivery quality gate suite for any DeepSeek
 * Harness preset (`standard`, `ptc`, `kagari`, `kagari-worker-ptc`, custom
 * presets) OR Host-global mounting (Supermesh-aware by default).
 *
 * Mount the full suite via `"dsh-quality-gate"`, or cherry-pick individual gates:
 * - `"dsh-quality-gate/dirty-edit"` — zero-LLM post-edit verification guard
 * - `"dsh-quality-gate/blind-verifier"` — clean-slate adversarial completion auditor
 * - `"dsh-quality-gate/exit-guard"` — subagent premature-exit guard & PTC wait exemptions
 * @module dsh-quality-gate
 */

import Schema from "@deepseek-ai/schemastery";
import {
  type GateContextLike,
  type GateScopeConfig,
  type SupermeshRole,
  detectSupermeshRole,
  isMnemonManagedAgent,
  isSupermeshWorkerAgent,
  registerPtcDeadlineExemption,
  resolveAgentCwd,
  resolveAgentPresetId,
  shouldApplyToAgent,
} from "./scope.ts";
import {
  type DirtyEditGuardConfig,
  Config as DirtyEditConfig,
  apply as applyDirtyEdit,
  analyzePtcCode,
  isShellMutationCommand,
  isVerificationCommand,
} from "./dirty-edit.ts";
import {
  type BlindVerifierConfig,
  type BlindVerifierTriggerMode,
  Config as BlindVerifierConfigSchema,
  apply as applyBlindVerifier,
  buildSessionTurnIndex,
  collectWorkspaceGroundTruth,
  executeReadSessionTurns,
  extractSessionTurns,
  parseVerdict,
} from "./blind-verifier.ts";
import {
  type ExitGuardConfig,
  Config as ExitGuardConfigSchema,
  apply as applyExitGuard,
} from "./exit-guard.ts";

export {
  analyzePtcCode,
  applyBlindVerifier,
  applyDirtyEdit,
  applyExitGuard,
  buildSessionTurnIndex,
  collectWorkspaceGroundTruth,
  detectSupermeshRole,
  executeReadSessionTurns,
  extractSessionTurns,
  isMnemonManagedAgent,
  isShellMutationCommand,
  isSupermeshWorkerAgent,
  isVerificationCommand,
  parseVerdict,
  registerPtcDeadlineExemption,
  resolveAgentCwd,
  resolveAgentPresetId,
  shouldApplyToAgent,
  type BlindVerifierConfig,
  type BlindVerifierTriggerMode,
  type DirtyEditGuardConfig,
  type ExitGuardConfig,
  type GateScopeConfig,
  type SupermeshRole,
};

export const name = "dsh-quality-gate";

export const inject = ["llm", "tools"] as const;

export interface QualityGateConfig {
  readonly scope?: GateScopeConfig;
  readonly supermeshReportGate?: boolean;
  readonly dirtyEdit?: DirtyEditGuardConfig;
  readonly blindVerifier?: BlindVerifierConfig;
  readonly exitGuard?: ExitGuardConfig;
}

export const Config = Schema.object({
  supermeshReportGate: Schema.boolean().default(true).volatile(),
  dirtyEdit: DirtyEditConfig,
  blindVerifier: BlindVerifierConfigSchema,
  exitGuard: ExitGuardConfigSchema,
});

/** Mount all enabled delivery quality gates with shared scope & Supermesh report gating. */
export function apply(ctx: GateContextLike, config: QualityGateConfig = {}): void {
  const sharedScope = config.scope;
  const sharedReportGate = config.supermeshReportGate;

  // Stage 1: zero-LLM dirty-edit guard (registers `tools/pre-execute` with `{ prepend: true }`).
  applyDirtyEdit(ctx, {
    ...(sharedScope === undefined ? {} : { scope: sharedScope }),
    ...(sharedReportGate === undefined ? {} : { supermeshReportGate: sharedReportGate }),
    ...config.dirtyEdit,
  });

  // Stage 2: clean-slate adversarial blind verifier.
  applyBlindVerifier(ctx, {
    ...(sharedScope === undefined ? {} : { scope: sharedScope }),
    ...(sharedReportGate === undefined ? {} : { supermeshReportGate: sharedReportGate }),
    ...config.blindVerifier,
  });

  // Subagent exit guard + PTC wait tool deadline exemptions.
  applyExitGuard(ctx, {
    ...(sharedScope === undefined ? {} : { scope: sharedScope }),
    ...config.exitGuard,
  });
}
