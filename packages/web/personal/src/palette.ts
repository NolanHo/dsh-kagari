/**
 * The dusk-blue deployment palette: one token table that feeds both halves.
 * The injected stylesheet renders {@link DEPLOYMENT_PALETTE} into the
 * marker-gated block, and the browser half hands the same entries to
 * `ctx.theme.overrideTokens` as `{ light, dark }` pairs, so the pre-plugin CSS
 * and the theme service's inline variables can never drift apart.
 *
 * The values are the fork's former `fork/themes.css` palette (the owner's
 * blue/white recolor of the "夕港 / Harbor" skin, with the Tokyo Night
 * markdown and syntax palette), declared on the marked root and on its body:
 * upstream declares the alias tokens on `body` and `body[data-ds-dark-theme]`
 * (specificity 0-1-1), which beat a root-only block inside the app subtree;
 * `:root[data-dsh-theme] body` is 0-2-1 and wins in both modes.
 */
import type { ThemeTokenOverrides } from "@deepseek-ai/dsh-client-ui-theme/client";
import { THEME_MARKER } from "./choices.ts";

/** Every deployment palette token and its value. */
export const DEPLOYMENT_PALETTE = {
  "--dsw-alias-bg-base": "#141a2e",
  "--dsw-alias-bg-document-preview": "#141a2e",
  "--dsw-alias-bg-layer-1": "#181f36",
  "--dsw-alias-bg-layer-2": "#1d2540",
  "--dsw-alias-bg-layer-3": "#222b4a",
  "--dsw-alias-bg-overlay": "#2a3357d1",
  "--dsw-alias-bg-module-platform": "#222b4ac7",
  "--dsw-alias-bg-multi-select": "#222b4ac7",
  "--dsw-alias-bg-skeleton": "#ffffff0f",
  "--dsw-alias-card-fill": "#181f36",
  "--dsw-alias-card-fill-hover": "#1d2540",
  "--dsw-alias-hovercard-bg": "#1d2540",
  "--dsw-alias-hovercard-label-primary": "#eaf2ff",
  "--dsw-alias-hovercard-label-secondary": "#b9c6e0",
  "--dsw-alias-hovercard-label-tertiary": "#8a94ab",
  "--dsw-alias-json-tree-hover": "#eaf2ff0d",
  "--dsw-alias-json-tree-icon": "#8a94ab",
  "--dsw-alias-json-tree-keyword": "#bb9af7",
  "--dsw-alias-json-tree-number": "#ff9e64",
  "--dsw-alias-json-tree-property": "#7aa2f7",
  "--dsw-alias-json-tree-punctuation": "#c8d3f5",
  "--dsw-alias-json-tree-string": "#9ece6a",
  "--dsw-alias-label-deep-diving": "#8fbaff",
  "--dsw-alias-label-deep-diving-shimmer": "#b9d4ff",

  "--dsw-alias-border-l1": "#ffffff12",
  "--dsw-alias-border-l2": "#ffffff1f",
  "--dsw-alias-border-l3": "#ffffff29",
  "--dsw-alias-border-l4": "#fff3",

  "--dsw-alias-brand-primary": "#6ea8fe",
  "--dsw-alias-brand-primary-invert": "#ffffff",
  "--dsw-alias-brand-primary-new-colorprimary-new-color": "#8fbaff",
  "--dsw-alias-brand-text": "#eaf2ff",

  /* The deep-diving label and the default file-type icon ride the 450 static
     step; the shipped rgb(86 134 254) reads as near-black on the dusk panels,
     so the palette lifts it to the brand-light blue. */
  "--dsw-static-deepseek-450": "#8fbaff",

  "--dsw-alias-button-contrast-fill": "#141a2e",
  "--dsw-alias-button-elevated-fill": "#222b4a",
  "--dsw-alias-button-floating-fill": "#181f36",
  "--dsw-alias-button-floating-hover": "#222b4a",
  "--dsw-alias-button-ghost-active-border": "#4a5678",
  "--dsw-alias-button-ghost-active-fill": "#2a3357",
  "--dsw-alias-button-ghost-active-hover": "#333c63",
  "--dsw-alias-button-info-fill": "#5b8cff",
  "--dsw-alias-button-info-hover": "#6ea8fe",
  "--dsw-alias-button-primary-dimmed": "#2a3357",
  "--dsw-alias-button-primary-fill": "#5b8cff",
  "--dsw-alias-button-primary-hover": "#6ea8fe",
  "--dsw-alias-button-tool-bar-fill-invisible": "#2a33575c",
  "--dsw-alias-button-tool-bar-fill": "#4a567880",
  "--dsw-alias-button-tool-bar-hover": "#4a567899",

  "--dsw-alias-interactive-bg-active": "#eaf2ff24",
  "--dsw-alias-interactive-bg-hover-accent": "#6ea8fe2e",
  "--dsw-alias-interactive-bg-hover-danger": "#ff5c7a26",
  "--dsw-alias-interactive-bg-hover-solid": "#222b4a",
  "--dsw-alias-interactive-bg-hover": "#eaf2ff12",

  "--dsw-alias-label-caption": "#8a94ab",
  "--dsw-alias-label-dimmed": "#6b7590",
  "--dsw-alias-label-primary": "#eaf2ff",
  "--dsw-alias-label-primary-dimmed": "#dbe7ff",
  "--dsw-alias-label-primary-foreground": "#ffffff",
  "--dsw-alias-label-primary-inverted": "#141a2e",
  "--dsw-alias-label-secondary": "#b9c6e0",
  "--dsw-alias-label-tertiary": "#9dc2ff",

  "--dsw-alias-state-business-primary": "#6ea8fe",
  "--dsw-alias-state-business-tertiary": "#6ea8fe2e",
  "--dsw-alias-state-error-primary": "#ff7a8a",
  "--dsw-alias-state-error-secondary": "#ff94a3",
  "--dsw-alias-state-success-primary": "#7fd6a4",
  "--dsw-alias-state-success-secondary": "#63c48e",
  "--dsw-alias-state-success-tertiary": "#7fd6a429",
  "--dsw-alias-state-warn-label": "#f6c177",
  "--dsw-alias-state-warn-primary": "#f6c177",
  "--dsw-alias-state-warn-secondary": "#e5a95e",
  "--dsw-alias-state-warn-tertiary": "#f6c17729",

  "--dsw-alias-scrollbar-bg-l1": "#3a4468",
  "--dsw-alias-scrollbar-bg-l2": "#3a4468",
  "--dsw-alias-scrollbar-hover-l1": "#6ea8fe",
  "--dsw-alias-scrollbar-hover-l2": "#8fbaff",

  "--dsw-alias-toast-bg": "#333c63",
  "--dsw-alias-tooltip-bg": "#333c63",

  "--dsw-specific-bubble": "#1d2540d9",
  "--dsw-specific-bubble-highlight": "#2a3357e6",
  "--dsw-specific-input-major": "#181f36d9",
  "--dsw-specific-login-input": "#181f36d9",
  "--dsw-specific-menu": "#222b4ae6",
  "--dsw-specific-selector": "#222b4ae6",
  "--dsw-specific-sidebar-fill": "#0c0f1ce6",
  "--dsw-specific-sidebar-nav-item-active": "#2a3357",
  "--dsw-specific-sidebar-nav-item-active-accent": "#6ea8fe38",
  "--dsw-specific-sidebar-nav-item-hover": "#ffffff0d",
  "--dsw-specific-sidebar-right-flash": "#6ea8fe",
  "--dsw-specific-tip": "#181f36d9",

  /* Markdown + syntax: Tokyo Night, shifted onto the dusk surfaces. The code
     surface moves from Tokyo's neutral #1a1b26 to the dusk deep blue, links
     take Tokyo's cyan, and the low-contrast comment/punctuation steps are
     lifted for the darker background. */
  "--dsw-alias-link": "#7dcfff",
  "--dsw-alias-markdown-citation": "#2a3151",
  "--dsw-alias-markdown-code-block": "#161a2e",
  "--dsw-alias-markdown-code-block-banner": "#1f2540",
  "--dsw-alias-markdown-code-segment-selected": "#2b3358",
  "--dsw-alias-markdown-code-segment-unselected": "#1b2138",
  "--dsw-alias-markdown-inline-code": "#2b3358",
  "--dsw-alias-markdown-placeholder": "#6b7590",
  "--dsw-alias-markdown-tag": "#2a3151",
  "--shiki-foreground": "#a9b1d6",
  "--shiki-background": "#161a2e",
  "--shiki-token-constant": "#ff9e64",
  "--shiki-token-string": "#9ece6a",
  "--shiki-token-comment": "#6b7394",
  "--shiki-token-keyword": "#bb9af7",
  "--shiki-token-parameter": "#e0af68",
  "--shiki-token-function": "#7aa2f7",
  "--shiki-token-string-expression": "#9ece6a",
  "--shiki-token-punctuation": "#8f97b8",
  "--shiki-token-link": "#7dcfff",
} as const;

