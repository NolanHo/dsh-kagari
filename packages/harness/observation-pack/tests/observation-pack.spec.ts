import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ObservationPackStore,
  apply,
  inject,
  name,
  sliceUtf8Head,
  sliceUtf8Tail,
} from "../src/index.ts";

describe("dsh-observation-pack", () => {
  it("exports plugin contract and UTF-8 safe head/tail slicing", () => {
    expect(name).toBe("dsh-observation-pack");
    expect(inject).toEqual(["tools", "tokenMeter"]);
    expect(sliceUtf8Head("你好世界", 6)).toBe("你好");
    expect(sliceUtf8Tail("你好世界", 6)).toBe("世界");
  });

  it("archives content losslessly and recalls paginated slices via obs_recall", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-obs-pack-test-"));
    try {
      const store = new ObservationPackStore(dir);
      const body = "line-".repeat(2000);
      const { id, totalBytes } = store.archive(body);
      expect(totalBytes).toBe(Buffer.byteLength(body, "utf8"));
      const first = store.recall(id, 0, 512);
      expect(first.offset).toBe(0);
      expect(first.nextOffset).toBe(512);
      expect(first.text).toBe(body.slice(0, 512));

      let registered: { name: string; execute(args: Record<string, unknown>): unknown } | undefined;
      let provided: { pruneContent: (c: unknown[]) => unknown } | undefined;
      apply(
        {
          tools: {
            register(def: Record<string, unknown>) {
              registered = def as typeof registered;
              return () => {};
            },
          },
          tokenMeter: { estimateMessage: () => 100 },
          provide(_k, val) {
            provided = val as typeof provided;
          },
          effect(fn) {
            fn();
          },
          on() {
            return () => {};
          },
        },
        { archiveDir: dir, thresholdBytes: 1024, fullSends: 2 },
      );
      expect(registered?.name).toBe("obs_recall");
      const folded = provided?.pruneContent([{ type: "text", text: "x".repeat(4096) }]) as Array<{
        text: string;
      }> | null;
      expect(folded?.[0]?.text).toContain("[observation_pack id=");
      const recalled = registered?.execute({ id, offset: 0, limit: 256 }) as { text: string };
      expect(recalled.text).toBe(body.slice(0, 256));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
