/**
 * The parser behind automatic aliases: only literal `Host` names count, the
 * `Include` files count too, and wildcards never make a name valid.
 */
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { aliasesFromSshConfig } from "../src/dsh/ssh-aliases.ts";

/** Write one config tree and return its root. */
function configTree(main: string, includes: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "dsh-ssh-config-"));
  writeFileSync(join(root, "config"), main);
  for (const [name, text] of Object.entries(includes)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return join(root, "config");
}

describe("ssh config aliases", () => {
  it("collects literal host names and follows Include", () => {
    const path = configTree(
      `Include config.d/*.conf
Host mac-1.example.test
  HostName 192.0.2.10
Host *.example.com
  User ops
Host * !excluded
  IdentityFile ~/.ssh/default
`,
      { "config.d/work.conf": "Host workstation\n  HostName 192.0.2.9\n" },
    );
    const aliases = aliasesFromSshConfig(path);
    expect(aliases).toEqual(["mac-1.example.test", "workstation"]);
  });

  it("does not treat a wildcard block as a host name", () => {
    const path = configTree("Host *\n  User root\nHost 192.0.2.*\n  User ops\n");
    expect(aliasesFromSshConfig(path)).toEqual([]);
  });

  it("returns nothing for a missing config", () => {
    expect(aliasesFromSshConfig("/nonexistent/config")).toEqual([]);
  });

  it("skips broken symlinks and directories in Include without throwing", () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-ssh-hazard-"));
    const confDir = join(root, "config.d");
    mkdirSync(join(confDir, "subdir.conf"), { recursive: true });
    symlinkSync(join(root, "does-not-exist.conf"), join(confDir, "broken.conf"));
    writeFileSync(join(confDir, "good.conf"), "Host healthy-box\n  HostName 192.0.2.20\n");
    writeFileSync(
      join(root, "config"),
      "Include config.d\nInclude config.d/*.conf\nInclude broken-direct\nHost main-box\n",
    );
    symlinkSync(join(root, "missing-target"), join(root, "broken-direct"));

    expect(aliasesFromSshConfig(join(root, "config"))).toEqual(["healthy-box", "main-box"]);
  });
});
