/**
 * Test seams for the deployment-skin specs: an in-memory storage stand-in and
 * a runner for the host half's injected body script.
 *
 * The script is a classic inline script, so it is executed the way the page
 * would run it: `document` and `globalThis` are handed in as parameters, which
 * lets one call site use jsdom's document and a fake global (query string and
 * storage) at the same time.
 */
import { deploymentBootScript } from "../src/boot.ts";
import type { DeploymentStorage } from "../src/choices.ts";

/** In-memory stand-in for the browser's localStorage. */
export class MemoryStorage implements DeploymentStorage {
  readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** One storage stand-in whose every operation throws. */
export function blockedStorage(): DeploymentStorage {
  const fail = (): never => {
    throw new Error("storage blocked");
  };
  return { getItem: fail, setItem: fail, removeItem: fail };
}

/** Run the injected body script against a document root and a fake global. */
export function bootDocument(
  search: string,
  storage?: DeploymentStorage,
  root: HTMLElement = document.documentElement,
): void {
  const fakeGlobal: { location: { search: string }; localStorage?: DeploymentStorage } = {
    location: { search },
  };
  if (storage !== undefined) fakeGlobal.localStorage = storage;
  // oxlint-disable-next-line typescript/no-implied-eval -- test executes generated inline classic boot script
  new Function("document", "globalThis", deploymentBootScript())(
    { documentElement: root },
    fakeGlobal,
  );
}

/** Clear the markers this package writes on the document root. */
export function clearRoot(root: HTMLElement = document.documentElement): void {
  delete root.dataset.dshTheme;
  delete root.dataset.reduceMotion;
}
