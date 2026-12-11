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
            <h3 className="kagari-settings-group-title">{t("groupDelegation")}</h3>
            <div className="kagari-settings-card">
              <ToggleRow
                field={state.fields.waitByDefault}
                label={t("waitByDefaultLabel")}
                hint={t("waitByDefaultHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("waitByDefault", checked);
                }}
                onReset={() => {
                  props.resetField("waitByDefault");
                }}
              />
              <TextRow
                id="kagari-settings-max-depth"
                field={state.fields.maxDepth}
                label={t("maxDepthLabel")}
                hint={t("maxDepthHint")}
                numeric
                errorText={fieldErrorText(state.fields.maxDepth.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("maxDepth", text);
                }}
                onReset={() => {
                  props.resetField("maxDepth");
                }}
              />
              <ToggleRow
                field={state.fields.allowNative}
                label={t("allowNativeLabel")}
                hint={t("allowNativeHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("allowNative", checked);
                }}
                onReset={() => {
                  props.resetField("allowNative");
                }}
              />
            </div>
          </div>

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupModelDefaults")}</h3>
            <div className="kagari-settings-card">
              <TextRow
                id="kagari-settings-default-provider"
                field={state.fields.defaultProvider}
                label={t("defaultProviderLabel")}
                hint={t("defaultProviderHint")}
                placeholder={t("defaultProviderPlaceholder")}
                errorText={fieldErrorText(state.fields.defaultProvider.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("defaultProvider", text);
                }}
                onReset={() => {
                  props.resetField("defaultProvider");
                }}
              />
              <TextRow
                id="kagari-settings-default-model"
                field={state.fields.defaultModel}
                label={t("defaultModelLabel")}
                hint={t("defaultModelHint")}
                placeholder={t("defaultModelPlaceholder")}
                errorText={fieldErrorText(state.fields.defaultModel.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("defaultModel", text);
                }}
                onReset={() => {
                  props.resetField("defaultModel");
                }}
              />
              {state.providerModelError ? (
                <p className="kagari-settings-pair-error" role="alert">
                  {t("providerModelPair")}
                </p>
              ) : null}
              <TextRow
                id="kagari-settings-default-effort"
                field={state.fields.defaultReasoningEffort}
                label={t("defaultReasoningEffortLabel")}
                hint={t("defaultReasoningEffortHint")}
                placeholder={t("defaultReasoningEffortPlaceholder")}
                errorText={fieldErrorText(state.fields.defaultReasoningEffort.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("defaultReasoningEffort", text);
                }}
                onReset={() => {
                  props.resetField("defaultReasoningEffort");
                }}
              />
            </div>
          </div>

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupGuards")}</h3>
            <div className="kagari-settings-card">
              <ToggleRow
                field={state.fields.turnGuardEnabled}
                label={t("turnGuardEnabledLabel")}
                hint={t("turnGuardEnabledHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("turnGuardEnabled", checked);
                }}
                onReset={() => {
                  props.resetField("turnGuardEnabled");
                }}
              />
              <ToggleRow
                field={state.fields.turnGuardVerifyEdits}
                label={t("turnGuardVerifyEditsLabel")}
                hint={t("turnGuardVerifyEditsHint")}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(checked) => {
                  props.setBoolean("turnGuardVerifyEdits", checked);
                }}
                onReset={() => {
                  props.resetField("turnGuardVerifyEdits");
                }}
              />
              <TextRow
                id="kagari-settings-turn-guard-grace"
                field={state.fields.turnGuardGraceMs}
                label={t("turnGuardGraceMsLabel")}
                hint={t("turnGuardGraceMsHint")}
                numeric
                errorText={fieldErrorText(state.fields.turnGuardGraceMs.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("turnGuardGraceMs", text);
                }}
                onReset={() => {
                  props.resetField("turnGuardGraceMs");
                }}
              />
              <TextRow
                id="kagari-settings-thrash-role"
                field={state.fields.thrashEscalationRole}
                label={t("thrashEscalationRoleLabel")}
                hint={t("thrashEscalationRoleHint")}
                placeholder={t("thrashEscalationRolePlaceholder")}
                errorText={fieldErrorText(state.fields.thrashEscalationRole.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("thrashEscalationRole", text);
                }}
                onReset={() => {
                  props.resetField("thrashEscalationRole");
                }}
              />
              <TextRow
                id="kagari-settings-thrash-model"
                field={state.fields.thrashEscalationModel}
                label={t("thrashEscalationModelLabel")}
                hint={t("thrashEscalationModelHint")}
                placeholder={t("thrashEscalationModelPlaceholder")}
                errorText={fieldErrorText(state.fields.thrashEscalationModel.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("thrashEscalationModel", text);
                }}
                onReset={() => {
                  props.resetField("thrashEscalationModel");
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

          <div className="kagari-settings-group">
            <h3 className="kagari-settings-group-title">{t("groupMicroCompact")}</h3>
            <div className="kagari-settings-card">
              <TextRow
                id="kagari-settings-compact-steps"
                field={state.fields.microCompactKeepRecentSteps}
                label={t("microCompactKeepRecentStepsLabel")}
                hint={t("microCompactKeepRecentStepsHint")}
                numeric
                errorText={fieldErrorText(state.fields.microCompactKeepRecentSteps.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("microCompactKeepRecentSteps", text);
                }}
                onReset={() => {
                  props.resetField("microCompactKeepRecentSteps");
                }}
              />
              <TextRow
                id="kagari-settings-compact-idle"
                field={state.fields.microCompactIdleMs}
                label={t("microCompactIdleMsLabel")}
                hint={t("microCompactIdleMsHint")}
                numeric
                errorText={fieldErrorText(state.fields.microCompactIdleMs.error, t)}
                overriddenLabel={overriddenLabel}
                resetLabel={resetLabel}
                disabled={disabled}
                onChange={(text) => {
                  props.setText("microCompactIdleMs", text);
                }}
                onReset={() => {
                  props.resetField("microCompactIdleMs");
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
