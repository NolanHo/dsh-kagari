/**
 * Structural TypeScript contracts for the `dsh-kagari` browser client plugin.
 *
 * Keeps the browser bundle completely free of non-platform `@deepseek-ai/*`
 * value imports while enforcing strict typing across slots, locale, sessions,
 * and Host UI primitives.
 * @module client/types
 */

import type { ComponentType, ReactNode } from "react";

export type ClientDisposer = () => void;

export type TranslateFn = (key: string) => string;

export interface DisclosureRowProps {
  readonly icon?: ReactNode;
  readonly title: string;
  readonly open: boolean;
  readonly expandable: boolean;
  readonly running: boolean;
  readonly expandOnRowClick?: boolean;
  readonly keepContentWhenOpen?: boolean;
  readonly onToggle?: () => void;
  readonly collapsedContent?: ReactNode;
  readonly children?: ReactNode;
}

export interface IconProps {
  readonly size?: number;
}

export interface HostPrimitives {
  readonly DisclosureRow: ComponentType<DisclosureRowProps>;
  readonly TextShimmer: ComponentType<Record<string, unknown>>;
  readonly IconUsersOutlineRegular: ComponentType<IconProps>;
}

export interface UseDisclosureResult {
  readonly expanded: boolean;
  readonly setExpanded?: (expanded: boolean) => void;
  readonly toggle: () => void;
}

export interface ToolContentBlock {
  readonly type?: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface ToolCallErrorIdentity {
  readonly name: string;
  readonly code: string;
}

export interface RunningToolBlock {
  readonly phase?: string;
  readonly time: number;
  readonly argsRaw?: string;
}

export interface SettledToolBlock {
  readonly kind: string;
  readonly phase?: string;
  readonly time: number;
  readonly callTime?: number;
  readonly call?: { readonly argsRaw?: string };
  readonly content?: readonly ToolContentBlock[];
  readonly isError?: boolean;
  readonly error?: ToolCallErrorIdentity;
}

export type ToolRowBlock = RunningToolBlock | SettledToolBlock;

export interface ToolViewSlotProps {
  readonly toolName: string;
  readonly block: ToolRowBlock;
  readonly t: TranslateFn;
  readonly useDisclosure: () => UseDisclosureResult;
}

export interface ToolViewSlotSpec {
  readonly name: string;
  readonly key: string;
  readonly locale: string;
  readonly priority: number;
}

export interface SubagentCatalogEntry {
  readonly id: string;
  readonly mode?: string;
  readonly label?: string;
  readonly name?: string;
}

export interface SessionSummaryLike {
  readonly running?: boolean;
}

export interface SessionProjectionLike {
  readonly values?: {
    readonly subagentCatalog?: readonly SubagentCatalogEntry[];
  };
}

export interface SessionListSnapshotLike {
  readonly byId?: Readonly<Record<string, SessionSummaryLike | undefined>>;
  readonly projectionsBySession?: Readonly<Record<string, SessionProjectionLike | undefined>>;
}

export interface SessionEventPayload {
  readonly callId?: unknown;
  readonly name?: unknown;
  readonly arguments?: unknown;
  readonly [key: string]: unknown;
}

export interface SessionLogEvent {
  readonly type?: string;
  readonly time: number;
  readonly data?: SessionEventPayload;
}

export interface SessionWindowEntry {
  readonly type?: string;
  readonly event?: SessionLogEvent;
}

export interface SessionBindingLike {
  readonly eventSource?: {
    getSnapshot?(): { readonly entries?: readonly SessionWindowEntry[] };
  };
}

export interface ClientSessionsService {
  readonly list?: {
    getSnapshot?(): SessionListSnapshotLike | undefined;
  };
  binding?(sessionId: string): SessionBindingLike | undefined;
}

export interface ClientLocaleService {
  register(
    namespace: string,
    dictionaries: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ): ClientDisposer;
  bind(namespace: string): TranslateFn;
}

export interface ClientSlotsService {
  inject(slotName: string, register: () => ClientDisposer | void): ClientDisposer | void;
  register(spec: ToolViewSlotSpec, component: ComponentType<ToolViewSlotProps>): ClientDisposer;
}

export interface ClientUiWorkspaceService {
  openSession?(sessionId: string): void;
}

export interface ClientContext {
  readonly slots: ClientSlotsService;
  readonly locale: ClientLocaleService;
  readonly sessions: ClientSessionsService;
  readonly uiWorkspace?: ClientUiWorkspaceService;
  effect(run: () => ClientDisposer | void, label?: string): ClientDisposer;
}
