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

export interface KagariSettings {
  readonly spawn?: {
    readonly delegation?: {
      readonly waitByDefault?: boolean;
    };
    readonly maxDepth?: number;
    readonly allowNative?: boolean;
    readonly defaultProvider?: string;
    readonly defaultModel?: string;
    readonly defaultReasoningEffort?: string;
  };
  readonly turnGuard?: {
    readonly enabled?: boolean;
    readonly verifyEdits?: boolean;
    readonly graceMs?: number;
  };
  readonly thrashGuard?: {
    readonly escalationRole?: string;
    readonly escalationModel?: string;
  };
  readonly webSearch?: {
    readonly maxResults?: number;
    readonly timeoutMs?: number;
  };
  readonly microCompact?: {
    readonly keepRecentSteps?: number;
    readonly idleMicroCompactMs?: number;
  };
}

export type KagariFieldKey =
  | "waitByDefault"
  | "maxDepth"
  | "allowNative"
  | "defaultProvider"
  | "defaultModel"
  | "defaultReasoningEffort"
  | "turnGuardEnabled"
  | "turnGuardVerifyEdits"
  | "turnGuardGraceMs"
  | "thrashEscalationRole"
  | "thrashEscalationModel"
  | "webSearchMaxResults"
  | "webSearchTimeoutMs"
  | "microCompactKeepRecentSteps"
  | "microCompactIdleMs";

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
    key: "waitByDefault",
    kind: "boolean",
    path: ["spawn", "delegation", "waitByDefault"],
    defaultValue: true,
  },
  {
    key: "maxDepth",
    kind: "number",
    path: ["spawn", "maxDepth"],
    defaultValue: 3,
    min: 1,
    max: 6,
    step: 1,
  },
  {
    key: "allowNative",
    kind: "boolean",
    path: ["spawn", "allowNative"],
    defaultValue: true,
  },
  {
    key: "defaultProvider",
    kind: "string",
    path: ["spawn", "defaultProvider"],
    defaultValue: "",
    unsetWhenEmpty: true,
  },
  {
    key: "defaultModel",
    kind: "string",
    path: ["spawn", "defaultModel"],
    defaultValue: "",
    unsetWhenEmpty: true,
  },
  {
    key: "defaultReasoningEffort",
    kind: "string",
    path: ["spawn", "defaultReasoningEffort"],
    defaultValue: "",
    unsetWhenEmpty: true,
  },
  {
    key: "turnGuardEnabled",
    kind: "boolean",
    path: ["turnGuard", "enabled"],
    defaultValue: true,
  },
  {
    key: "turnGuardVerifyEdits",
    kind: "boolean",
    path: ["turnGuard", "verifyEdits"],
    defaultValue: true,
  },
  {
    key: "turnGuardGraceMs",
    kind: "number",
    path: ["turnGuard", "graceMs"],
    defaultValue: 10_000,
    min: 0,
    max: 120_000,
    step: 1_000,
  },
  {
    key: "thrashEscalationRole",
    kind: "string",
    path: ["thrashGuard", "escalationRole"],
    defaultValue: "consult",
    unsetWhenEmpty: false,
  },
  {
    key: "thrashEscalationModel",
    kind: "string",
    path: ["thrashGuard", "escalationModel"],
    defaultValue: "",
    unsetWhenEmpty: true,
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
  {
    key: "microCompactKeepRecentSteps",
    kind: "number",
    path: ["microCompact", "keepRecentSteps"],
    defaultValue: 6,
    min: 1,
    max: 30,
    step: 1,
  },
  {
    key: "microCompactIdleMs",
    kind: "number",
    path: ["microCompact", "idleMicroCompactMs"],
    defaultValue: 0,
    min: 0,
    max: 3_600_000,
    step: 1_000,
  },
];

const FIELD_BY_KEY: ReadonlyMap<KagariFieldKey, KagariFieldSpec> = new Map(
  KAGARI_FIELDS.map((spec) => [spec.key, spec]),
);

export type FieldValidationError = "invalidInteger" | "invalidRange" | "invalidStep" | null;

export interface KagariFieldView {
  readonly key: KagariFieldKey;
  readonly kind: "boolean" | "number" | "string";
  readonly checked: boolean;
  readonly text: string;
  readonly overridden: boolean;
  readonly dirty: boolean;
  readonly error: FieldValidationError;
}

