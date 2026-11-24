/**
 * Kind registry: the extension point other client plugins use to render their
 * own entries. These tests pin replacement, disposal and lookup.
 */
import { describe, expect, it } from "vitest";
import { HubKindRegistry } from "../src/client/kinds.ts";
import type { HubItem } from "../src/client/stream.ts";

const item: HubItem = {
  id: "i1",
  seq: 1,
  kind: "stock",
  source: "probe",
  title: "a",
  severity: "info",
  notify: "badge",
  status: "unread",
  createdAt: 0,
  updatedAt: 0,
};

const render = (): React.ReactElement => null as unknown as React.ReactElement;

describe("HubKindRegistry", () => {
  it("registers a renderer and a label", () => {
    const kinds = new HubKindRegistry();
    kinds.register("stock", { label: "股市", render });
    expect(kinds.label("stock")).toBe("股市");
    expect(kinds.renderer("stock")).toBe(render);
    expect(kinds.kinds()).toEqual(["stock"]);
  });

  it("replaces a second registration for the same kind", () => {
    const kinds = new HubKindRegistry();
    const other = (): React.ReactElement => null as unknown as React.ReactElement;
    kinds.register("stock", { render });
    kinds.register("stock", { label: "行情", render: other });
    expect(kinds.renderer("stock")).toBe(other);
    expect(kinds.label("stock")).toBe("行情");
  });

  it("removes only its own registration on dispose", () => {
    const kinds = new HubKindRegistry();
    const off = kinds.register("stock", { render });
    const second = (): React.ReactElement => null as unknown as React.ReactElement;
    kinds.register("stock", { render: second });
    off();
    expect(kinds.renderer("stock")).toBe(second);
  });

  it("answers undefined for an unregistered kind", () => {
    const kinds = new HubKindRegistry();
    expect(kinds.renderer("im")).toBeUndefined();
    expect(kinds.label("im")).toBeUndefined();
    expect(kinds.renderer(item.kind)).toBeUndefined();
  });
});
