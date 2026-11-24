import { describe, expect, it } from "vitest";
import {
  ensureRecallStyles,
  OWNER_ID,
  STYLE_ID,
  STYLE_TEXT,
  type RecallStyleTarget,
} from "../src/client/styles.ts";

/** In-memory document double for the injector. */
function styleTarget(): RecallStyleTarget & {
  readonly created: readonly {
    id: string;
    textContent: string;
    attributes: Record<string, string>;
  }[];
  readonly appended: readonly unknown[];
} {
  const created: { id: string; textContent: string; attributes: Record<string, string> }[] = [];
  const appended: unknown[] = [];
  return {
    created,
    appended,
    getElementById: (id: string) => created.find((element) => element.id === id) ?? null,
    createElement: () => {
      const element = {
        id: "",
        textContent: "",
        attributes: {} as Record<string, string>,
        setAttribute(name: string, value: string): void {
          element.attributes[name] = value;
        },
      };
      created.push(element);
      return element;
    },
    head: {
      append: (node: unknown) => {
        appended.push(node);
      },
    },
  };
}

describe("recall stylesheet injection", () => {
  it("injects one style element and is idempotent", () => {
    const target = styleTarget();
    ensureRecallStyles(target);
    ensureRecallStyles(target);

    expect(target.created).toHaveLength(1);
    expect(target.appended).toHaveLength(1);
    expect(target.created[0]?.id).toBe(STYLE_ID);
    expect(target.created[0]?.attributes["data-plugin"]).toBe(OWNER_ID);
    expect(target.created[0]?.textContent).toContain(".dsh-session-recall");
  });

  it("styles only with design tokens or published shell axes", () => {
    // `--dsw-*` are the theme tokens. `--dsh-*` are the axes the shell
    // publishes for every conversation surface: the shared content width and
    // the font-size preference. Riding them is what keeps this view on the
    // transcript's column and typography, so they are allowed by name rather
    // than by prefix.
    const SHELL_AXES = new Set([
      "--dsh-chat-content-width",
      "--dsh-content-font-size",
      "--dsh-content-font-delta",
      // The shell publishes the conversation viewport and the composer stack
      // height on the scrollport; the turn rail centers itself in that band.
      "--dsh-conversation-viewport-height",
      "--dsh-composer-height",
    ]);
    const variables = [...STYLE_TEXT.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]);
    expect(variables.length).toBeGreaterThan(0);
    for (const variable of variables) {
      const allowed =
        variable !== undefined && (variable.startsWith("--dsw-") || SHELL_AXES.has(variable));
      expect(allowed, `unexpected variable ${variable}`).toBe(true);
    }
  });
});
