/**
 * Kagari Web Settings section rendered inside DSH's `settings.section` slot.
 *
 * Uses only `@deepseek-ai/dsh-client-ui-primitives` atoms and `--dsw-*` CSS
 * tokens so the client bundle respects the platform module-table purity gate.
 * @module client/SettingsSection
 */

import { useEffect, useRef } from "react";
import {
  Button,
  Input,
  SegmentedControl,
  Switch,
  Tag,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  AskBehaviorFieldView,
  AskTimeoutBehavior,
  AskUserFieldKey,
  FieldValidationError,
  KagariFieldKey,
  KagariFieldView,
  KagariSettingsState,
} from "./settings-controller.ts";
import type { TranslateFn } from "./types.ts";

export interface KagariSettingsSectionProps {
  readonly t: TranslateFn;
  readonly close?: () => void;
  readonly useKagariSettings: <T>(selector: (state: KagariSettingsState) => T) => T;
  readonly setBoolean: (key: KagariFieldKey, value: boolean) => void;
  readonly setText: (key: KagariFieldKey, text: string) => void;
  readonly resetField: (key: KagariFieldKey) => void;
  readonly setAskTimeoutText?: (text: string) => void;
  readonly setAskBehavior?: (
    key: "timeoutBehavior" | "goalTimeoutBehavior",
    value: AskTimeoutBehavior,
  ) => void;
  readonly resetAskField?: (key: AskUserFieldKey) => void;
  readonly save: () => Promise<boolean>;
  readonly discard: () => void;
}

interface ToggleRowProps {
  readonly field: KagariFieldView;
  readonly label: string;
  readonly hint: string;
  readonly overriddenLabel: string;
  readonly resetLabel: string;
  readonly disabled: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly onReset: () => void;
}

function ToggleRow(props: ToggleRowProps) {
  return (
    <div className="kagari-settings-row kagari-settings-row-toggle">
      <div className="kagari-settings-row-main">
        <div className="kagari-settings-row-head">
          <span className="kagari-settings-label">{props.label}</span>
          {props.field.overridden ? (
            <span className="kagari-settings-badges">
              <Tag tone="neutral">{props.overriddenLabel}</Tag>
              <button
                type="button"
                className="kagari-settings-reset-link"
                disabled={props.disabled}
                onClick={props.onReset}
              >
                {props.resetLabel}
              </button>
            </span>
          ) : null}
        </div>
        <p className="kagari-settings-hint">{props.hint}</p>
      </div>
      <Switch
        checked={props.field.checked}
        onChange={props.onChange}
        label={props.label}
        disabled={props.disabled}
      />
    </div>
  );
}

interface TextFieldLike {
  readonly text: string;
  readonly overridden: boolean;
}

interface TextRowProps {
  readonly id: string;
  readonly field: TextFieldLike;
  readonly label: string;
  readonly hint: string;
  readonly placeholder?: string;
  readonly numeric?: boolean;
  readonly errorText: string | null;
  readonly overriddenLabel: string;
  readonly resetLabel: string;
  readonly disabled: boolean;
  readonly onChange: (text: string) => void;
  readonly onReset: () => void;
}

function TextRow(props: TextRowProps) {
  return (
    <div className="kagari-settings-row">
      <div className="kagari-settings-row-head">
        <label className="kagari-settings-label" htmlFor={props.id}>
          {props.label}
        </label>
        {props.field.overridden ? (
          <span className="kagari-settings-badges">
            <Tag tone="neutral">{props.overriddenLabel}</Tag>
            <button
              type="button"
              className="kagari-settings-reset-link"
              disabled={props.disabled}
              onClick={props.onReset}
            >
              {props.resetLabel}
            </button>
          </span>
        ) : null}
      </div>
      <Input
        id={props.id}
        className="kagari-settings-input"
        type="text"
        inputMode={props.numeric === true ? "numeric" : undefined}
        value={props.field.text}
        placeholder={props.placeholder}
        disabled={props.disabled}
        aria-invalid={props.errorText !== null ? true : undefined}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      />
      {props.errorText !== null ? (
        <p className="kagari-settings-error" role="alert">
          {props.errorText}
        </p>
      ) : (
        <p className="kagari-settings-hint">{props.hint}</p>
      )}
    </div>
  );
}

