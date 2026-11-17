/**
 * The pre-plugin boot script the host half injects into the index body.
 *
 * It runs after the opening `<body>` tag and before the shell's module
 * scripts, so the first painted frame already carries the deployment markers:
 * `<html data-dsh-theme="harbor">` (the injected stylesheet's palette gate) and
 * `<html data-reduce-motion>` (the stylesheet's animation-completion gate).
 * `?theme=default` / `?theme=harbor` and `?reduce-motion=0` /
 * `?reduce-motion=1` set or clear the per-browser choice through
 * localStorage; it reads no cookies, no user content, and no server state.
 *
 * The resolution body is the browser half's own
 * {@link resolveDeploymentChoices}, serialized with `toString()`: one
 * implementation, so the pre-plugin attributes and the theme service's token
 * layer cannot disagree about the reader's choice.
 *
 * This replaces the fork boot kernel's two constructor calls
 * (`applyReduceMotion(document.documentElement, location.search)` then
 * `applyTheme(document.documentElement, location.search)` in
 * `packages/client/web/src/boot.ts`): both markers are written here, before
 * the shell entry module even loads, so the fork's boot patch is unnecessary.
 */
import {
  REDUCE_MOTION_STORAGE_KEY,
  THEME_MARKER,
  THEME_STORAGE_KEY,
  resolveDeploymentChoices,
} from "./choices.ts";

/**
 * Render the deployment boot script. The text is a classic script body (no
 * imports), so it can live in an inline `<script>` row.
 * @returns the script text, safe to embed in a `<script>` element.
 */
export function deploymentBootScript(): string {
  return `(() => {
  const resolve = ${resolveDeploymentChoices.toString()}
  let storage
  try {
    storage = globalThis.localStorage
  } catch {
    storage = undefined
  }
  let search = ''
  try {
    search = globalThis.location.search
  } catch {
    search = ''
  }
  const choice = resolve({
    search,
    themeKey: ${JSON.stringify(THEME_STORAGE_KEY)},
    themeMarker: ${JSON.stringify(THEME_MARKER)},
    motionKey: ${JSON.stringify(REDUCE_MOTION_STORAGE_KEY)},
    storage,
  })
  const root = document.documentElement
  if (choice.reduceMotion) root.dataset.reduceMotion = 'true'
  else delete root.dataset.reduceMotion
  if (choice.theme === 'default') delete root.dataset.dshTheme
  else root.dataset.dshTheme = choice.theme
})()`;
}
