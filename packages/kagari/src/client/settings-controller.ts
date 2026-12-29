/**
 * Staged form controller over DSH's `configForms.get<KagariSettings>("kagari")`.
 *
 * Tracks nested path edits, empty-string `unset` normalization for optional
 * inheritance fields, integer/range/step validation, paired provider+model
 * validation, dirty/reset state, and optimistic revision conflict feedback.
 * @module client/settings-controller
 */

import type {
  ClientDisposer,
  ConfigFormLike,
  ConfigFormPathOp,
  ConfigFormSnapshot,
  SnapshotStoreLike,
} from "./types.ts";

export const KAGARI_SETTINGS_ENTRY_ID = "kagari";
export const ASK_USER_SETTINGS_ENTRY_ID = "dsh-better-ask-user";
export const MAX_QUESTION_TIMEOUT_SECONDS = 2_147_483;

export type AskTimeoutBehavior = "native" | "default";

export interface AskUserSettings {
  readonly questionTimeoutSeconds?: number;
  readonly timeoutBehavior?: AskTimeoutBehavior;
  readonly goalTimeoutBehavior?: AskTimeoutBehavior;
}

export type AskUserFieldKey = "questionTimeoutSeconds" | "timeoutBehavior" | "goalTimeoutBehavior";

const ASK_USER_DEFAULTS = {
  questionTimeoutSeconds: 120,
  timeoutBehavior: "native" as AskTimeoutBehavior,
  goalTimeoutBehavior: "native" as AskTimeoutBehavior,
} as const;

export interface KagariSettings {
  readonly constitution?: {
    readonly proactiveGoal?: boolean;
  };
  readonly exitGuard?: {
    readonly enabled?: boolean;
    readonly guardJobs?: boolean;
    readonly maxWaitMs?: number;
  };
  readonly dirtyEditGuard?: {
    readonly enabled?: boolean;
    readonly maxNudges?: number;
  };
  readonly blindVerifier?: {
    readonly enabled?: boolean;
    readonly triggerMode?: string;
    readonly auditGoalPause?: boolean;
    readonly auditTextOnlyTurns?: boolean;
    readonly maxSteps?: number;
    readonly maxReviews?: number;
    readonly provider?: string;
    readonly model?: string;
  };
  readonly handoff?: {
    readonly targetCeilingTokens?: number;
    readonly retainRecentTokens?: number;
    readonly cachePriority?: boolean;
    readonly unboundedOutput?: boolean;
  };
  readonly observationPack?: {
    readonly enabled?: boolean;
    readonly thresholdBytes?: number;
    readonly fullSends?: number;
  };
  readonly webSearch?: {
    readonly maxResults?: number;
    readonly timeoutMs?: number;
  };
}

export type KagariFieldKey =
  | "constitutionProactiveGoal"
  | "exitGuardEnabled"
  | "exitGuardGuardJobs"
  | "exitGuardMaxWaitMs"
  | "dirtyEditGuardEnabled"
  | "dirtyEditGuardMaxNudges"
  | "blindVerifierEnabled"
  | "blindVerifierTriggerMode"
  | "blindVerifierAuditGoalPause"
  | "blindVerifierAuditTextOnlyTurns"
  | "blindVerifierMaxSteps"
  | "blindVerifierMaxReviews"
  | "blindVerifierProvider"
  | "blindVerifierModel"
  | "handoffTargetCeilingTokens"
  | "handoffRetainRecentTokens"
  | "handoffCachePriority"
  | "handoffUnboundedOutput"
  | "observationPackEnabled"
  | "observationPackThresholdBytes"
  | "observationPackFullSends"
  | "webSearchMaxResults"
  | "webSearchTimeoutMs";

interface BooleanFieldSpec {
  readonly key: KagariFieldKey;
  readonly kind: "boolean";
  readonly path: readonly string[];
  readonly defaultValue: boolean;
}

