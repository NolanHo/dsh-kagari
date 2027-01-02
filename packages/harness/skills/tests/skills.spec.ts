import { describe, expect, it } from "vitest";
import { apply, listSkills, name, skillsDir } from "../src/index.ts";

describe("dsh-kagari-skills", () => {
  it("lists bundled skills and supports include/exclude filtering", async () => {
    expect(name).toBe("dsh-kagari-skills");
    const all = await listSkills(skillsDir);
    const names = all.map((s) => s.name);
    expect(names).toContain("dev-sop");
    expect(names).toContain("git-workflow");
    expect(names).toContain("code-search");

    const workerSubset = await listSkills(skillsDir, {
      include: ["dev-sop", "git-workflow"],
    });
    expect(workerSubset.map((s) => s.name)).toEqual(["dev-sop", "git-workflow"]);

    const withoutDelivery = await listSkills(skillsDir, {
      exclude: ["delivery"],
    });
    expect(withoutDelivery.map((s) => s.name)).not.toContain("delivery");
  });

  it("registers filtered provider on ctx.skills", async () => {
    let factory: (() => { list(): Promise<Array<{ name: string }>> }) | undefined;
    apply(
      {
        skills: {
          registerProvider(fn) {
            factory = fn;
          },
        },
      },
      { include: ["dev-sop"] },
    );
    const listed = await factory!().list();
    expect(listed.map((s) => s.name)).toEqual(["dev-sop"]);
  });
});
