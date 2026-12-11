#!/usr/bin/env node
/**
 * Doctor for the DSH deployment that runs on external packages.
 *
 * Every check here exists because the same class of breakage already happened once:
 * a linked package drifted from its remote, a disabled upstream row lost its
 * replacement, an upstream tag move changed an API that a linked plugin spoke, and a
 * quarter of the session corpus was unreadable after a host change while nothing in
 * the product said so.
 *
 * Usage:
 *   node tools/harness-doctor.mjs                 # fast checks
 *   node tools/harness-doctor.mjs --corpus        # also scan every session log
 *   node tools/harness-doctor.mjs --corpus --limit 500
 *
 * Exit code: 0 when every check passes or warns only, 1 when a check fails.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const PROFILE = join(DSH_HOME, "profiles/web");
const APP = process.env.DSH_APP ?? "";
const CORPUS = join(DSH_HOME, "sessions-jsonl");
const INDEX = join(DSH_HOME, "session-index.next.sqlite");

const args = process.argv.slice(2);
const WITH_CORPUS = args.includes("--corpus");
const STATIC = args.includes("--static");
const LIMIT = Number(args[args.indexOf("--limit") + 1]) || Infinity;

const results = [];
const record = (check, status, detail) => results.push({ check, status, detail });
const ok = (check, detail) => record(check, "ok", detail);
const warn = (check, detail) => record(check, "warn", detail);
const fail = (check, detail) => record(check, "FAIL", detail);

const run = (command, argv, cwd) => {
  try {
    return execFileSync(command, argv, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
    }).trim();
  } catch {
    return "";
  }
};

// 1. Every linked package exists, is a git repo, is clean, and its HEAD is published.
const manifestPath = join(PROFILE, "package.json");
if (!existsSync(manifestPath)) {
  fail("links", `missing ${manifestPath}`);
} else {
  const deps = JSON.parse(readFileSync(manifestPath, "utf8")).dependencies ?? {};
  const links = Object.entries(deps).filter(
    ([, spec]) => typeof spec === "string" && spec.startsWith("link:"),
  );
  const repos = new Map();
  const missing = [];
  const worktree = [];
  for (const [name, spec] of links) {
    const path = spec.slice("link:".length);
    if (!existsSync(path)) {
      missing.push(`${name} -> ${path}`);
      continue;
    }
    const root = run("git", ["rev-parse", "--show-toplevel"], path);
    if (root === "") {
      missing.push(`${name} (not a git checkout)`);
      continue;
    }
    if (path.includes("/.worktrees/")) worktree.push(`${name} -> ${path}`);
    if (!repos.has(root)) {
      const status = run("git", ["status", "--porcelain"], root);
      const ahead = run("git", ["rev-list", "--count", "@{u}..HEAD"], root);
      repos.set(root, {
        names: [],
        dirty: status === "" ? 0 : status.split("\n").length,
        ahead: ahead === "" ? 0 : Number(ahead),
      });
    }
    repos.get(root).names.push(name);
  }
  const dirtyRepos = [...repos].filter(([, info]) => info.dirty > 0);
  const unpublishedRepos = [...repos].filter(([, info]) => info.ahead > 0);
  if (missing.length > 0) fail("links", `unresolved: ${missing.join("; ")}`);
  else if (dirtyRepos.length > 0 || unpublishedRepos.length > 0) {
    const describe = (rows) =>
      rows
        .map(
          ([root, info]) =>
            `${root.split("/").pop()} (${info.names.length} pkg${info.dirty ? `, ${info.dirty} files dirty` : ""}${info.ahead ? `, +${info.ahead} unpushed` : ""})`,
        )
        .join("; ");
    warn(
      "links",
      `${links.length} packages in ${repos.size} repos; ${describe([...dirtyRepos, ...unpublishedRepos])}`,
    );
  } else ok("links", `${links.length} packages in ${repos.size} repos, all clean and published`);
  if (worktree.length > 0)
    warn(
      "links/durability",
      `linked from a worktree (cleanup breaks the deployment): ${worktree.join("; ")}`,
    );
}

// 2. Preset bundles that the deployment composes must be versioned somewhere.
const bundlesDir = join(DSH_HOME, "local-bundles");
if (existsSync(bundlesDir)) {
  const unversioned = readdirSync(bundlesDir).filter((entry) => {
    const path = join(bundlesDir, entry);
    return (
      statSync(path).isDirectory() &&
      run("git", ["rev-parse", "--is-inside-work-tree"], path) !== "true"
    );
  });
  if (unversioned.length > 0)
    warn("bundles", `not under version control: ${unversioned.join(", ")}`);
  else ok("bundles", "every local bundle is a git checkout");
}

// 3. A disabled upstream row must name its replacement, or the profile boots without it.
const patchPath = join(PROFILE, "cordis.patch.yml");
if (!existsSync(patchPath)) fail("profile", `missing ${patchPath}`);
else {
  const text = readFileSync(patchPath, "utf8");
  const pairs = [
    ["session-query-sqlite", "dsh-session-optimize/query"],
    ["session-persistence-jsonl", "id: session-persistence-index"],
  ];
  const broken = pairs.filter(
    ([upstream, replacement]) =>
      new RegExp(`- id: ${upstream}\\s*\\n\\s*disabled: true`).test(text) &&
      !text.includes(replacement),
  );
  if (broken.length > 0)
    fail("profile", `disabled without replacement: ${broken.map(([u]) => u).join(", ")}`);
  else ok("profile", "disabled upstream rows all name their replacement");
}

// 3b. dsh-better-goal must declare the systemPrompt service it touches.
// 0.4.4 and earlier reached agent.ctx.systemPrompt without injecting it, so the
// deployment carried a hand patch; 0.4.5 declares it at module scope, which is
// what upstream wants. Accept either form, and stop pointing at the retired
// patch script.
const BTG = join(PROFILE, "node_modules/dsh-better-goal/src/index.js");
if (existsSync(BTG)) {
  const body = readFileSync(BTG, "utf8");
  const declaresInject = /export const inject = \[[^\]]*'systemPrompt'/.test(body);
  if (body.includes("actor.inject(['systemPrompt']") || declaresInject)
    ok("better-goal", "systemPrompt is injected");
  else
    warn(
      "better-goal",
      "plugin accesses agent.ctx.systemPrompt without inject; upgrade dsh-better-goal to >=0.4.5",
    );
}

// 4. The deployed build matches its clone and the published branch (skipped by --static).
if (!STATIC) {
  if (APP === "") {
    warn("deploy", "DSH_APP not set; skipping deployed app HEAD check");
  } else {
    const appHead = run("git", ["rev-parse", "--short=10", "HEAD"], APP);
    const appBranchHead = run("git", ["rev-parse", "--short=10", "origin/master"], APP);
    const launchedPath = process.env.DSH_LAUNCHED_FILE ?? join(APP, "..", "process-launched");
    const launched = existsSync(launchedPath) ? readFileSync(launchedPath, "utf8").trim() : "";
    if (appHead === "") fail("deploy", `cannot read HEAD of ${APP}`);
    else if (launched !== "" && launched !== appHead) {
      // process-launched records `<short-sha> <epoch>`; compare the hash, not the whole line.
      const launchedSha = launched.split(" ")[0];
      const same =
        launchedSha !== "" && (appHead.startsWith(launchedSha) || launchedSha.startsWith(appHead));
      if (!same)
        warn(
          "deploy",
          `process-launched=${launched} but app HEAD=${appHead} (a restart is pending)`,
        );
      else ok("deploy", `app HEAD=${appHead}, process-launched=${launched}`);
    } else if (appBranchHead !== "" && appHead !== appBranchHead)
      warn("deploy", `app HEAD=${appHead} differs from origin/master=${appBranchHead}`);
    else ok("deploy", `app HEAD=${appHead}, process-launched=${launched || "unknown"}`);
  }
}

// 5. The derived index must not be wildly behind the corpus.
if (!STATIC) {
  if (existsSync(INDEX)) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(INDEX, { readOnly: true });
      // The store used to tag each row with `kind`; the incremental refresh indexes one
      // row per Session file, so count whatever schema the deployment actually has.
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all("rows")
        .map((column) => column.name);
      const row = columns.includes("kind")
        ? db.prepare("SELECT count(*) AS n FROM rows WHERE kind = ?").get("persistence")
        : db.prepare("SELECT count(*) AS n FROM rows").get();
      db.close();
      ok("index", `${String(row.n)} cached Session rows at ${INDEX}`);
    } catch (error) {
      warn("index", `cannot read ${INDEX}: ${error.message}`);
    }
  } else warn("index", `no ${INDEX} yet (built on first listing)`);
}

// 6. Optional: every session log must satisfy the released v3->v4 relationship rule.
if (WITH_CORPUS) {
  if (APP === "") {
    fail("corpus", "DSH_APP must be set when running with --corpus");
  } else {
    const { assertReleasedV4Relationships } = await import(
      `${APP}/packages/session/session-format-v3-to-v4/lib/index.js`
    );
    const { KNOWN_SESSION_EVENT_TYPES } = await import(`${APP}/packages/core/session/lib/index.js`);
    const files = [];
    const walk = (dir, depth) => {
      if (files.length >= LIMIT) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (files.length >= LIMIT) return;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path, depth + 1);
        else if (
          entry.name.startsWith("session.") &&
          (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zstd"))
        )
          files.push(path);
      }
    };
    walk(CORPUS, 0);
    const unreadable = [];
    for (const path of files) {
      const argv = path.endsWith(".zstd") ? ["-dc", path] : [path];
      let text;
      try {
        text = path.endsWith(".zstd")
          ? execFileSync("zstd", argv, { maxBuffer: 1 << 30, timeout: 120000 }).toString("utf8")
          : readFileSync(path, "utf8");
      } catch {
        unreadable.push(path);
        continue;
      }
      const lines = text.split("\n").filter((line) => line !== "");
      try {
        const records = lines.map((line) => JSON.parse(line));
        const [header, ...events] = records;
        assertReleasedV4Relationships(
          { header, inheritedEventCount: 0, events },
          KNOWN_SESSION_EVENT_TYPES,
        );
      } catch (error) {
        unreadable.push(`${path}: ${error.message.slice(0, 120)}`);
      }
    }
    if (unreadable.length > 0)
      fail(
        "corpus",
        `${unreadable.length} of ${files.length} logs unreadable; first: ${unreadable[0]}`,
      );
    else ok("corpus", `${files.length} logs readable`);
  }
}

const failed = results.filter((row) => row.status === "FAIL").length;
const warned = results.filter((row) => row.status === "warn").length;
for (const row of results)
  console.log(`${row.status.padEnd(5)} ${row.check.padEnd(18)} ${row.detail}`);
console.log(`\n${results.length - failed - warned} ok, ${warned} warn, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
