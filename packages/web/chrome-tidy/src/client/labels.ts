/**
 * Copy for the version dot's tooltip and its clipboard confirmation. The
 * plugin is DOM-only and does not inject the locale service, so it resolves
 * the document's own language instead.
 */

/** One label set. */
export interface TidyLabels {
  /** Tooltip template; `{version}` is replaced with the full build string. */
  title: string;
  /** Confirmation shown in place of the dot after a successful copy. */
  copied: string;
  /** Confirmation shown in place of the dot when the copy is rejected. */
  failed: string;
}

/** Placeholder {@link TidyLabels.title} carries for the build string. */
const VERSION_PLACEHOLDER = "{version}";

/** Labels for a Chinese browser. */
const ZH: TidyLabels = {
  title: "构建版本 {version} · 点击复制",
  copied: "已复制",
  failed: "复制失败",
};

/** Labels for every other browser. */
const EN: TidyLabels = {
  title: "Build {version} · click to copy",
  copied: "Copied",
  failed: "Copy failed",
};

/**
 * Pick the label set for a language tag: Chinese for any `zh*` tag, English
 * otherwise.
 * @param language - a BCP 47-ish tag (the document's or the browser's).
 * @returns the label set.
 */
export function labelsFor(language: string): TidyLabels {
  return language.toLowerCase().startsWith("zh") ? ZH : EN;
}

/**
 * The language the labels should follow: the document's own language, which
 * the locale feature keeps current, falling back to the browser language
 * before the app has written `<html lang>`.
 * @returns the language tag to resolve labels for.
 */
function languageOf(): string {
  return document.documentElement.lang || navigator.language;
}

/**
 * A label set that resolves its language on every read.
 *
 * The plugin activates before the locale feature has necessarily written
 * `<html lang>`, and an in-app switch changes that attribute later, so a set
 * captured once at activation would stick to the browser language. Reading
 * through getters keeps the tooltip and the clipboard confirmations on the
 * app's language instead.
 * @returns the live label set.
 */
export function liveLabels(): TidyLabels {
  return {
    get title() {
      return labelsFor(languageOf()).title;
    },
    get copied() {
      return labelsFor(languageOf()).copied;
    },
    get failed() {
      return labelsFor(languageOf()).failed;
    },
  };
}

/**
 * Fill the tooltip template with the exact build string.
 * @param labels - the label set.
 * @param version - full build string, e.g. `0.1.5-rc.2-4a443df-dirty`.
 * @returns the tooltip text.
 */
export function titleFor(labels: TidyLabels, version: string): string {
  // A function replacement keeps `$` in the build string literal.
  return labels.title.replaceAll(VERSION_PLACEHOLDER, () => version);
}
