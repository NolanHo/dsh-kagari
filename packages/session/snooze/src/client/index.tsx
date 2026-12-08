/**
 * Browser half of dsh-session-snooze.
 *
 * The plugin contributes one row per snooze entry to the session row's `⋯`
 * menu — the upstream `sidebar.workspaces.session.menu.item` list slot, the
 * same seat the browser registers its own pin/rename/fork/archive rows into —
 * plus one `shell.overlay` registration rendering the custom-duration dialog
 * the custom row opens. Expiry is silent: the plugin never lights anything up
 * on its own, and the same `⋯` menu is the only way back to a live record.
 *
 * It declares its own structural view of the Cordis context (the dsh-rewind
 * pattern; the service slices live in `./services.ts`), so the package's only
 * `@deepseek-ai/*` value import is the ui-primitives platform module the rows
 * and the dialog's atoms come from — the build's purity gate fails if any
 * other enters the client bundle.
 */
import { SnoozeDialog, createDialogHandle } from "./dialog.tsx";
import type { SnoozeDialogProps } from "./dialog.tsx";
import { LOCALE_NS, attachLocale, en, zh } from "./i18n.ts";
import { CANCEL_ROW_ID, CANCEL_ROW_ORDER, SNOOZE_MENU_ROWS } from "./menu.ts";
import { snoozeDeadline } from "./records.ts";
import { CancelMenuItem, CustomMenuItem, PresetMenuItem } from "./rows.tsx";
import type {
  CancelMenuItemInjected,
  CustomMenuItemInjected,
  PresetMenuItemInjected,
} from "./rows.tsx";
import { createSnoozeStore } from "./store.ts";
import { injectStyles } from "./styles.ts";
import type { LocaleServiceLike, SessionsServiceLike, SlotsServiceLike } from "./services.ts";

/**
 * The upstream list slot every row of a session's `⋯` menu registers into.
 *
 * The browser declares it and registers its own entries there, so a plugin row
 * lands among them by `order` and its entries leave with that declaration.
 */
const MENU_ITEM_SLOT = "sidebar.workspaces.session.menu.item";

/** The Cordis services and effect seat this plugin's `apply` uses. */
export interface SnoozeContext {
  slots: SlotsServiceLike;
  sessions: SessionsServiceLike;
  locale: LocaleServiceLike;
  effect(install: () => (() => void) | void, label: string): void;
}

/** Cordis services awaited before `apply` runs. */
export const inject = ["slots", "sessions", "locale"] as const;

/**
 * Install the session-row menu entries and the custom-duration dialog: styles,
 * dictionaries, one store instance, one open-request handle, and the
 * registrations over them.
 *
 * The rows are registered once, because a slot registration is static; which
 * of them renders is decided per render inside each row, so the cancel row
 * appears exactly while its record governs the session.
 * @param ctx - the client context carrying the injected services.
 */
export function apply(ctx: SnoozeContext): void {
  ctx.effect(() => injectStyles(), "dsh-session-snooze: styles");
  ctx.effect(() => {
    attachLocale(ctx.locale);
    return () => {
      attachLocale(undefined);
    };
  }, "dsh-session-snooze: locale binding");
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), "dsh-session-snooze: dictionaries");

  // One instance for the whole activation: the rows write through it and read
  // their own record from it, and the dialog's confirm callback reads the
  // request that same activation opened.
  const store = createSnoozeStore(undefined, {
    getSessionList: () => ctx.sessions.list.getSnapshot().byId,
  }).create();
  const dialog = createDialogHandle();

  ctx.effect(() => store.connectStorageSync(), "dsh-session-snooze: cross-tab storage sync");
  ctx.effect(
    () =>
      ctx.sessions.list.subscribe(() => {
        store.prune();
      }),
    "dsh-session-snooze: stale record pruning",
  );

  /**
   * The session's observed `updatedAt`, or the write time when the list carries
   * no row for it — an unlisted session cannot be judged stale.
   */
  const activityOf = (sessionId: string): number =>
    ctx.sessions.list.getSnapshot().byId[sessionId]?.updatedAt ?? Date.now();

  /**
   * Defer one session, running the chosen length from the gesture or submit
   * that asked for it.
   * @param sessionId - the session to defer.
   * @param hours - the length in hours.
   */
  const defer = (sessionId: string, hours: number): void => {
    store.actions.snooze(sessionId, snoozeDeadline(Date.now(), hours), activityOf(sessionId));
  };

  ctx.effect(
    () =>
      ctx.slots.inject(MENU_ITEM_SLOT, function* () {
        for (const row of SNOOZE_MENU_ROWS) {
          if (row.kind === "preset") {
            const face: PresetMenuItemInjected = {
              hours: row.hours,
              separatorBefore: row.separatorBefore,
              snooze: (sessionId) => {
                defer(sessionId, row.hours);
              },
            };
            yield ctx.slots.register(
              { name: MENU_ITEM_SLOT, id: row.id, order: row.order, inject: () => ({ ...face }) },
              PresetMenuItem,
            );
            continue;
          }
          const face: CustomMenuItemInjected = {
            separatorBefore: row.separatorBefore,
            openCustom: (sessionId) => {
              dialog.open(sessionId);
            },
          };
          yield ctx.slots.register(
            { name: MENU_ITEM_SLOT, id: row.id, order: row.order, inject: () => ({ ...face }) },
            CustomMenuItem,
          );
        }
        const face: CancelMenuItemInjected = {
          unsnooze: (sessionId) => {
            store.actions.unsnooze(sessionId);
          },
        };
        yield ctx.slots.register(
          {
            name: MENU_ITEM_SLOT,
            id: CANCEL_ROW_ID,
            order: CANCEL_ROW_ORDER,
            // The row decides its own visibility, so it needs the live sources the
            // decision reads: the plugin's records and the session list.
            inject: () => ({
              ...face,
              hooks: { snoozeState: store, sessionList: ctx.sessions.list },
            }),
          },
          CancelMenuItem,
        );
      }),
    "dsh-session-snooze: row menu entries",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          {
            name: "shell.overlay",
            id: "dsh-session-snooze",
            order: 100,
            inject: () => ({
              hooks: { dialogRequest: dialog },
              confirmCustom: (hours: number) => {
                const request = dialog.getSnapshot();
                if (request === undefined) return;
                defer(request.sessionId, hours);
                dialog.close();
              },
              closeDialog: () => {
                dialog.close();
              },
            }),
          },
          (props: SnoozeDialogProps) => <SnoozeDialog {...props} />,
        ),
      ),
    "dsh-session-snooze: custom duration dialog",
  );
}