interface NumberFieldSpec {
  readonly key: KagariFieldKey;
  readonly kind: "number";
  readonly path: readonly string[];
  readonly defaultValue: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

interface StringFieldSpec {
  readonly key: KagariFieldKey;
  readonly kind: "string";
  readonly path: readonly string[];
  readonly defaultValue: string;
  /** When true, clearing the input stages an `unset` op so inheritance is preserved. */
  readonly unsetWhenEmpty: boolean;
}

export type KagariFieldSpec = BooleanFieldSpec | NumberFieldSpec | StringFieldSpec;

export const KAGARI_FIELDS: readonly KagariFieldSpec[] = [
  {
    key: "constitutionProactiveGoal",
    kind: "boolean",
    path: ["constitution", "proactiveGoal"],
    defaultValue: false,
  },
  {
    key: "exitGuardEnabled",
    kind: "boolean",
    path: ["exitGuard", "enabled"],
    defaultValue: true,
  },
  {
    key: "exitGuardGuardJobs",
    kind: "boolean",
    path: ["exitGuard", "guardJobs"],
    defaultValue: false,
  },
  {
    key: "exitGuardMaxWaitMs",
    kind: "number",
    path: ["exitGuard", "maxWaitMs"],
    defaultValue: 1_800_000,
    min: 0,
    max: 7_200_000,
    step: 60_000,
  },
  {
    key: "dirtyEditGuardEnabled",
    kind: "boolean",
    path: ["dirtyEditGuard", "enabled"],
    defaultValue: true,
  },
  {
    key: "dirtyEditGuardMaxNudges",
    kind: "number",
    path: ["dirtyEditGuard", "maxNudges"],
    defaultValue: 2,
    min: 0,
    max: 5,
    step: 1,
  },
  {
    key: "blindVerifierEnabled",
    kind: "boolean",
    path: ["blindVerifier", "enabled"],
    defaultValue: true,
  },
  {
    key: "blindVerifierTriggerMode",
    kind: "string",
    path: ["blindVerifier", "triggerMode"],
    defaultValue: "goal-exit-or-code-changes",
    unsetWhenEmpty: false,
  },
  {
    key: "blindVerifierAuditGoalPause",
    kind: "boolean",
    path: ["blindVerifier", "auditGoalPause"],
    defaultValue: false,
  },
  {
    key: "blindVerifierAuditTextOnlyTurns",
    kind: "boolean",
    path: ["blindVerifier", "auditTextOnlyTurns"],
    defaultValue: false,
  },
  {
    key: "blindVerifierMaxSteps",
    kind: "number",
    path: ["blindVerifier", "maxSteps"],
    defaultValue: 10,
    min: 1,
    max: 20,
    step: 1,
  },
  {
    key: "blindVerifierMaxReviews",
    kind: "number",
    path: ["blindVerifier", "maxReviews"],
    defaultValue: 2,
    min: 0,
    max: 5,
    step: 1,
  },
  {
    key: "blindVerifierProvider",
    kind: "string",
    path: ["blindVerifier", "provider"],
    defaultValue: "",
    unsetWhenEmpty: true,
  },
  {
    key: "blindVerifierModel",
    kind: "string",
    path: ["blindVerifier", "model"],
    defaultValue: "deepseek-flash",
    unsetWhenEmpty: false,
  },
  {
    key: "handoffTargetCeilingTokens",
    kind: "number",
    path: ["handoff", "targetCeilingTokens"],
    defaultValue: 600_000,
    min: 60_000,
    max: 1_000_000,
    step: 10_000,
  },
  {
    key: "handoffRetainRecentTokens",
    kind: "number",
    path: ["handoff", "retainRecentTokens"],
    defaultValue: 160_000,
    min: 0,
    max: 300_000,
    step: 10_000,
  },
  {
    key: "handoffCachePriority",
    kind: "boolean",
    path: ["handoff", "cachePriority"],
    defaultValue: true,
  },
  {
    key: "handoffUnboundedOutput",
    kind: "boolean",
    path: ["handoff", "unboundedOutput"],
    defaultValue: true,
  },
  {
    key: "observationPackEnabled",
    kind: "boolean",
    path: ["observationPack", "enabled"],
    defaultValue: true,
  },
  {
    key: "observationPackThresholdBytes",
    kind: "number",
    path: ["observationPack", "thresholdBytes"],
    defaultValue: 24_576,
    min: 4_096,
    max: 262_144,
    step: 1_024,
  },
  {
    key: "observationPackFullSends",
    kind: "number",
    path: ["observationPack", "fullSends"],
    defaultValue: 6,
    min: 1,
    max: 30,
    step: 1,
  },
  {
    key: "webSearchMaxResults",
    kind: "number",
    path: ["webSearch", "maxResults"],
    defaultValue: 10,
    min: 1,
    max: 25,
    step: 1,
  },
  {
    key: "webSearchTimeoutMs",
    kind: "number",
    path: ["webSearch", "timeoutMs"],
    defaultValue: 60_000,
    min: 5_000,
    max: 180_000,
    step: 1_000,
  },
];

const FIELD_BY_KEY: ReadonlyMap<KagariFieldKey, KagariFieldSpec> = new Map(
  KAGARI_FIELDS.map((spec) => [spec.key, spec]),
);

export type FieldValidationError =
  | "invalidInteger"
  | "invalidRange"
  | "invalidStep"
  | "invalidQuestionTimeout"
  | null;

export interface KagariFieldView {
  readonly key: KagariFieldKey;
  readonly kind: "boolean" | "number" | "string";
  readonly checked: boolean;
  readonly text: string;
  readonly overridden: boolean;
  readonly dirty: boolean;
  readonly error: FieldValidationError;
}

export interface AskTimeoutFieldView {
  readonly text: string;
  readonly overridden: boolean;
  readonly dirty: boolean;
  readonly error: FieldValidationError;
}

export interface AskBehaviorFieldView {
  readonly value: AskTimeoutBehavior;
  readonly overridden: boolean;
  readonly dirty: boolean;
}

export interface AskUserSettingsState {
  readonly writable: boolean;
  readonly revision: number | undefined;
  readonly questionTimeoutSeconds: AskTimeoutFieldView;
  readonly timeoutBehavior: AskBehaviorFieldView;
  readonly goalTimeoutBehavior: AskBehaviorFieldView;
}

export type SaveFeedback = "saved" | "conflict" | "saveError" | "failed" | null;

export interface KagariSettingsState {
  readonly status: "loading" | "ready" | "unavailable";
  readonly writable: boolean;
  readonly revision: number | undefined;
  readonly dirty: boolean;
  readonly canSave: boolean;
  readonly invalid: boolean;
  readonly saving: boolean;
  readonly feedback: SaveFeedback;
  readonly feedbackDetail: string | null;
  readonly providerModelError: boolean;
  readonly fields: Readonly<Record<KagariFieldKey, KagariFieldView>>;
  readonly askUser: AskUserSettingsState | null;
}

export interface KagariSettingsInjected {
  readonly hooks: {
    readonly kagariSettings: SnapshotStoreLike<KagariSettingsState>;
  };
  readonly setBoolean: (key: KagariFieldKey, value: boolean) => void;
  readonly setText: (key: KagariFieldKey, text: string) => void;
  readonly resetField: (key: KagariFieldKey) => void;
  readonly setAskTimeoutText: (text: string) => void;
  readonly setAskBehavior: (
    key: "timeoutBehavior" | "goalTimeoutBehavior",
    value: AskTimeoutBehavior,
  ) => void;
  readonly resetAskField: (key: AskUserFieldKey) => void;
  readonly save: () => Promise<boolean>;
  readonly discard: () => void;
}

type DraftEntry =
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "reset" };

