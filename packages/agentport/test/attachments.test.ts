import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { sanitizeAttachmentFilename, stagedAttachmentPath } from "../src/attachments.ts";

describe("staged attachment filename sanitization", () => {
  it("strips path separators, NUL, and control characters and rejects dot components", () => {
    expect(sanitizeAttachmentFilename(undefined)).toBe("attachment");
    expect(sanitizeAttachmentFilename("")).toBe("attachment");
    expect(sanitizeAttachmentFilename("   ")).toBe("attachment");
    expect(sanitizeAttachmentFilename(".")).toBe("attachment");
    expect(sanitizeAttachmentFilename("..")).toBe("attachment");
    expect(sanitizeAttachmentFilename(".\0.")).toBe("attachment");
    expect(sanitizeAttachmentFilename("../../")).toBe("attachment");
    expect(sanitizeAttachmentFilename("..\\..\\")).toBe("attachment");
    expect(sanitizeAttachmentFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeAttachmentFilename("C:\\Windows\\System32\\cmd.exe")).toBe("cmd.exe");
    expect(sanitizeAttachmentFilename("foo\0bar\nbaz\x1f.png")).toBe("foobarbaz.png");
    expect(sanitizeAttachmentFilename("dir/nested/report.txt")).toBe("report.txt");
  });

  it("prefixes every staged file with its index and keeps paths inside tempDir", async () => {
    const tempDir = await mkdtemp(resolve(tmpdir(), "agentport-attach-test-"));
    try {
      const p0 = stagedAttachmentPath(tempDir, 0, "../../etc/passwd");
      const p1 = stagedAttachmentPath(tempDir, 1, "passwd");
      const p2 = stagedAttachmentPath(tempDir, 2, undefined);
      const p3 = stagedAttachmentPath(tempDir, 3, undefined);
      const p4 = stagedAttachmentPath(tempDir, 4, "..");

      const prefix = `${resolve(tempDir)}${sep}`;
      for (const path of [p0, p1, p2, p3, p4]) {
        expect(path.startsWith(prefix)).toBe(true);
        expect(dirname(path)).toBe(resolve(tempDir));
      }
      expect(basename(p0)).toBe("0-passwd");
      expect(basename(p1)).toBe("1-passwd");
      expect(basename(p2)).toBe("2-attachment");
      expect(basename(p3)).toBe("3-attachment");
      expect(basename(p4)).toBe("4-attachment");
      expect(new Set([p0, p1, p2, p3, p4]).size).toBe(5);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
