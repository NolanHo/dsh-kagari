/**
 * Kind registry: the extension point that keeps the inbox from collapsing
 * every source into one generic row. A client plugin registers a renderer for
 * its `kind`; the panel falls back to the default row when none is registered.
 *
 * @module dsh-hub/client/kinds
 */
import type { ReactElement } from "react";
import type { HubItem } from "./stream.ts";

/** Props handed to a kind renderer. */
export interface KindRenderProps {
  /** The entry. */
  readonly item: HubItem;
  /** Whether the row is expanded. */
  readonly expanded: boolean;
  /** Flip the expanded state. */
  readonly toggle: () => void;
}

/** Renderer contributed for one `kind`. */
export type KindRenderer = (props: KindRenderProps) => ReactElement;

/** One registration. */
export interface KindRegistration {
  /** Human label for the kind, shown in the row's meta line. */
  readonly label?: string;
  /** The renderer. */
  readonly render: KindRenderer;
}

/** Kind → renderer registry shared by every plugin in the client. */
export class HubKindRegistry {
  readonly #kinds = new Map<string, KindRegistration>();

  /**
   * Register a renderer for one kind.
   * @param kind - the entry kind, matching what adapters deliver.
   * @param registration - label and renderer.
   * @returns unsubscribe; re-registering the same kind replaces it.
   */
  register(kind: string, registration: KindRegistration): () => void {
    this.#kinds.set(kind, registration);
    return () => {
      if (this.#kinds.get(kind) === registration) this.#kinds.delete(kind);
    };
  }

  /** Label for a kind, when its renderer declared one. */
  label(kind: string): string | undefined {
    return this.#kinds.get(kind)?.label;
  }

  /** Renderer for a kind, or undefined to use the default row. */
  renderer(kind: string): KindRenderer | undefined {
    return this.#kinds.get(kind)?.render;
  }

  /** Registered kinds, for diagnostics. */
  kinds(): string[] {
    return [...this.#kinds.keys()];
  }
}