export type SaveFeedback = "saved" | "conflict" | "failed" | null;

export interface KagariSettingsState {
  readonly status: "loading" | "ready" | "unavailable";
  readonly writable: boolean;
  readonly revision: number | undefined;
  readonly dirty: boolean;
  readonly invalid: boolean;
  readonly saving: boolean;
  readonly feedback: SaveFeedback;
  readonly providerModelError: boolean;
  readonly fields: Readonly<Record<KagariFieldKey, KagariFieldView>>;
}

export interface KagariSettingsInjected {
  readonly hooks: {
    readonly kagariSettings: SnapshotStoreLike<KagariSettingsState>;
  };
  readonly setBoolean: (key: KagariFieldKey, value: boolean) => void;
  readonly setText: (key: KagariFieldKey, text: string) => void;
  readonly resetField: (key: KagariFieldKey) => void;
  readonly save: () => Promise<boolean>;
  readonly discard: () => void;
}

type DraftEntry =
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "text"; readonly text: string }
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

/**
 * Staged settings form controller bridging `ConfigFormLike<KagariSettings>`
 * to the React settings section via a referentially-stable snapshot store.
 */
export class KagariSettingsController {
  private readonly form: ConfigFormLike<KagariSettings>;
  private readonly drafts = new Map<KagariFieldKey, DraftEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeForm: ClientDisposer;
  private baselineRevision: number | undefined;
  private saving = false;
  private feedback: SaveFeedback = null;
  private disposed = false;
  private snapshot: KagariSettingsState;
  readonly store: SnapshotStoreLike<KagariSettingsState>;

  constructor(form: ConfigFormLike<KagariSettings>) {
    this.form = form;
    this.snapshot = this.computeState(form.getSnapshot());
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
    this.emit();
  }

  discard(): void {
    if (this.drafts.size === 0 && this.baselineRevision === undefined && this.feedback === null) {
      return;
    }
    this.drafts.clear();
    this.baselineRevision = undefined;
    this.feedback = null;
    this.emit();
  }

  /**
   * Build the ordered atomic `SettingsPathOp` array for all staged dirty edits.
   * Returns `null` when any field or cross-field validation constraint fails.
   */
  buildPendingOps(): ConfigFormPathOp[] | null {
    const formSnap = this.form.getSnapshot();
    const state = this.computeState(formSnap);
    if (state.invalid) return null;
    const ops: ConfigFormPathOp[] = [];
    for (const spec of KAGARI_FIELDS) {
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

  async save(): Promise<boolean> {
    if (this.saving || this.disposed) return false;
    const formSnap = this.form.getSnapshot();
    if (formSnap.status !== "ready" || !formSnap.writable) return false;
    const ops = this.buildPendingOps();
    if (ops === null || ops.length === 0) return false;

    const expectedRevision = this.baselineRevision ?? formSnap.revision;
    this.saving = true;
    this.feedback = null;
    this.emit();

    try {
      const accepted = await this.form.mutate(ops, expectedRevision);
      if (this.disposed) return accepted;
      this.saving = false;
      if (accepted) {
        this.drafts.clear();
        this.baselineRevision = undefined;
        this.feedback = "saved";
      } else {
        // Mirror has refreshed on Host refusal/conflict; advance baseline so retry succeeds.
        this.baselineRevision = this.form.getSnapshot().revision;
        this.feedback = "conflict";
      }
      this.emit();
      return accepted;
    } catch {
      if (this.disposed) return false;
      this.saving = false;
      this.feedback = "failed";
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
    this.listeners.clear();
  }

  private emit(): void {
    this.snapshot = this.computeState(this.form.getSnapshot());
    for (const listener of this.listeners) {
      listener();
    }
  }

  private computeState(formSnap: ConfigFormSnapshot<KagariSettings>): KagariSettingsState {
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

    const effectiveProvider = fields.defaultProvider.text.trim();
    const effectiveModel = fields.defaultModel.text.trim();
    const providerModelError = (effectiveProvider === "") !== (effectiveModel === "");
    if (providerModelError) anyInvalid = true;

    return {
      status: formSnap.status,
      writable: formSnap.writable,
      revision: formSnap.revision,
      dirty: anyDirty,
      invalid: anyInvalid,
      saving: this.saving,
      feedback: this.feedback,
      providerModelError,
      fields,
    };
  }
}