/** Token table handed to `ctx.theme.overrideTokens`; both modes carry the deployment value. */
export const DEPLOYMENT_TOKENS: ThemeTokenOverrides = Object.fromEntries(
  Object.entries(DEPLOYMENT_PALETTE).map(([name, value]) => [name, { light: value, dark: value }]),
);

/** Root selector carrying the deployment marker, scoped to dark mode so Light mode stays native. */
const MARKER = `:root[data-dsh-theme="${THEME_MARKER}"] body[data-ds-dark-theme]`;

/** Prefix a selector with the dark-mode marker root. */
function marked(selector: string): string {
  return `${MARKER} ${selector}`;
}

/** The marker-gated token block, rendered from {@link DEPLOYMENT_PALETTE}. */
function tokenBlock(): string {
  return Object.entries(DEPLOYMENT_PALETTE)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
}

/**
 * The stylesheet the host half injects into the index head: the dusk-blue
 * palette (marker-gated, so an opt-out page keeps upstream's rendering) plus
 * the reduced-motion rules (attribute-gated by the boot script).
 * @returns the stylesheet text, safe to embed in a `<style>` element.
 */
export function deploymentStyle(): string {
  return `/* dsh-web-personal: the dusk-blue deployment palette and the
   reduced-motion default. The boot script marks the root before any bundle
   loads; an opt-out page carries no marker and renders upstream's theme. */
${MARKER} {
  color: #eaf2ff;
  color-scheme: dark;
  background-color: #141a2e;

${tokenBlock()}
}

/* Element-level contrast on transcript-style markdown: headings, inline-code
   chips, and table headers carry no upstream token for their text or
   background, and the dusk panels need more separation than the inherited
   label colors give. The chat flow marks itself \`data-chat-flow\`; a
   plugin-drawn markdown surface outside that flow marks its container
   \`data-dsh-md-surface\`. Two-tier headings put the top levels on Tokyo's
   blue and deeper levels on the bright foreground; links stay cyan, so no
   heading reuses the link color and a heading never reads as a link. */
${marked(":is([data-chat-flow], [data-dsh-md-surface]) h1")},
${marked(":is([data-chat-flow], [data-dsh-md-surface]) h2")} {
  color: #7aa2f7;
}

${marked(":is([data-chat-flow], [data-dsh-md-surface]) :is(h3, h4, h5, h6)")} {
  color: #c8d3f5;
}

${marked(":is([data-chat-flow], [data-dsh-md-surface]) code:not(pre code)")} {
  color: #9ece6a;
  border-color: #45507a;
}

${marked(":is([data-chat-flow], [data-dsh-md-surface]) th")} {
  color: #c8d3f5;
  background: #1f2540;
}

/* The shell paints its own backdrop; the marked palette owns it instead. */
${marked('[id="root"]')} {
  background: none;
}

/* Off-screen chat turns skip style recalc, layout, and paint while staying
   100% present in the DOM (full history preserved, Ctrl+F searchable). */
:is([data-chat-flow], [data-dsh-md-surface]) > [data-chat-flow-key] {
  content-visibility: auto;
  contain-intrinsic-size: auto 120px;
}

/* Reduced motion: animations complete in one step instead of being removed,
   so animation-driven state still settles; transitions keep their authored
   duration because the right Sidebar's panel machinery reads transition
   availability and reports "panel transform transition is unavailable" when
   every duration is 1 ms. Readers who opt out render exactly as before. */
:root[data-reduce-motion] *,
:root[data-reduce-motion] *::before,
:root[data-reduce-motion] *::after {
  animation-duration: 1ms !important;
  animation-iteration-count: 1 !important;
}
`;
}
