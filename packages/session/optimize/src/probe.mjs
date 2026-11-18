// Feasibility probe for D8/D10: can a profile-installed external package
// (a) resolve the upstream @deepseek-ai/* provider modules at runtime through the
//     app-boot profile-resolution bridge, and
// (b) derive the live provider class from the mounted service instance?
import { mkdirSync, writeFileSync } from "node:fs";

export const name = "session-optimize-probe";

const OUT = "/var/tmp/fork-removal/probe";

export function apply(ctx) {
  const state = { pid: process.pid, at: new Date().toISOString(), results: {} };
  const flush = () => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/feasibility.json`, JSON.stringify(state, null, 2));
  };
  const put = (key, value) => {
    state.results[key] = value;
    flush();
  };

  ctx.inject(["sessionQuery"], () => {
    const live = ctx.get("sessionQuery");
    const proto = live === undefined ? undefined : Object.getPrototypeOf(live);
    put("live-instance", {
      present: live !== undefined,
      constructorName: proto?.constructor?.name,
      protoChain: [
        proto?.constructor?.name,
        Object.getPrototypeOf(proto ?? {})?.constructor?.name,
      ].filter(Boolean),
    });

    const probeImport = async (spec) => {
      try {
        const m = await import(spec);
        put(`import:${spec}`, { ok: true, exports: Object.keys(m).slice(0, 8) });
      } catch (error) {
        put(`import:${spec}`, { ok: false, error: String(error?.message ?? error).slice(0, 240) });
      }
    };
    void probeImport("@deepseek-ai/dsh-session-query-sqlite");
    void probeImport("@deepseek-ai/dsh-session-persistence-jsonl");
    void probeImport("@deepseek-ai/dsh-session-query");
  });
}
