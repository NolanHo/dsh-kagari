/**
 * Cordis context augmentation for the one lifecycle member this plugin uses.
 * A third-party plugin resolves outside the DSH monorepo's cordis instance,
 * so the upstream augmentations do not reach this Context; the member below
 * mirrors the actual runtime shape.
 */
declare module "cordis" {
  interface Context {
    /** The DSH-vendored lifecycle helper (auto-disposes the returned disposer). */
    effect(execute: () => (() => void) | void, label?: string): void;
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    effect(execute: () => (() => void) | void, label?: string): void;
  }
}

export {};
