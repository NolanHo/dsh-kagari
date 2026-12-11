/**
 * The three session-row menu rows this plugin contributes.
 *
 * Every row receives the row identity and the menu's open-state hook from the
 * menu owner (`sidebar.workspaces.session.menu.item`), plus its own injected
 * face: a preset row carries its length, the custom row opens the dialog, and
 * the cancel row selects the session's live record. Copy comes from the
 * module-level dictionary, so a locale switch shows on the next render.
 */
import type { ReactNode } from "react";
import { MenuItemButton } from "@deepseek-ai/dsh-client-ui-primitives/client";
import { cancelApplies, cancelLabel, customLabel, presetLabel } from "./menu.ts";
import type { SnoozeState } from "./store.ts";
import type { SessionListStateLike } from "./services.ts";

/** The menu's open state as its owner holds it: the `useState` pair. */
export type MenuOpenState = readonly [open: boolean, setOpen: (open: boolean) => void];

/** The shares every row of the menu receives from its owner. */
export interface SessionMenuItemProps {
  /** The session the row belongs to. */
  readonly sessionId: string;
  /** The menu's open-state pair; `setOpen(false)` dismisses the menu the row sits in. */
  readonly useMenuOpenState: () => MenuOpenState;
}

/** The injected face of a preset row. */
export interface PresetMenuItemInjected {
  /** The deferral length this row sets, in hours. */
  readonly hours: number;
  /** Whether to draw the group hairline above the row. */
  readonly separatorBefore: boolean;
  /**
   * Defer the row's session by {@link PresetMenuItemInjected.hours}.
   * @param sessionId - the session to defer.
   */
  readonly snooze: (sessionId: string) => void;
}

/**
 * One preset row: defer the session by this row's length.
 * @param props - the owner share and the row's own injected face.
 * @returns the menu row.
 */
export function PresetMenuItem({
  sessionId,
  useMenuOpenState,
  hours,
  separatorBefore,
  snooze,
}: SessionMenuItemProps & PresetMenuItemInjected): ReactNode {
  const [, setMenuOpen] = useMenuOpenState();
  return (
    <MenuItemButton
      separatorBefore={separatorBefore}
      onSelect={() => {
        setMenuOpen(false);
        snooze(sessionId);
      }}
    >
      {presetLabel(hours)}
    </MenuItemButton>
  );
}

/** The injected face of the custom row. */
export interface CustomMenuItemInjected {
  /** Whether to draw the group hairline above the row. */
  readonly separatorBefore: boolean;
  /**
   * Open the custom-duration dialog for the row's session.
   * @param sessionId - the session the dialog collects a duration for.
   */
  readonly openCustom: (sessionId: string) => void;
}

/**
 * The custom row: raise the dialog that collects a length.
 * @param props - the owner share and the row's own injected face.
 * @returns the menu row.
 */
export function CustomMenuItem({
  sessionId,
  useMenuOpenState,
  separatorBefore,
  openCustom,
}: SessionMenuItemProps & CustomMenuItemInjected): ReactNode {
  const [, setMenuOpen] = useMenuOpenState();
  return (
    <MenuItemButton
      separatorBefore={separatorBefore}
      onSelect={() => {
        setMenuOpen(false);
        openCustom(sessionId);
      }}
    >
      {customLabel()}
    </MenuItemButton>
  );
}

/** The injected face of the cancel row. */
export interface CancelMenuItemInjected {
  /**
   * Drop the row's session's deferral.
   * @param sessionId - the session to release.
   */
  readonly unsnooze: (sessionId: string) => void;
}

/** The live sources the cancel row selects from. */
export interface CancelMenuItemHooks {
  /** Selector hook bound from the registration's `hooks.snoozeState` source: this plugin's records. */
  readonly useSnoozeState: <S>(select: (state: SnoozeState) => S) => S;
  /** Selector hook bound from the registration's `hooks.sessionList` source: the session list's row activity. */
  readonly useSessionList: <S>(select: (list: SessionListStateLike) => S) => S;
}

/**
 * The cancel row: rendered only while the session's record still governs it,
 * so a session that saw new human input after the record was written — or one
 * the list no longer carries — offers no cancel row at all.
 * @param props - the owner share, the row's injected face, and the live sources.
 * @returns the menu row, or null while the deferral no longer holds.
 */
export function CancelMenuItem({
  sessionId,
  useMenuOpenState,
  useSnoozeState,
  useSessionList,
  unsnooze,
}: SessionMenuItemProps & CancelMenuItemInjected & CancelMenuItemHooks): ReactNode {
  const [, setMenuOpen] = useMenuOpenState();
  const record = useSnoozeState((state) => state.records[sessionId]);
  const updatedAt = useSessionList((list) => list.byId[sessionId]?.updatedAt);
  if (!cancelApplies(record, updatedAt)) return null;
  return (
    <MenuItemButton
      separatorBefore
      onSelect={() => {
        setMenuOpen(false);
        unsnooze(sessionId);
      }}
    >
      {cancelLabel(record, Date.now())}
    </MenuItemButton>
  );
}