interface BehaviorRowProps {
  readonly id: string;
  readonly field: AskBehaviorFieldView;
  readonly label: string;
  readonly hint: string;
  readonly nativeLabel: string;
  readonly defaultLabel: string;
  readonly overriddenLabel: string;
  readonly resetLabel: string;
  readonly disabled: boolean;
  readonly onChange: (value: AskTimeoutBehavior) => void;
  readonly onReset: () => void;
}

function BehaviorRow(props: BehaviorRowProps) {
  return (
    <div className="kagari-settings-row">
      <div className="kagari-settings-row-head">
        <span className="kagari-settings-label">{props.label}</span>
        {props.field.overridden ? (
          <span className="kagari-settings-badges">
            <Tag tone="neutral">{props.overriddenLabel}</Tag>
            <button
              type="button"
              className="kagari-settings-reset-link"
              disabled={props.disabled}
              onClick={props.onReset}
            >
              {props.resetLabel}
            </button>
          </span>
        ) : null}
      </div>
      <SegmentedControl<AskTimeoutBehavior>
        id={props.id}
        className="kagari-settings-segmented"
        label={props.label}
        value={props.field.value}
        disabled={props.disabled}
        options={[
          { value: "native", label: props.nativeLabel },
          { value: "default", label: props.defaultLabel },
        ]}
        onChange={props.onChange}
      />
      <p className="kagari-settings-hint">{props.hint}</p>
    </div>
  );
}

function fieldErrorText(error: FieldValidationError, t: TranslateFn): string | null {
  if (error === null) return null;
  return t(error);
}

