/**
 * Browser half of dsh-deployment-skin.
 *
 * The host half already marked the root before any bundle loaded; this half
 * carries the same choices into the live theme service: it stacks the
 * dusk-blue palette (token + static values) as an override layer and selects
 * the dark base palette, which the token set is built for. A reader who
 * opted out (`?theme=default`, persisted in localStorage) gets neither the
 * layer nor the preference write, so upstream's rendering is untouched.
 *
 * The client bundles no upstream value import: the theme service arrives
 * through Cordis injection and the token type is a type-only import, so the
 * build's purity gate fails if any runtime `@deepseek-ai/*` specifier enters
 * the bundle.
 */
import type { ThemeTokenOverrides } from "@deepseek-ai/dsh-client-ui-theme/client";
import {
  REDUCE_MOTION_STORAGE_KEY,
  THEME_MARKER,
  THEME_STORAGE_KEY,
  resolveDeploymentChoices,
  type DeploymentStorage,
} from "../choices.ts";
import { DEPLOYMENT_TOKENS } from "../palette.ts";

/** The theme-service slice this plugin uses. */
export interface DeploymentThemeService {
  /**
   * Stack one token override layer over the active theme.
   * @param source - layer identity.
   * @param tokens - token name to `{ light, dark }` value pairs.
   * @returns disposer removing the layer.
   */
  overrideTokens(source: string, tokens: ThemeTokenOverrides): () => void;
  /**
   * Switch the base palette preference.
   * @param id - a registered theme id, here `dark`.
   */
  setTheme(id: string): void;
}

/** The Cordis services and effect seat this plugin's `apply` uses. */
export interface DeploymentSkinContext {
  theme: DeploymentThemeService;
  effect(install: () => (() => void) | void, label: string): void;
}

/** Cordis services awaited before `apply` runs. */
export const inject = ["theme"] as const;

/** Read the browser's storage without letting a blocked one fail the boot. */
function browserStorage(): DeploymentStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Activation: resolve the reader's deployment choice with the same function
 * the pre-plugin script used, then apply the palette unless the reader opted
 * out.
 * @param ctx - the client context carrying the injected theme service.
 */
export function apply(ctx: DeploymentSkinContext): void {
  const choice = resolveDeploymentChoices({
    search: globalThis.location?.search ?? "",
    themeKey: THEME_STORAGE_KEY,
    themeMarker: THEME_MARKER,
    motionKey: REDUCE_MOTION_STORAGE_KEY,
    storage: browserStorage(),
  });
  if (choice.theme === "default") return;
  ctx.effect(
    () => ctx.theme.overrideTokens("deployment-skin", DEPLOYMENT_TOKENS),
    "dsh-deployment-skin: palette tokens",
  );
  ctx.theme.setTheme("dark");
}
