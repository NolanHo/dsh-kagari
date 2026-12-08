/**
 * Style tag for the snooze plugin: the layout of the custom-duration dialog's
 * one row plus its inline validation line. Class names are literal (no CSS
 * build step) and scoped by {@link PREFIX}; the card, input and buttons come
 * from the ui-primitives package, and every color and font here rides the
 * shared `--dsw-*` tokens so the surface follows the active theme.
 */

/** Class-name prefix; every selector this plugin owns starts with it. */
export const PREFIX = "dshsnooze";

/** `data-plugin-css` value: the client module system's style ownership key. */
export const STYLE_ID = "dsh-session-snooze-styles";

const RULES = `
.${PREFIX}-row { display: flex; align-items: center; gap: 8px; }
.${PREFIX}-amount { flex: 1; min-width: 0; }
.${PREFIX}-unit { display: inline-flex; flex: none; gap: 4px; }
.${PREFIX}-error {
  margin: 8px 0 0; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}
`;

/**
 * Install the plugin's style tag once per activation.
 * @returns a disposer removing the tag this call installed.
 */
export function injectStyles(): () => void {
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return () => {};
  const tag = document.createElement("style");
  tag.dataset.plugin = "dsh-session-snooze";
  tag.dataset.pluginCss = STYLE_ID;
  tag.textContent = RULES;
  document.head.appendChild(tag);
  return () => {
    tag.remove();
  };
}