type AskDraftEntry =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "behavior"; readonly value: AskTimeoutBehavior }
  | { readonly kind: "reset" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNested(root: unknown, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const segment of path) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function hasNested(root: unknown, path: readonly string[]): boolean {
  let cursor: unknown = root;
  for (const segment of path) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, segment)) return false;
    cursor = cursor[segment];
  }
  return cursor !== undefined;
}

function resolveBoolean(source: unknown, spec: BooleanFieldSpec): boolean {
  const value = readNested(source, spec.path);
  return typeof value === "boolean" ? value : spec.defaultValue;
}

function resolveNumber(source: unknown, spec: NumberFieldSpec): number {
  const value = readNested(source, spec.path);
  return typeof value === "number" && Number.isFinite(value) ? value : spec.defaultValue;
}

function resolveString(source: unknown, spec: StringFieldSpec): string {
  const value = readNested(source, spec.path);
  return typeof value === "string" ? value : spec.defaultValue;
}

function parseNumberField(
  text: string,
  spec: NumberFieldSpec,
): { readonly value?: number; readonly error: FieldValidationError } {
  const trimmed = text.trim();
  if (!/^-?\d+$/.test(trimmed)) return { error: "invalidInteger" };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return { error: "invalidInteger" };
  if (parsed < spec.min || parsed > spec.max) return { error: "invalidRange" };
  if (spec.step > 1 && (parsed - spec.min) % spec.step !== 0) return { error: "invalidStep" };
  return { value: parsed, error: null };
}

function resolveAskTimeout(source: unknown): number {
  const raw = readNested(source, ["questionTimeoutSeconds"]);
  if (raw === -1) return -1;
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_QUESTION_TIMEOUT_SECONDS
  ) {
    return raw;
  }
  return ASK_USER_DEFAULTS.questionTimeoutSeconds;
}

