/**
 * The custom-duration dialog: the apply-world handle that opens it, and the
 * plugin's single slot contribution (`shell.overlay`) that renders it.
 *
 * The split follows the client discipline: the handle owns the open request in
 * `apply` world, the registration binds it as a `hooks` source, and the
 * component reads that source through the framework-bound selector hook while
 * writing through injected callbacks — so the component never subscribes
 * itself and never sees a context. Session ids stay in `apply` world. Copy
 * comes from the module-level dictionary; the card, input and buttons come from
 * the ui-primitives package.
 */
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, Input, Modal } from "@deepseek-ai/dsh-client-ui-primitives/client";
import { MAX_CUSTOM_DAYS, MAX_CUSTOM_HOURS, customHours } from "./menu.ts";
import type { SnoozeUnit } from "./menu.ts";
import { PREFIX } from "./styles.ts";
import { t } from "./i18n.ts";

/** One open request: the session whose custom duration the dialog collects. */
export interface DialogRequest {
  readonly sessionId: string;
}

/** The apply-world handle that opens the dialog: the open request as a snapshot source. */
export interface DialogHandle {
  /**
   * Request the dialog for a session. A repeat request for the session already
   * open changes nothing, so the snapshot keeps its reference.
   * @param sessionId - the session to collect a duration for.
   */
  open(sessionId: string): void;
  /** Drop the open request. A close with nothing requested changes nothing. */
  close(): void;
  /**
   * @returns the open request, or undefined while the dialog is closed; the
   *   same reference until the next change.
   */
  getSnapshot(): DialogRequest | undefined;
  /**
   * @param listener - the change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
}

/**
 * Create the dialog's open-request handle.
 *
 * `apply` registers the handle as its overlay registration's
 * `hooks.dialogRequest` source and answers that registration's callbacks, so
 * the component never handles a session id and the handle belongs to the
 * activation rather than to the module.
 * @returns the handle.
 */
export function createDialogHandle(): DialogHandle {
  let request: DialogRequest | undefined;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    open(sessionId) {
      if (request?.sessionId === sessionId) return;
      request = { sessionId };
      notify();
    },
    close() {
      if (request === undefined) return;
      request = undefined;
      notify();
    },
    getSnapshot: () => request,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Every share the overlay registration delivers to {@link SnoozeDialog}. */
export interface SnoozeDialogProps {
  /** Selector hook bound from the registration's `hooks.dialogRequest` source. */
  useDialogRequest: <S>(
    selector: (request: DialogRequest | undefined) => S,
    equals?: (left: S, right: S) => boolean,
  ) => S;
  /**
   * Injected callback: defer the requested session by `hours`, then close.
   * @param hours - the length resolved from the amount and unit.
   */
  confirmCustom: (hours: number) => void;
  /** Injected callback: close the dialog without deferring. */
  closeDialog: () => void;
}

/**
 * The dialog body: one whole-number amount, one unit, and the confirm/cancel row.
 *
 * Mounting per open request is what resets the draft, so the component holds no
 * effect that mirrors the request back into state.
 */
function CustomDurationDialog({
  confirmCustom,
  closeDialog,
}: {
  confirmCustom: (hours: number) => void;
  closeDialog: () => void;
}): ReactNode {
  const [amount, setAmount] = useState("");
  const [unit, setUnit] = useState<SnoozeUnit>("h");
  const composing = useRef(false);
  const hours = customHours(amount, unit);
  const invalid = amount !== "" && hours === undefined;

  /** Submit the parsed length; an unusable amount leaves the dialog open. */
  const confirm = (): void => {
    if (hours === undefined) return;
    confirmCustom(hours);
  };

  return (
    <Modal
      open
      onClose={closeDialog}
      closeLabel={t("dialog.close")}
      title={t("dialog.title")}
      footer={
        <>
          <Button variant="outline" onClick={closeDialog}>
            {t("dialog.cancel")}
          </Button>
          <Button variant="primary" disabled={hours === undefined} onClick={confirm}>
            {t("dialog.confirm")}
          </Button>
        </>
      }
    >
      <div className={`${PREFIX}-row`}>
        <Input
          className={`${PREFIX}-amount`}
          type="number"
          min={1}
          max={unit === "d" ? MAX_CUSTOM_DAYS : MAX_CUSTOM_HOURS}
          step={1}
          inputMode="numeric"
          autoFocus
          value={amount}
          aria-label={t("dialog.amount")}
          onChange={(event) => {
            setAmount(event.target.value);
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !composing.current) {
              event.preventDefault();
              confirm();
            }
          }}
        />
        <div className={`${PREFIX}-unit`} role="group" aria-label={t("dialog.unit")}>
          <Button
            size="sm"
            variant={unit === "h" ? "outline" : "ghost"}
            aria-pressed={unit === "h"}
            onClick={() => {
              setUnit("h");
            }}
          >
            {t("dialog.unit.hours")}
          </Button>
          <Button
            size="sm"
            variant={unit === "d" ? "outline" : "ghost"}
            aria-pressed={unit === "d"}
            onClick={() => {
              setUnit("d");
            }}
          >
            {t("dialog.unit.days")}
          </Button>
        </div>
      </div>
      {invalid && (
        <p className={`${PREFIX}-error`} role="alert">
          {t("dialog.invalid")}
        </p>
      )}
    </Modal>
  );
}

/**
 * Render the custom-duration dialog while a request is open.
 * @param props - the bound request source plus the injected callbacks.
 * @returns the dialog, or null while no request is open.
 */
export function SnoozeDialog(props: SnoozeDialogProps): ReactNode {
  const request = props.useDialogRequest((current) => current);
  if (request === undefined) return null;
  return (
    <CustomDurationDialog confirmCustom={props.confirmCustom} closeDialog={props.closeDialog} />
  );
}