export function KagariSettingsSection(props: KagariSettingsSectionProps) {
  const { t } = props;
  const state = props.useKagariSettings((snapshot) => snapshot);
  const discardRef = useRef(props.discard);
  discardRef.current = props.discard;
  useEffect(() => () => discardRef.current(), []);

  const disabled = !state.writable || state.saving;
  const askDisabled = state.askUser === null || !state.askUser.writable || state.saving;
  const canSave = state.canSave;
  const overriddenLabel = t("overridden");
  const resetLabel = t("resetField");

  const feedbackText =
    state.feedback === "saved"
      ? t("saved")
      : state.feedback === "conflict"
        ? t("saveConflict")
        : state.feedback === "saveError"
          ? (state.feedbackDetail ?? t("saveError"))
          : state.feedback === "failed"
            ? t("saveFailed")
            : null;
  const feedbackIsError =
    state.feedback === "conflict" || state.feedback === "saveError" || state.feedback === "failed";

  return (
    <section className="kagari-settings" data-kagari-settings-section="true">
      <div className="kagari-settings-head">
        <h2 className="kagari-settings-title">{t("title")}</h2>
        <p className="kagari-settings-intro">{t("intro")}</p>
        <p className="kagari-settings-notice" role="status">
          {t("liveNotice")}
        </p>
      </div>

      {state.status === "loading" ? (
        <p className="kagari-settings-banner" role="status">
          {t("loading")}
        </p>
      ) : state.status === "unavailable" ? (
        <p className="kagari-settings-banner" role="status">
          {t("unavailable")}
        </p>
      ) : (
        <>
          {!state.writable ? (
            <p className="kagari-settings-banner" role="status">
              {t("readOnly")}
            </p>
          ) : null}

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupGuards")}</h3>
            <div className="kagari-settings-card">
              <ToggleRow
                field={state.fields.constitutionProactiveGoal}
                label={t("constitutionProactiveGoalLabel")}
                hint={t("constitutionProactiveGoalHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("constitutionProactiveGoal", checked);
                }}
                onReset={() => {
                  props.resetField("constitutionProactiveGoal");
                }}
              />
              <ToggleRow
                field={state.fields.exitGuardEnabled}
                label={t("exitGuardEnabledLabel")}
                hint={t("exitGuardEnabledHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("exitGuardEnabled", checked);
                }}
                onReset={() => {
                  props.resetField("exitGuardEnabled");
                }}
              />
              <ToggleRow
                field={state.fields.exitGuardGuardJobs}
                label={t("exitGuardGuardJobsLabel")}
                hint={t("exitGuardGuardJobsHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("exitGuardGuardJobs", checked);
                }}
                onReset={() => {
                  props.resetField("exitGuardGuardJobs");
                }}
              />
              <TextRow
                id="kagari-settings-exit-guard-max-wait"
                field={state.fields.exitGuardMaxWaitMs}
                label={t("exitGuardMaxWaitMsLabel")}
                hint={t("exitGuardMaxWaitMsHint")}
                numeric
                errorText={fieldErrorText(state.fields.exitGuardMaxWaitMs.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("exitGuardMaxWaitMs", text);
                }}
                onReset={() => {
                  props.resetField("exitGuardMaxWaitMs");
                }}
              />
              <ToggleRow
                field={state.fields.dirtyEditGuardEnabled}
                label={t("dirtyEditGuardEnabledLabel")}
                hint={t("dirtyEditGuardEnabledHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("dirtyEditGuardEnabled", checked);
                }}
                onReset={() => {
                  props.resetField("dirtyEditGuardEnabled");
                }}
              />
              <TextRow
                id="kagari-settings-dirty-edit-max-nudges"
                field={state.fields.dirtyEditGuardMaxNudges}
                label={t("dirtyEditGuardMaxNudgesLabel")}
                hint={t("dirtyEditGuardMaxNudgesHint")}
                numeric
                errorText={fieldErrorText(state.fields.dirtyEditGuardMaxNudges.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("dirtyEditGuardMaxNudges", text);
                }}
                onReset={() => {
                  props.resetField("dirtyEditGuardMaxNudges");
                }}
              />
            </div>
          </div>

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupBlindVerifier")}</h3>
            <div className="kagari-settings-card">
              <ToggleRow
                field={state.fields.blindVerifierEnabled}
                label={t("blindVerifierEnabledLabel")}
                hint={t("blindVerifierEnabledHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("blindVerifierEnabled", checked);
                }}
                onReset={() => {
                  props.resetField("blindVerifierEnabled");
                }}
              />
              <div className="kagari-settings-row">
                <div className="kagari-settings-row-head">
                  <span className="kagari-settings-label">
                    {t("blindVerifierTriggerModeLabel")}
                  </span>
                  {state.fields.blindVerifierTriggerMode.overridden ? (
                    <span className="kagari-settings-badges">
                      <Tag tone="neutral">{overriddenLabel}</Tag>
                      <button
                        type="button"
                        className="kagari-settings-reset-link"
                        disabled={disabled}
                        onClick={() => {
                          props.resetField("blindVerifierTriggerMode");
                        }}
                      >
                        {resetLabel}
                      </button>
                    </span>
                  ) : null}
                </div>
                <SegmentedControl<string>
                  id="kagari-settings-blind-trigger-mode"
                  className="kagari-settings-segmented"
                  label={t("blindVerifierTriggerModeLabel")}
                  value={state.fields.blindVerifierTriggerMode.text || "goal-exit-or-code-changes"}
                  disabled={disabled}
                  options={[
                    { value: "goal-exit-or-code-changes", label: t("blindTriggerGoalOrCode") },
                    { value: "goal-exit", label: t("blindTriggerGoalExit") },
                    { value: "code-changes", label: t("blindTriggerCodeChanges") },
                  ]}
                  onChange={(value) => {
                    props.setText("blindVerifierTriggerMode", value);
                  }}
                />
                <p className="kagari-settings-hint">{t("blindVerifierTriggerModeHint")}</p>
              </div>
              <ToggleRow
                field={state.fields.blindVerifierAuditGoalPause}
                label={t("blindVerifierAuditGoalPauseLabel")}
                hint={t("blindVerifierAuditGoalPauseHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("blindVerifierAuditGoalPause", checked);
                }}
                onReset={() => {
                  props.resetField("blindVerifierAuditGoalPause");
                }}
              />
              <ToggleRow
                field={state.fields.blindVerifierAuditTextOnlyTurns}
                label={t("blindVerifierAuditTextOnlyTurnsLabel")}
                hint={t("blindVerifierAuditTextOnlyTurnsHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("blindVerifierAuditTextOnlyTurns", checked);
                }}
                onReset={() => {
                  props.resetField("blindVerifierAuditTextOnlyTurns");
                }}
              />
              <TextRow
                id="kagari-settings-blind-max-steps"
                field={state.fields.blindVerifierMaxSteps}
                label={t("blindVerifierMaxStepsLabel")}
                hint={t("blindVerifierMaxStepsHint")}
                numeric
                errorText={fieldErrorText(state.fields.blindVerifierMaxSteps.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("blindVerifierMaxSteps", text);
                }}
                onReset={() => {
                  props.resetField("blindVerifierMaxSteps");
                }}
              />
              <TextRow
                id="kagari-settings-blind-max-reviews"
                field={state.fields.blindVerifierMaxReviews}
                label={t("blindVerifierMaxReviewsLabel")}
                hint={t("blindVerifierMaxReviewsHint")}
                numeric
                errorText={fieldErrorText(state.fields.blindVerifierMaxReviews.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("blindVerifierMaxReviews", text);
                }}
                onReset={() => {
                  props.resetField("blindVerifierMaxReviews");
                }}
              />
              <TextRow
                id="kagari-settings-blind-provider"
                field={state.fields.blindVerifierProvider}
                label={t("blindVerifierProviderLabel")}
                hint={t("blindVerifierProviderHint")}
                placeholder={t("defaultProviderPlaceholder")}
                errorText={state.providerModelError ? t("providerModelPair") : null}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("blindVerifierProvider", text);
                }}
                onReset={() => {
                  props.resetField("blindVerifierProvider");
                }}
              />
              <TextRow
                id="kagari-settings-blind-model"
                field={state.fields.blindVerifierModel}
                label={t("blindVerifierModelLabel")}
                hint={t("blindVerifierModelHint")}
                placeholder={t("defaultModelPlaceholder")}
                errorText={state.providerModelError ? t("providerModelPair") : null}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("blindVerifierModel", text);
                }}
                onReset={() => {
                  props.resetField("blindVerifierModel");
                }}
              />
            </div>
          </div>

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupHandoff")}</h3>
            <div className="kagari-settings-card">
              <TextRow
                id="kagari-settings-handoff-ceiling"
                field={state.fields.handoffTargetCeilingTokens}
                label={t("handoffTargetCeilingTokensLabel")}
                hint={t("handoffTargetCeilingTokensHint")}
                numeric
                errorText={fieldErrorText(state.fields.handoffTargetCeilingTokens.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("handoffTargetCeilingTokens", text);
                }}
                onReset={() => {
                  props.resetField("handoffTargetCeilingTokens");
                }}
              />
              <TextRow
                id="kagari-settings-handoff-retain-tokens"
                field={state.fields.handoffRetainRecentTokens}
                label={t("handoffRetainRecentTokensLabel")}
                hint={t("handoffRetainRecentTokensHint")}
                numeric
                errorText={fieldErrorText(state.fields.handoffRetainRecentTokens.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("handoffRetainRecentTokens", text);
                }}
                onReset={() => {
                  props.resetField("handoffRetainRecentTokens");
                }}
              />
              <ToggleRow
                field={state.fields.handoffCachePriority}
                label={t("handoffCachePriorityLabel")}
                hint={t("handoffCachePriorityHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("handoffCachePriority", checked);
                }}
                onReset={() => {
                  props.resetField("handoffCachePriority");
                }}
              />
              <ToggleRow
                field={state.fields.handoffUnboundedOutput}
                label={t("handoffUnboundedOutputLabel")}
                hint={t("handoffUnboundedOutputHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("handoffUnboundedOutput", checked);
                }}
                onReset={() => {
                  props.resetField("handoffUnboundedOutput");
                }}
              />
              <ToggleRow
                field={state.fields.observationPackEnabled}
                label={t("observationPackEnabledLabel")}
                hint={t("observationPackEnabledHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("observationPackEnabled", checked);
                }}
                onReset={() => {
                  props.resetField("observationPackEnabled");
                }}
              />
              <TextRow
                id="kagari-settings-obspack-threshold"
                field={state.fields.observationPackThresholdBytes}
                label={t("observationPackThresholdBytesLabel")}
                hint={t("observationPackThresholdBytesHint")}
                numeric
                errorText={fieldErrorText(state.fields.observationPackThresholdBytes.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("observationPackThresholdBytes", text);
                }}
                onReset={() => {
                  props.resetField("observationPackThresholdBytes");
                }}
              />
              <TextRow
                id="kagari-settings-obspack-sends"
                field={state.fields.observationPackFullSends}
                label={t("observationPackFullSendsLabel")}
                hint={t("observationPackFullSendsHint")}
                numeric
                errorText={fieldErrorText(state.fields.observationPackFullSends.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("observationPackFullSends", text);
                }}
                onReset={() => {
                  props.resetField("observationPackFullSends");
                }}
              />
            </div>
          </div>

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupWebSearch")}</h3>
            <div className="kagari-settings-card">
              <TextRow
                id="kagari-settings-web-search-max"
                field={state.fields.webSearchMaxResults}
                label={t("webSearchMaxResultsLabel")}
                hint={t("webSearchMaxResultsHint")}
                numeric
                errorText={fieldErrorText(state.fields.webSearchMaxResults.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("webSearchMaxResults", text);
                }}
                onReset={() => {
                  props.resetField("webSearchMaxResults");
                }}
              />
              <TextRow
                id="kagari-settings-web-search-timeout"
                field={state.fields.webSearchTimeoutMs}
                label={t("webSearchTimeoutMsLabel")}
                hint={t("webSearchTimeoutMsHint")}
                numeric
                errorText={fieldErrorText(state.fields.webSearchTimeoutMs.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("webSearchTimeoutMs", text);
                }}
                onReset={() => {
                  props.resetField("webSearchTimeoutMs");
                }}
              />
            </div>
          </div>

          {state.askUser !== null ? (
            <div className="kagari-settings-group" data-kagari-ask-user-group="true">
              <h3 className="kagari-settings-group-title">{t("groupAskUser")}</h3>
              <div className="kagari-settings-card">
                <TextRow
                  id="kagari-settings-ask-timeout"
                  field={state.askUser.questionTimeoutSeconds}
                  label={t("askTimeoutSecondsLabel")}
                  hint={t("askTimeoutSecondsHint")}
                  errorText={fieldErrorText(state.askUser.questionTimeoutSeconds.error, t)}
                  overriddenLabel={overriddenLabel}
                  resetLabel={resetLabel}
                  disabled={askDisabled}
                  onChange={(text) => {
                    props.setAskTimeoutText?.(text);
                  }}
                  onReset={() => {
                    props.resetAskField?.("questionTimeoutSeconds");
                  }}
                />
                <BehaviorRow
                  id="kagari-settings-ask-timeout-behavior"
                  field={state.askUser.timeoutBehavior}
                  label={t("askTimeoutBehaviorLabel")}
                  hint={t("askTimeoutBehaviorHint")}
                  nativeLabel={t("askBehaviorNative")}
                  defaultLabel={t("askBehaviorDefault")}
                  overriddenLabel={overriddenLabel}
                  resetLabel={resetLabel}
                  disabled={askDisabled}
                  onChange={(value) => {
                    props.setAskBehavior?.("timeoutBehavior", value);
                  }}
                  onReset={() => {
                    props.resetAskField?.("timeoutBehavior");
                  }}
                />
                <BehaviorRow
                  id="kagari-settings-ask-goal-behavior"
                  field={state.askUser.goalTimeoutBehavior}
                  label={t("askGoalTimeoutBehaviorLabel")}
                  hint={t("askGoalTimeoutBehaviorHint")}
                  nativeLabel={t("askBehaviorNative")}
                  defaultLabel={t("askBehaviorDefault")}
                  overriddenLabel={overriddenLabel}
                  resetLabel={resetLabel}
                  disabled={askDisabled}
                  onChange={(value) => {
                    props.setAskBehavior?.("goalTimeoutBehavior", value);
                  }}
                  onReset={() => {
                    props.resetAskField?.("goalTimeoutBehavior");
                  }}
                />
              </div>
            </div>
          ) : null}

          <div className="kagari-settings-footer">
            <p
              className={
                feedbackIsError
                  ? "kagari-settings-status kagari-settings-status-error"
                  : "kagari-settings-status"
              }
              role={feedbackIsError ? "alert" : "status"}
            >
              {feedbackText ?? ""}
            </p>
            <div className="kagari-settings-actions">
              <Button
                variant="outline"
                size="sm"
                disabled={!state.dirty || state.saving}
                onClick={props.discard}
              >
                {t("reset")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!canSave}
                onClick={() => {
                  void props.save();
                }}
              >
                {state.saving ? t("saving") : t("save")}
              </Button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
