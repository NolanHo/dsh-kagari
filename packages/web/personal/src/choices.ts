/**
 * Deployment choices shared by the host bootstrap script and the browser
 * half: the dusk-blue dark palette is on by default, native motion stays on
 * by default, and `?theme=` / `?reduce-motion=` set or clear per-browser choices.
 *
 * {@link resolveDeploymentChoices} is deliberately self-contained — no module
 * scope references, no helpers — because the host half embeds its
 * `Function.prototype.toString()` in the index body script that runs before
 * any bundle loads. The browser half imports the same function, so the
 * pre-plugin attribute pass and the theme-service layer can never disagree
 * about what the reader chose.
 */

/** Storage key holding this deployment's theme choice. */
export const THEME_STORAGE_KEY = "dsh:theme";

/** Query parameter that sets or clears the stored theme choice. */
export const THEME_QUERY_KEY = "theme";

/** Marker value the injected stylesheet reads for the deployment palette. */
export const THEME_MARKER = "harbor";

/** Storage key holding this deployment's reduced-motion choice. */
export const REDUCE_MOTION_STORAGE_KEY = "dsh:reduce-motion";

/** Query parameter that sets or clears the stored reduced-motion choice. */
export const REDUCE_MOTION_QUERY_KEY = "reduce-motion";

/** The storage slice the resolver reads and writes; `undefined` means blocked storage. */
export interface DeploymentStorage {
  /** Read one stored choice. */
  getItem(key: string): string | null;
  /** Persist one choice. */
  setItem(key: string, value: string): void;
  /** Clear one stored choice. */
  removeItem(key: string): void;
}

/** Inputs of one pre-plugin choice resolution. */
export interface DeploymentChoiceInput {
  /** The page URL's query string, with or without the leading `?`. */
  search: string;
  /** Storage key for the theme choice. */
  themeKey: string;
  /** Marker applied when the deployment palette is chosen. */
  themeMarker: string;
  /** Storage key for the reduced-motion choice. */
  motionKey: string;
  /** Storage to read and persist through; absent when the browser blocks it. */
  storage?: DeploymentStorage;
}

/** One resolved pair of deployment choices. */
export interface DeploymentChoices {
  /** The theme marker to apply, or `default` for the reader's opt-out. */
  theme: string;
  /** Whether this page completes animations in one step. */
  reduceMotion: boolean;
}

/**
 * Resolve the deployment's theme and reduced-motion choices. Both deployment
 * defaults apply unless the reader opted out; a query parameter wins and
 * persists (`?theme=default` / `?theme=harbor`, `?reduce-motion=0` /
 * `?reduce-motion=1`). A blocked storage only costs persistence.
 *
 * Self-contained on purpose: the host half serializes this exact function
 * into the pre-plugin body script.
 * @param input - query string, storage keys, marker, and storage.
 * @returns the theme marker to apply and whether motion is disabled.
 */
export function resolveDeploymentChoices(input: DeploymentChoiceInput): DeploymentChoices {
  const params = new URLSearchParams(input.search);
  const storage = input.storage;

  const read = (key: string): string | null => {
    if (storage === undefined) return null;
    try {
      return storage.getItem(key);
    } catch {
      // A blocked storage (private mode, disabled cookies) only costs
      // persistence; the deployment default still applies.
      return null;
    }
  };

  const write = (key: string, value: string | undefined): void => {
    if (storage === undefined) return;
    try {
      if (value === undefined) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch {
      // Same blocked-storage case as `read`: this page still gets the attribute.
    }
  };

  const queryTheme = params.get("theme");
  let theme: string;
  if (queryTheme === null) {
    const stored = read(input.themeKey);
    theme = stored === input.themeMarker || stored === "default" ? stored : input.themeMarker;
  } else {
    const optedOut = queryTheme === "default" || queryTheme === "0" || queryTheme === "false";
    theme = optedOut ? "default" : input.themeMarker;
    write(input.themeKey, optedOut ? "default" : undefined);
  }

  const queryMotion = params.get("reduce-motion");
  let reduceMotion: boolean;
  if (queryMotion === null) {
    reduceMotion = read(input.motionKey) === "1";
  } else {
    reduceMotion = queryMotion !== "0" && queryMotion !== "false";
    write(input.motionKey, reduceMotion ? "1" : undefined);
  }

  return { theme, reduceMotion };
}
