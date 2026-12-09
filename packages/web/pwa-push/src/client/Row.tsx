/**
 * The Settings row this plugin contributes: one title, one explanation, and one
 * control that turns background notifications on or off for this browser.
 *
 * The slot supplies the localized `t` for the namespace this registration
 * declares, and turns each entry of the injected `hooks` compartment into a
 * `use<Name>` hook over that snapshot source — so the row re-renders when the
 * push state changes without holding any subscription of its own.
 */
import type { ReactElement } from "react";
import type { PushState } from "./state.ts";

/** The actions the row's control runs. */
export interface PushRowFace {
  /** Ask for permission and register this browser with the host. */
  readonly enable: () => void;
  /** Forget this browser on the host and in the push service. */
  readonly disable: () => void;
}

/** Props the slot runtime and the plugin's inject face hand the row. */
export interface PushRowProps extends PushRowFace {
  /** Snapshot hook over the plugin's push state (`hooks.push`). */
  readonly usePush: <T>(select: (state: PushState) => T) => T;
  /** Localized copy for this plugin's namespace. */
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string;
}

const rowStyle = { display: "flex", flexDirection: "column" as const, gap: 6 };
const titleStyle = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
};
const hintStyle = { opacity: 0.7, fontSize: 12 };
const controlStyle = { display: "flex", alignItems: "center", gap: 8 };
const noticeStyle = { color: "var(--dsw-alias-state-error-primary, #e05252)", fontSize: 12 };

/**
 * Render the background-notification row.
 * @param props - the slot's runtime props plus the plugin's inject face.
 * @returns the row element.
 */
export function PushNotificationRow({ usePush, enable, disable, t }: PushRowProps): ReactElement {
  const status = usePush((state) => state.status);
  const error = usePush((state) => state.error);
  const errorOp = usePush((state) => state.errorOp);

  const note =
    status === "unsupported"
      ? t("row.unsupported")
      : status === "blocked"
        ? t("row.blocked")
        : status === "error"
          ? t(errorOp === "disable" ? "row.disabledFailed" : "row.failed", {
              reason: error ?? "unknown",
            })
          : undefined;

  const control =
    status === "subscribed" ? (
      <button type="button" onClick={disable}>
        {t("row.disable")}
      </button>
    ) : (
      <button
        type="button"
        disabled={status === "checking" || status === "working" || status === "unsupported"}
        onClick={enable}
      >
        {status === "working" ? t("row.working") : t("row.enable")}
      </button>
    );

  return (
    <div style={rowStyle}>
      <div style={titleStyle}>
        <span>{t("row.title")}</span>
        <div style={controlStyle}>
          {status === "subscribed" ? <span style={hintStyle}>{t("row.enabled")}</span> : null}
          {control}
        </div>
      </div>
      <div style={hintStyle}>{t("row.description")}</div>
      {note === undefined ? null : (
        <div role="alert" style={noticeStyle}>
          {note}
        </div>
      )}
    </div>
  );
}