function resolveAskBehavior(
  source: unknown,
  key: "timeoutBehavior" | "goalTimeoutBehavior",
): AskTimeoutBehavior {
  const raw = readNested(source, [key]);
  return raw === "default" ? "default" : "native";
}

function parseQuestionTimeoutSeconds(text: string): {
  readonly value?: number;
  readonly error: FieldValidationError;
} {
  const trimmed = text.trim();
  if (trimmed === "-1") return { value: -1, error: null };
  if (!/^\d+$/.test(trimmed)) return { error: "invalidQuestionTimeout" };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_QUESTION_TIMEOUT_SECONDS) {
    return { error: "invalidQuestionTimeout" };
  }
  return { value: parsed, error: null };
}

function classifyRejection(
  afterSnap: ConfigFormSnapshot<unknown>,
  expectedRevision: number | undefined,
): { readonly feedback: "conflict" | "saveError"; readonly detail: string | null } {
  if (afterSnap.revision !== expectedRevision) {
    return { feedback: "conflict", detail: null };
  }
  const detail =
    typeof afterSnap.error === "string" && afterSnap.error.trim() !== ""
      ? afterSnap.error.trim()
      : null;
  return { feedback: "saveError", detail };
}

/**
 * Staged settings form controller bridging `ConfigFormLike<KagariSettings>`
 * (and optional companion `ConfigFormLike<AskUserSettings>`) to the React
 * settings section via a referentially-stable snapshot store.
 */
export class KagariSettingsController {
  private readonly form: ConfigFormLike<KagariSettings>;
  private readonly askUserForm: ConfigFormLike<AskUserSettings> | undefined;
  private readonly drafts = new Map<KagariFieldKey, DraftEntry>();
  private readonly askDrafts = new Map<AskUserFieldKey, AskDraftEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeForm: ClientDisposer;
  private readonly unsubscribeAskForm: ClientDisposer | undefined;
  private baselineRevision: number | undefined;
  private askBaselineRevision: number | undefined;
  private saving = false;
  private feedback: SaveFeedback = null;
  private feedbackDetail: string | null = null;
  private discardGeneration = 0;
  private disposed = false;
  private snapshot: KagariSettingsState;
  readonly store: SnapshotStoreLike<KagariSettingsState>;

