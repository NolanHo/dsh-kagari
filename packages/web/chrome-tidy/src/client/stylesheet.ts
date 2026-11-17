/**
 * The plugin's whole stylesheet, injected as one `<style data-plugin>` tag by
 * {@link installTidy}.
 *
 * Every rule is scoped by the body marker `data-dsh-chrome-tidy`, so removing
 * that attribute (unload, HMR dispose) deactivates the plugin in one step.
 *
 * Both DSH hooks are matched by CSS-module local name inside an
 * attribute-substring selector: the bundle presets derive the `[hash]_`
 * prefix from the build-time file path, so the prefix differs between
 * checkouts while `previewBadge` / `buildVersion` do not.
 *
 * The sidebar rules keep the build string in the DOM (the tooltip and the
 * hero badge read it) while collapsing its rendering to a quiet dot; the
 * `copied` / `failed` states turn the dot back into a short label.
 */
export const STYLESHEET = `/* --- Sidebar brand row ------------------------------------------------ */
/* Upstream stacks the pill under the name; the dot reads as part of the
   brand on one line instead of as a stray mark beneath it. */
body[data-dsh-chrome-tidy] [class*='localBuildBrand'] {
  flex-direction: row;
  align-items: center;
  gap: 5px;
}

body[data-dsh-chrome-tidy] [class*='buildVersion'] {
  display: inline-block;
  box-sizing: border-box;
  width: 5px;
  height: 5px;
  padding: 0;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption);
  color: transparent;
  font-size: 0;
  line-height: 0;
  cursor: copy;
}

body[data-dsh-chrome-tidy] [class*='buildVersion']:hover {
  background: var(--dsw-alias-label-secondary);
}

body[data-dsh-chrome-tidy] [class*='buildVersion'][data-dsh-tidy-version='copied'],
body[data-dsh-chrome-tidy] [class*='buildVersion'][data-dsh-tidy-version='failed'] {
  width: auto;
  height: 10px;
  padding: 0 3px;
  border-radius: 2px;
  background: transparent;
  color: var(--dsw-alias-label-caption);
  font-size: 8px;
  line-height: 10px;
}

/* --- Empty hero headline ---------------------------------------------- */
body[data-dsh-chrome-tidy] [data-phase='hero'] [class*='previewBadge'] {
  align-self: center;
  margin-top: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-caption);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 18px;
  font-weight: 500;
}

body[data-dsh-chrome-tidy] [data-phase='hero'] [class*='titleGroup'] {
  column-gap: 9px;
}

/* Before the running build's version is known the badge stays out of the way
   rather than showing the upstream preview label. */
body[data-dsh-chrome-tidy] [data-phase='hero'] [class*='previewBadge'][data-dsh-tidy-badge='pending'] {
  display: none;
}
`;