  constructor(form: ConfigFormLike<KagariSettings>, askUserForm?: ConfigFormLike<AskUserSettings>) {
    this.form = form;
    this.askUserForm = askUserForm;
    this.snapshot = this.computeState(form.getSnapshot(), askUserForm?.getSnapshot());
    this.store = {
      getSnapshot: () => this.snapshot,
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
    this.unsubscribeForm = form.subscribe(() => {
      if (this.disposed) return;
      this.emit();
    });
    this.unsubscribeAskForm = askUserForm?.subscribe(() => {
      if (this.disposed) return;
      this.emit();
    });
  }

  getSnapshot(): KagariSettingsState {
    return this.snapshot;
  }

  subscribe(listener: () => void): ClientDisposer {
    return this.store.subscribe(listener);
  }

  private pinBaseline(): void {
    if (this.baselineRevision === undefined) {
      this.baselineRevision = this.form.getSnapshot().revision;
    }
  }

  private syncBaseline(): void {
    if (this.drafts.size === 0) {
      this.baselineRevision = undefined;
    }
  }

  private pinAskBaseline(): void {
    if (this.askBaselineRevision === undefined && this.askUserForm !== undefined) {
      this.askBaselineRevision = this.askUserForm.getSnapshot().revision;
    }
  }

  private syncAskBaseline(): void {
    if (this.askDrafts.size === 0) {
      this.askBaselineRevision = undefined;
    }
  }

  setBoolean(key: KagariFieldKey, value: boolean): void {
    const spec = FIELD_BY_KEY.get(key);
    if (spec === undefined || spec.kind !== "boolean") return;
    const serverVal = resolveBoolean(this.form.getSnapshot().value, spec);
    if (value === serverVal) {
      this.drafts.delete(key);
      this.syncBaseline();
    } else {
      this.pinBaseline();
      this.drafts.set(key, { kind: "boolean", value });
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  setText(key: KagariFieldKey, text: string): void {
    const spec = FIELD_BY_KEY.get(key);
    if (spec === undefined || spec.kind === "boolean") return;
    const formSnap = this.form.getSnapshot();
    if (spec.kind === "number") {
      const serverVal = resolveNumber(formSnap.value, spec);
      if (text.trim() === String(serverVal)) {
        this.drafts.delete(key);
        this.syncBaseline();
      } else {
        const parsed = parseNumberField(text, spec);
        if (parsed.error !== null || parsed.value !== serverVal) {
          this.pinBaseline();
        }
        this.drafts.set(key, { kind: "text", text });
      }
    } else {
      const serverVal = resolveString(formSnap.value, spec);
      const baseVal = resolveString(formSnap.base, spec).trim();
      const serverOverridden = hasNested(formSnap.user, spec.path);
      const trimmed = text.trim();
      const clearsEmptyBaseOverride =
        spec.unsetWhenEmpty && trimmed === "" && baseVal === "" && serverOverridden;
      if (trimmed === serverVal && !clearsEmptyBaseOverride) {
        this.drafts.delete(key);
        this.syncBaseline();
      } else {
        this.pinBaseline();
        this.drafts.set(key, { kind: "text", text });
      }
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  resetField(key: KagariFieldKey): void {
    const spec = FIELD_BY_KEY.get(key);
    if (spec === undefined) return;
    const formSnap = this.form.getSnapshot();
    const serverOverridden = hasNested(formSnap.user, spec.path);
    if (serverOverridden) {
      this.pinBaseline();
      this.drafts.set(key, { kind: "reset" });
    } else {
      this.drafts.delete(key);
      this.syncBaseline();
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  setAskTimeoutText(text: string): void {
    if (this.askUserForm === undefined) return;
    const askSnap = this.askUserForm.getSnapshot();
    if (askSnap.status !== "ready") return;
    const serverVal = resolveAskTimeout(askSnap.value);
    if (text.trim() === String(serverVal)) {
      this.askDrafts.delete("questionTimeoutSeconds");
      this.syncAskBaseline();
    } else {
      const parsed = parseQuestionTimeoutSeconds(text);
      if (parsed.error !== null || parsed.value !== serverVal) {
        this.pinAskBaseline();
      }
      this.askDrafts.set("questionTimeoutSeconds", { kind: "text", text });
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  setAskBehavior(key: "timeoutBehavior" | "goalTimeoutBehavior", value: AskTimeoutBehavior): void {
    if (this.askUserForm === undefined) return;
    const askSnap = this.askUserForm.getSnapshot();
    if (askSnap.status !== "ready") return;
    const serverVal = resolveAskBehavior(askSnap.value, key);
    if (value === serverVal) {
      this.askDrafts.delete(key);
      this.syncAskBaseline();
    } else {
      this.pinAskBaseline();
      this.askDrafts.set(key, { kind: "behavior", value });
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  resetAskField(key: AskUserFieldKey): void {
    if (this.askUserForm === undefined) return;
    const askSnap = this.askUserForm.getSnapshot();
    if (askSnap.status !== "ready") return;
    const serverOverridden = hasNested(askSnap.user, [key]);
    if (serverOverridden) {
      this.pinAskBaseline();
      this.askDrafts.set(key, { kind: "reset" });
    } else {
      this.askDrafts.delete(key);
      this.syncAskBaseline();
    }
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  discard(): void {
    this.discardGeneration += 1;
    const hadState =
      this.saving ||
      this.drafts.size > 0 ||
      this.askDrafts.size > 0 ||
      this.baselineRevision !== undefined ||
      this.askBaselineRevision !== undefined ||
      this.feedback !== null ||
      this.feedbackDetail !== null;
    if (!hadState) return;
    this.saving = false;
    this.drafts.clear();
    this.askDrafts.clear();
    this.baselineRevision = undefined;
    this.askBaselineRevision = undefined;
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();
  }

  /**
   * Build the ordered atomic `SettingsPathOp` array for all staged dirty edits.
   * Returns `null` when any field or cross-field validation constraint fails.
   */
  buildPendingOps(): ConfigFormPathOp[] | null {
    const formSnap = this.form.getSnapshot();
    const state = this.computeState(formSnap, this.askUserForm?.getSnapshot());
    if (state.providerModelError) return null;
    const ops: ConfigFormPathOp[] = [];
    for (const spec of KAGARI_FIELDS) {
      if (state.fields[spec.key].error !== null) return null;
      const draft = this.drafts.get(spec.key);
      if (draft === undefined || !state.fields[spec.key].dirty) continue;
      if (draft.kind === "reset") {
        ops.push({ op: "unset", path: [...spec.path] });
        continue;
      }
      if (spec.kind === "boolean" && draft.kind === "boolean") {
        ops.push({ op: "set", path: [...spec.path], value: draft.value });
        continue;
      }
      if (spec.kind === "number" && draft.kind === "text") {
        const parsed = parseNumberField(draft.text, spec);
        if (parsed.value === undefined) return null;
        ops.push({ op: "set", path: [...spec.path], value: parsed.value });
        continue;
      }
      if (spec.kind === "string" && draft.kind === "text") {
        const trimmed = draft.text.trim();
        const baseVal = resolveString(formSnap.base, spec).trim();
        if (spec.unsetWhenEmpty && trimmed === "" && baseVal === "") {
          ops.push({ op: "unset", path: [...spec.path] });
        } else {
          ops.push({ op: "set", path: [...spec.path], value: trimmed });
        }
      }
    }
    return ops;
  }

  /**
   * Build ordered atomic `SettingsPathOp` entries for staged `dsh-better-ask-user` edits.
   * Returns `null` when validation fails, or `[]` when unavailable/clean.
   */
  buildPendingAskOps(): ConfigFormPathOp[] | null {
    if (this.askUserForm === undefined) return [];
    const askSnap = this.askUserForm.getSnapshot();
    if (askSnap.status !== "ready") return [];
    const state = this.computeState(this.form.getSnapshot(), askSnap);
    if (state.askUser === null) return [];
    if (state.askUser.questionTimeoutSeconds.error !== null) return null;

    const ops: ConfigFormPathOp[] = [];
    const timeoutDraft = this.askDrafts.get("questionTimeoutSeconds");
    if (timeoutDraft !== undefined && state.askUser.questionTimeoutSeconds.dirty) {
      if (timeoutDraft.kind === "reset") {
        ops.push({ op: "unset", path: ["questionTimeoutSeconds"] });
      } else if (timeoutDraft.kind === "text") {
        const parsed = parseQuestionTimeoutSeconds(timeoutDraft.text);
        if (parsed.value === undefined) return null;
        ops.push({ op: "set", path: ["questionTimeoutSeconds"], value: parsed.value });
      }
    }
    for (const key of ["timeoutBehavior", "goalTimeoutBehavior"] as const) {
      const draft = this.askDrafts.get(key);
      if (draft === undefined || !state.askUser[key].dirty) continue;
      if (draft.kind === "reset") {
        ops.push({ op: "unset", path: [key] });
      } else if (draft.kind === "behavior") {
        ops.push({ op: "set", path: [key], value: draft.value });
      }
    }
    return ops;
  }

  async save(): Promise<boolean> {
    if (this.saving || this.disposed) return false;
    const formSnap = this.form.getSnapshot();
    const askSnap = this.askUserForm?.getSnapshot();
    const kagariOps = this.buildPendingOps();
    const askOps = this.buildPendingAskOps();
    if (kagariOps === null || askOps === null) return false;

    const canWriteKagari = formSnap.status === "ready" && formSnap.writable;
    const canWriteAsk = askSnap !== undefined && askSnap.status === "ready" && askSnap.writable;
    const submitKagari = kagariOps.length > 0 && canWriteKagari;
    const submitAsk = askOps.length > 0 && canWriteAsk;
    if (!submitKagari && !submitAsk) return false;

    const expectedRevision = this.baselineRevision ?? formSnap.revision;
    const expectedAskRevision = this.askBaselineRevision ?? askSnap?.revision;
    const gen = this.discardGeneration;

    this.saving = true;
    this.feedback = null;
    this.feedbackDetail = null;
    this.emit();

    try {
      if (submitKagari) {
        const accepted = await this.form.mutate(kagariOps, expectedRevision);
        if (this.disposed || this.discardGeneration !== gen) return accepted;
        if (!accepted) {
          const afterSnap = this.form.getSnapshot();
          const rejected = classifyRejection(afterSnap, expectedRevision);
          this.saving = false;
          this.baselineRevision = afterSnap.revision;
          this.feedback = rejected.feedback;
          this.feedbackDetail = rejected.detail;
          this.emit();
          return false;
        }
        this.drafts.clear();
        this.baselineRevision = undefined;
      }

      if (submitAsk && this.askUserForm !== undefined) {
        const accepted = await this.askUserForm.mutate(askOps, expectedAskRevision);
        if (this.disposed || this.discardGeneration !== gen) return accepted;
        if (!accepted) {
          const afterAskSnap = this.askUserForm.getSnapshot();
          const rejected = classifyRejection(afterAskSnap, expectedAskRevision);
          this.saving = false;
          this.askBaselineRevision = afterAskSnap.revision;
          this.feedback = rejected.feedback;
          this.feedbackDetail = rejected.detail;
          this.emit();
          return false;
        }
        this.askDrafts.clear();
        this.askBaselineRevision = undefined;
      }

      this.saving = false;
      this.feedback = "saved";
      this.feedbackDetail = null;
      this.emit();
      return true;
    } catch {
      if (this.disposed || this.discardGeneration !== gen) return false;
      this.saving = false;
      this.feedback = "failed";
      this.feedbackDetail = null;
      this.emit();
      return false;
    }
  }

  inject(): KagariSettingsInjected {
    return {
      hooks: { kagariSettings: this.store },
      setBoolean: (key, value) => {
        this.setBoolean(key, value);
      },
      setText: (key, text) => {
        this.setText(key, text);
      },
      resetField: (key) => {
        this.resetField(key);
      },
      setAskTimeoutText: (text) => {
        this.setAskTimeoutText(text);
      },
      setAskBehavior: (key, value) => {
        this.setAskBehavior(key, value);
      },
      resetAskField: (key) => {
        this.resetAskField(key);
      },
      save: () => this.save(),
      discard: () => {
        this.discard();
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeForm();
    this.unsubscribeAskForm?.();
    this.listeners.clear();
  }

  private emit(): void {
    this.snapshot = this.computeState(this.form.getSnapshot(), this.askUserForm?.getSnapshot());
    for (const listener of this.listeners) {
      listener();
    }
  }

  private computeAskUserState(askSnap: ConfigFormSnapshot<AskUserSettings> | undefined): {
    readonly state: AskUserSettingsState | null;
    readonly dirty: boolean;
    readonly invalid: boolean;
  } {
    if (askSnap === undefined || askSnap.status !== "ready") {
      return { state: null, dirty: false, invalid: false };
    }
    let dirty = false;
    let invalid = false;

    const timeoutServerVal = resolveAskTimeout(askSnap.value);
    const timeoutBaseVal = resolveAskTimeout(askSnap.base);
    const timeoutServerOverridden = hasNested(askSnap.user, ["questionTimeoutSeconds"]);
    const timeoutDraft = this.askDrafts.get("questionTimeoutSeconds");
    let timeoutText = String(timeoutServerVal);
    let timeoutOverridden = timeoutServerOverridden;
    let timeoutDirty = false;
    let timeoutError: FieldValidationError = null;

    if (timeoutDraft?.kind === "reset") {
      timeoutText = String(timeoutBaseVal);
      timeoutOverridden = false;
      timeoutDirty = timeoutServerOverridden || timeoutBaseVal !== timeoutServerVal;
    } else if (timeoutDraft?.kind === "text") {
      timeoutText = timeoutDraft.text;
      const parsed = parseQuestionTimeoutSeconds(timeoutDraft.text);
      timeoutError = parsed.error;
      timeoutDirty = timeoutError !== null || parsed.value !== timeoutServerVal;
      timeoutOverridden = timeoutDirty || timeoutServerOverridden;
    }
    if (timeoutDirty) dirty = true;
    if (timeoutError !== null) invalid = true;

    const buildBehavior = (
      key: "timeoutBehavior" | "goalTimeoutBehavior",
    ): AskBehaviorFieldView => {
      const serverVal = resolveAskBehavior(askSnap.value, key);
      const baseVal = resolveAskBehavior(askSnap.base, key);
      const serverOverridden = hasNested(askSnap.user, [key]);
      const draft = this.askDrafts.get(key);
      let value = serverVal;
      let overridden = serverOverridden;
      let fieldDirty = false;

      if (draft?.kind === "reset") {
        value = baseVal;
        overridden = false;
        fieldDirty = serverOverridden || baseVal !== serverVal;
      } else if (draft?.kind === "behavior") {
        value = draft.value;
        fieldDirty = draft.value !== serverVal;
        overridden = fieldDirty || serverOverridden;
      }
      if (fieldDirty) dirty = true;
      return { value, overridden, dirty: fieldDirty };
    };

    const timeoutBehavior = buildBehavior("timeoutBehavior");
    const goalTimeoutBehavior = buildBehavior("goalTimeoutBehavior");

    return {
      state: {
        writable: askSnap.writable,
        revision: askSnap.revision,
        questionTimeoutSeconds: {
          text: timeoutText,
          overridden: timeoutOverridden,
          dirty: timeoutDirty,
          error: timeoutError,
        },
        timeoutBehavior,
        goalTimeoutBehavior,
      },
      dirty,
      invalid,
    };
  }

  private computeState(
    formSnap: ConfigFormSnapshot<KagariSettings>,
    askSnap?: ConfigFormSnapshot<AskUserSettings>,
  ): KagariSettingsState {
    const fields = {} as Record<KagariFieldKey, KagariFieldView>;
    let anyDirty = false;
    let anyInvalid = false;

    for (const spec of KAGARI_FIELDS) {
      const draft = this.drafts.get(spec.key);
      const serverOverridden = hasNested(formSnap.user, spec.path);

      if (spec.kind === "boolean") {
        const serverVal = resolveBoolean(formSnap.value, spec);
        const baseVal = resolveBoolean(formSnap.base, spec);
        let checked = serverVal;
        let overridden = serverOverridden;
        let dirty = false;

        if (draft?.kind === "reset") {
          checked = baseVal;
          overridden = false;
          dirty = serverOverridden || baseVal !== serverVal;
        } else if (draft?.kind === "boolean") {
          checked = draft.value;
          dirty = draft.value !== serverVal;
          overridden = dirty || serverOverridden;
        }

        fields[spec.key] = {
          key: spec.key,
          kind: "boolean",
          checked,
          text: "",
          overridden,
          dirty,
          error: null,
        };
        if (dirty) anyDirty = true;
        continue;
      }

      if (spec.kind === "number") {
        const serverVal = resolveNumber(formSnap.value, spec);
        const baseVal = resolveNumber(formSnap.base, spec);
        let text = String(serverVal);
        let overridden = serverOverridden;
        let dirty = false;
        let error: FieldValidationError = null;

        if (draft?.kind === "reset") {
          text = String(baseVal);
          overridden = false;
          dirty = serverOverridden || baseVal !== serverVal;
        } else if (draft?.kind === "text") {
          text = draft.text;
          const parsed = parseNumberField(draft.text, spec);
          error = parsed.error;
          dirty = error !== null || parsed.value !== serverVal;
          overridden = dirty || serverOverridden;
        }

        fields[spec.key] = {
          key: spec.key,
          kind: "number",
          checked: false,
          text,
          overridden,
          dirty,
          error,
        };
        if (dirty) anyDirty = true;
        if (error !== null) anyInvalid = true;
        continue;
      }

      // String field
      const serverVal = resolveString(formSnap.value, spec);
      const baseVal = resolveString(formSnap.base, spec);
      let text = serverVal;
      let overridden = serverOverridden;
      let dirty = false;

      if (draft?.kind === "reset") {
        text = baseVal;
        overridden = false;
        dirty = serverOverridden || baseVal !== serverVal;
      } else if (draft?.kind === "text") {
        text = draft.text;
        const trimmed = draft.text.trim();
        if (spec.unsetWhenEmpty && trimmed === "" && baseVal.trim() === "") {
          overridden = false;
          dirty = serverOverridden || serverVal !== "";
        } else {
          dirty = trimmed !== serverVal;
          overridden = dirty || serverOverridden;
        }
      }

      fields[spec.key] = {
        key: spec.key,
        kind: "string",
        checked: false,
        text,
        overridden,
        dirty,
        error: null,
      };
      if (dirty) anyDirty = true;
    }

    const bvProvider = fields.blindVerifierProvider.text.trim();
    const bvModel = fields.blindVerifierModel.text.trim();
    const providerModelError = bvProvider !== "" && bvModel === "";
    if (providerModelError) anyInvalid = true;

    const kagariDirty = anyDirty;
    const ask = this.computeAskUserState(askSnap);
    if (ask.dirty) anyDirty = true;
    if (ask.invalid) anyInvalid = true;

    const hasWritableDirty =
      (kagariDirty && formSnap.status === "ready" && formSnap.writable) ||
      (ask.dirty && ask.state !== null && ask.state.writable);
    const canSave = hasWritableDirty && !anyInvalid && !this.saving;

    return {
      status: formSnap.status,
      writable: formSnap.writable,
      revision: formSnap.revision,
      dirty: anyDirty,
      canSave,
      invalid: anyInvalid,
      saving: this.saving,
      feedback: this.feedback,
      feedbackDetail: this.feedbackDetail,
      providerModelError,
      fields,
      askUser: ask.state,
    };
  }
}
