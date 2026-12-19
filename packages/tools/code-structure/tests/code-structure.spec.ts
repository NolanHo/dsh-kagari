import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apply,
  batchFileArgs,
  buildAstTree,
  formatFileOutline,
  inject,
  langByAlias,
  name,
  type CodeStructureConfig,
} from "../src/index.ts";

const AST_GREP_PRESENT =
  existsSync(join(homedir(), ".local", "bin", "ast-grep")) || existsSync("/usr/local/bin/ast-grep");

interface RegisteredTool {
  readonly name: string;
  readonly isConcurrencySafe: () => boolean;
  readonly output: {
    readonly schema: Record<string, unknown>;
    readonly render: (
      args: Record<string, unknown>,
      value: unknown,
    ) => readonly { text?: string }[];
  };
  execute(
    args: Record<string, unknown>,
    exec: { readonly agent: { readonly id: string } },
  ): Promise<{
    readonly action: string;
    readonly target: string;
    readonly text: string;
    readonly count: number;
    readonly truncated: boolean;
  }>;
}

function makeTool(cwd: string, config: CodeStructureConfig = {}): RegisteredTool {
  let tool: RegisteredTool | undefined;
  apply(
    {
      workingDirectory: { ensure: async () => cwd },
      tools: {
        register(def) {
          tool = def as unknown as RegisteredTool;
          return () => {};
        },
      },
    },
    config,
  );
  if (tool === undefined) throw new Error("code_structure tool was not registered");
  return tool;
}

describe("dsh-code-structure", () => {
  it("exports Cordis plugin metadata", () => {
    expect(name).toBe("kagari-code-structure");
    expect(inject).toEqual(["tools", "workingDirectory"]);
  });

  it("ast-outline builds true AST parent-child nesting from byteOffset containment", () => {
    const matches = [
      {
        file: "a.py",
        ruleId: "class",
        text: "class Outer:\n  def m(self): pass",
        lines: "class Outer:",
        range: {
          byteOffset: { start: 0, end: 100 },
          start: { line: 0, column: 0 },
          end: { line: 8, column: 0 },
        },
      },
      {
        file: "a.py",
        ruleId: "fn",
        text: "def m(self): pass",
        lines: "  def m(self) -> int:",
        range: {
          byteOffset: { start: 15, end: 50 },
          start: { line: 1, column: 2 },
          end: { line: 3, column: 0 },
        },
      },
      {
        file: "a.py",
        ruleId: "fn",
        text: "def inner(): pass",
        lines: "    def inner():",
        range: {
          byteOffset: { start: 25, end: 45 },
          start: { line: 2, column: 4 },
          end: { line: 2, column: 20 },
        },
      },
      {
        file: "a.py",
        ruleId: "fn",
        text: "def top(): pass",
        lines: "def top() -> None:",
        range: {
          byteOffset: { start: 105, end: 130 },
          start: { line: 10, column: 0 },
          end: { line: 12, column: 0 },
        },
      },
    ];
    const tree = buildAstTree(matches, "py", { maxDepth: 3 });
    expect(tree.length).toBe(2);
    expect(tree[0]?.signature).toBe("class Outer");
    expect(tree[0]?.children.length).toBe(1);
    expect(tree[0]?.children[0]?.signature).toBe("def m(self) -> int");
    expect(tree[0]?.children[0]?.children.length).toBe(1);
    expect(tree[0]?.children[0]?.children[0]?.signature).toBe("def inner()");
    expect(tree[1]?.signature).toBe("def top() -> None");

    const rendered = formatFileOutline("a.py", "py", tree, 50);
    expect(rendered.text).toMatch(/L1-9\s+class\s+class Outer/);
    expect(rendered.text).toMatch(/  L2-4\s+fn\s+def m\(self\) -> int/);
    expect(rendered.text).toMatch(/    L3\s+fn\s+def inner\(\)/);
    expect(langByAlias("python")?.astGrepLang).toBe("Python");
  });

  it("degrades clearly when ast-grep binary is missing and validates args", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-cs-miss-"));
    try {
      writeFileSync(join(dir, "a.ts"), "export function hello() { return 1; }\n");
      const tool = makeTool(dir, { binary: "/nonexistent/ast-grep-missing" });
      expect(tool.isConcurrencySafe()).toBe(true);
      await expect(
        tool.execute({ action: "outline", path: "a.ts" }, { agent: { id: "a1" } }),
      ).rejects.toThrow(/ast-grep.*not found/i);
      await expect(
        tool.execute({ action: "search", path: "a.ts" }, { agent: { id: "a1" } }),
      ).rejects.toThrow(/exactly one of "pattern" or "node_kind"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!AST_GREP_PRESENT)(
    "outlines Python (with return annotations & docstring trap), TS, Rust, and directory Repo Map",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "kagari-cs-real-"));
      try {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(
          join(dir, "src", "sample.py"),
          [
            '"""',
            "class FakeInDocstring:",
            "    def fake_method(self): pass",
            '"""',
            "",
            "class RealService:",
            "    def compute(self, x: int) -> int:",
            "        def helper(y: int) -> int:",
            "            return y + 1",
            "        return helper(x)",
            "",
            "def top_level(name: str) -> str:",
            "    return name",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(dir, "src", "index.ts"),
          [
            "export interface Item { id: string }",
            "export class Store {",
            "  get(id: string): Item | undefined { return undefined }",
            "}",
            "export function createStore(): Store { return new Store() }",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(dir, "src", "lib.rs"),
          [
            "pub struct Engine { pub id: u64 }",
            "impl Engine {",
            "    pub fn run(&self) -> bool { true }",
            "}",
            "",
          ].join("\n"),
        );

        const tool = makeTool(dir);
        const exec = { agent: { id: "a1" } };

        // 1. Python file outline: ignores FakeInDocstring, nests helper under compute under RealService.
        const pyOut = await tool.execute(
          { action: "outline", path: "src/sample.py", depth: 3 },
          exec,
        );
        expect(pyOut.text).not.toMatch(/FakeInDocstring/);
        expect(pyOut.text).toMatch(/class RealService/);
        expect(pyOut.text).toMatch(/  L7-10\s+fn\s+def compute\(self, x: int\) -> int/);
        expect(pyOut.text).toMatch(/    L8-9\s+fn\s+def helper\(y: int\) -> int/);
        expect(pyOut.text).toMatch(/def top_level\(name: str\) -> str/);

        // 2. Directory Repo Map spans TS, Python, Rust.
        const mapOut = await tool.execute({ action: "outline", path: "src", depth: 2 }, exec);
        expect(mapOut.text).toMatch(/Repo map: src/);
        expect(mapOut.text).toMatch(/src\/index\.ts/);
        expect(mapOut.text).toMatch(/src\/sample\.py/);
        expect(mapOut.text).toMatch(/src\/lib\.rs/);

        // 3. Read-only AST search by node_kind and by pattern + zero-hit recovery guidance.
        const kindSearch = await tool.execute(
          { action: "search", path: "src/sample.py", node_kind: "function_definition" },
          exec,
        );
        expect(kindSearch.count).toBe(3);
        expect(kindSearch.text).toMatch(/apply_patch/);

        const patSearch = await tool.execute(
          { action: "search", path: "src", language: "ts", pattern: "new Store()" },
          exec,
        );
        expect(patSearch.count).toBe(1);
        expect(patSearch.text).toMatch(/src\/index\.ts:5/);

        const zeroHit = await tool.execute(
          { action: "search", path: "src", language: "py", pattern: "nonexistent_call($$$A)" },
          exec,
        );
        expect(zeroHit.count).toBe(0);
        expect(zeroHit.text).toMatch(/Verify before concluding absent/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!AST_GREP_PRESENT)(
    "captures TS/TSX exported arrow functions and honors .gitignore in git repos",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "kagari-cs-git-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: dir });
        writeFileSync(join(dir, ".gitignore"), "generated/\n");
        mkdirSync(join(dir, "src"), { recursive: true });
        mkdirSync(join(dir, "generated"), { recursive: true });

        writeFileSync(
          join(dir, "src", "Button.tsx"),
          [
            "export const Button = ({ label }: { label: string }) => {",
            "  const localCb = () => label.trim();",
            "  return <button>{localCb()}</button>;",
            "};",
            "const helper = function (n: number): number { return n + 1; };",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(dir, "generated", "noise.ts"),
          "export function shouldBeIgnoredByGitignore() { return 0; }\n",
        );

        const tool = makeTool(dir);
        const exec = { agent: { id: "a1" } };

        const tsxOut = await tool.execute({ action: "outline", path: "src/Button.tsx" }, exec);
        expect(tsxOut.text).toMatch(
          /export const Button = \(\{ label \}: \{ label: string \}\) =>/,
        );
        expect(tsxOut.text).toMatch(/const helper = function \(n: number\): number/);
        expect(tsxOut.text).not.toMatch(/localCb/);

        const repoMap = await tool.execute({ action: "outline", path: ".", depth: 2 }, exec);
        expect(repoMap.text).toMatch(/src\/Button\.tsx/);
        expect(repoMap.text).not.toMatch(/generated\/noise\.ts/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("batchFileArgs keeps batches under the argv budget and always emits at least one file per batch", () => {
    expect(batchFileArgs([])).toEqual([]);
    const batches = batchFileArgs(["a.ts", "b.ts", "c.ts", "d.ts"], 16);
    expect(batches).toEqual([
      ["a.ts", "b.ts"],
      ["c.ts", "d.ts"],
    ]);
    const singleLong = batchFileArgs(["very/long/path/that/exceeds/budget.ts"], 10);
    expect(singleLong).toEqual([["very/long/path/that/exceeds/budget.ts"]]);
  });

  it("passes cwd-relative paths, parallelizes per-language scans, and excludes git-deleted files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-cs-mock-"));
    const logFile = join(dir, "invocations.jsonl");
    const mockBin = join(dir, "mock-ast-grep.mjs");
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "keep.ts"), "export function keep() {}\n");
      writeFileSync(join(dir, "src", "gone.ts"), "export function gone() {}\n");
      writeFileSync(join(dir, "src", "helper.py"), "def helper():\n  pass\n");
      execFileSync("git", ["add", "src/keep.ts", "src/gone.ts", "src/helper.py"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
      // Delete a tracked file on disk without staging the deletion (`git ls-files --deleted`).
      unlinkSync(join(dir, "src", "gone.ts"));

      writeFileSync(
        mockBin,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          'const sepIdx = args.indexOf("--");',
          'if (sepIdx === -1) throw new Error("missing -- separator before file paths");',
          "const files = args.slice(sepIdx + 1);",
          `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, files }) + "\\n");`,
          "const matches = files.map((file) => ({",
          '  file, ruleId: "fn", text: "export function x() {}", lines: "export function x() {}",',
          "  range: { byteOffset: { start: 0, end: 20 }, start: { line: 0, column: 0 }, end: { line: 0, column: 20 } },",
          "}));",
          "process.stdout.write(JSON.stringify(matches));",
        ].join("\n"),
      );
      chmodSync(mockBin, 0o755);

      const tool = makeTool(dir, { binary: mockBin });
      const out = await tool.execute(
        { action: "outline", path: "src", depth: 2 },
        { agent: { id: "a1" } },
      );
      expect(out.text).toMatch(/src\/keep\.ts/);
      expect(out.text).toMatch(/src\/helper\.py/);
      expect(out.text).not.toMatch(/src\/gone\.ts/);

      const rendered = tool.output.render({ action: "outline", path: "src" }, out);
      expect(rendered[0]?.text).toBe(out.text);

      const invocations = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { files: string[] });
      expect(invocations.length).toBe(2);
      const allPassedFiles = invocations.flatMap((entry) => entry.files);
      expect(allPassedFiles).toContain("src/keep.ts");
      expect(allPassedFiles).toContain("src/helper.py");
      expect(allPassedFiles).not.toContain("src/gone.ts");
      for (const fileArg of allPassedFiles) {
        expect(fileArg.startsWith("/"), `expected cwd-relative path, got ${fileArg}`).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inserts -- before file path arguments for outline (single file and directory) and search", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-cs-dash-"));
    const logFile = join(dir, "argv.jsonl");
    const mockBin = join(dir, "mock-ast-grep.mjs");
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const dashFile = join(dir, "src", "-weird-flag.ts");
      writeFileSync(dashFile, "export function dashFn() { return 1; }\n");
      writeFileSync(
        mockBin,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");`,
          "process.stdout.write(JSON.stringify([]));",
        ].join("\n"),
      );
      chmodSync(mockBin, 0o755);

      const tool = makeTool(dir, { binary: mockBin });
      const exec = { agent: { id: "a1" } };

      await tool.execute({ action: "outline", path: "src/-weird-flag.ts" }, exec);
      await tool.execute({ action: "outline", path: "src" }, exec);
      await tool.execute({ action: "search", path: "src/-weird-flag.ts", pattern: "dashFn" }, exec);

      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls).toHaveLength(3);
      for (const argv of calls) {
        const sepIdx = argv.indexOf("--");
        expect(sepIdx, `missing -- in ${JSON.stringify(argv)}`).toBeGreaterThan(0);
        const fileArgs = argv.slice(sepIdx + 1);
        expect(fileArgs.length).toBeGreaterThan(0);
        expect(fileArgs.some((arg) => arg.endsWith("-weird-flag.ts"))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits a one-shot JIT exploration tip after repeated raw shell searches", async () => {
    type PostExecHandler = (
      exec: { name: string; agent: { id: string }; arguments: Record<string, unknown> },
      result: { isError: boolean },
      next: () => Promise<{ kind: string; additionalContexts?: { content: { text: string }[] }[] }>,
    ) => Promise<{ kind: string; additionalContexts?: { content: { text: string }[] }[] }>;

    let postExecute: PostExecHandler | undefined;
    apply(
      {
        tools: { register: () => () => {} },
        effect(run) {
          run();
          return () => {};
        },
        on(event, handler) {
          if (event === "tools/post-execute") postExecute = handler as PostExecHandler;
          return () => {};
        },
      },
      { exploreHintThreshold: 3 },
    );
    expect(typeof postExecute).toBe("function");

    const agentA = { id: "agent-a" };
    const next = async () => ({ kind: "accept" });

    // First 2 raw shell searches do not trigger yet.
    for (let i = 0; i < 2; i += 1) {
      const res = await postExecute!(
        { name: "bash", agent: agentA, arguments: { command: "rg foo src/" } },
        { isError: false },
        next,
      );
      expect(res.additionalContexts).toBeUndefined();
    }

    // 3rd raw shell search emits the one-shot JIT tip.
    const third = await postExecute!(
      { name: "bash", agent: agentA, arguments: { command: "find packages -name '*.ts'" } },
      { isError: false },
      next,
    );
    expect(third.additionalContexts?.length).toBe(1);
    expect(third.additionalContexts?.[0]?.content[0]?.text).toMatch(/code_structure/);

    // 4th raw shell search does NOT spam again.
    const fourth = await postExecute!(
      { name: "bash", agent: agentA, arguments: { command: "cat src/index.ts" } },
      { isError: false },
      next,
    );
    expect(fourth.additionalContexts).toBeUndefined();

    // An agent that already used code_structure never receives the tip.
    const agentB = { id: "agent-b" };
    await postExecute!(
      { name: "code_structure", agent: agentB, arguments: { action: "outline" } },
      { isError: false },
      next,
    );
    for (let i = 0; i < 4; i += 1) {
      const res = await postExecute!(
        { name: "bash", agent: agentB, arguments: { command: "rg bar src/" } },
        { isError: false },
        next,
      );
      expect(res.additionalContexts).toBeUndefined();
    }
  });

  it("runs outline, Repo Map, and search in-process via @ast-grep/napi across all 9 languages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kagari-cs-napi-all9-"));
    const prevBackend = process.env.DSH_CODE_STRUCTURE_BACKEND;
    delete process.env.DSH_CODE_STRUCTURE_BACKEND;
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const fixtures: readonly {
        readonly file: string;
        readonly content: string;
        readonly expectOutline: RegExp;
        readonly searchKind: string;
        readonly searchPattern: string;
        readonly expectPatternHit: RegExp;
      }[] = [
        {
          file: "src/app.ts",
          content: [
            "",
            "// 中文注释前导空行测试",
            "export interface Config { readonly port: number }",
            "export function startServer(cfg: Config): number { return cfg.port; }",
            "",
          ].join("\n"),
          expectOutline: /export function startServer\(cfg: Config\): number/,
          searchKind: "function_declaration",
          searchPattern: "return cfg.port",
          expectPatternHit: /src\/app\.ts:4/,
        },
        {
          file: "src/Widget.tsx",
          content: [
            "export const Widget = ({ title }: { title: string }) => {",
            "  const inner = () => title;",
            "  return <div>{inner()}</div>;",
            "};",
            "",
          ].join("\n"),
          expectOutline: /export const Widget = \(\{ title \}: \{ title: string \}\) =>/,
          searchKind: "arrow_function",
          searchPattern: "<div>{inner()}</div>",
          expectPatternHit: /src\/Widget\.tsx:3/,
        },
        {
          file: "src/util.js",
          content: [
            "export class Counter {",
            "  inc(n) { return n + 1; }",
            "}",
            "export function sum(a, b) { return a + b; }",
            "",
          ].join("\n"),
          expectOutline: /export function sum\(a, b\)/,
          searchKind: "method_definition",
          searchPattern: "return a + b",
          expectPatternHit: /src\/util\.js:4/,
        },
        {
          file: "src/worker.py",
          content: [
            "",
            "# leading comment",
            "class Worker:",
            "    def run(self, task: str) -> str:",
            "        return task.upper()",
            "",
            "def launch(name: str) -> Worker:",
            "    return Worker()",
            "",
          ].join("\n"),
          expectOutline: /def launch\(name: str\) -> Worker/,
          searchKind: "function_definition",
          searchPattern: "Worker()",
          expectPatternHit: /src\/worker\.py:8/,
        },
        {
          file: "src/engine.rs",
          content: [
            "pub struct Engine { pub id: u64 }",
            "impl Engine {",
            "    pub fn tick(&self, dt: u64) -> u64 { self.id + dt }",
            "}",
            "",
          ].join("\n"),
          expectOutline: /pub fn tick\(&self, dt: u64\) -> u64/,
          searchKind: "function_item",
          searchPattern: "self.id + dt",
          expectPatternHit: /src\/engine\.rs:3/,
        },
        {
          file: "src/server.go",
          content: [
            "package server",
            "type Server struct { Port int }",
            "func (s Server) Listen() int { return s.Port }",
            "func NewServer(p int) Server { return Server{Port: p} }",
            "",
          ].join("\n"),
          expectOutline: /type Server struct/,
          searchKind: "method_declaration",
          searchPattern: "return s.Port",
          expectPatternHit: /src\/server\.go:3/,
        },
        {
          file: "src/math.c",
          content: [
            "struct Vec2 { int x; int y; };",
            "int dot2(int ax, int ay, int bx, int by) {",
            "  return ax * bx + ay * by;",
            "}",
            "",
          ].join("\n"),
          expectOutline: /int dot2\(int ax, int ay, int bx, int by\)/,
          searchKind: "function_definition",
          searchPattern: "ax * bx + ay * by",
          expectPatternHit: /src\/math\.c:3/,
        },
        {
          file: "src/box.cpp",
          content: [
            "class Box {",
            "public:",
            "  int volume() const { return 42; }",
            "};",
            "int makeBox() { return 1; }",
            "",
          ].join("\n"),
          expectOutline: /class Box/,
          searchKind: "class_specifier",
          searchPattern: "return 42;",
          expectPatternHit: /src\/box\.cpp:3/,
        },
        {
          file: "src/Main.java",
          content: [
            "public class Main {",
            "  public static int compute(int x) {",
            "    return x * 2;",
            "  }",
            "}",
            "",
          ].join("\n"),
          expectOutline: /public static int compute\(int x\)/,
          searchKind: "method_declaration",
          searchPattern: "return x * 2;",
          expectPatternHit: /src\/Main\.java:3/,
        },
      ];

      for (const fx of fixtures) {
        writeFileSync(join(dir, fx.file), fx.content);
      }

      const tool = makeTool(dir);
      const exec = { agent: { id: "napi-all9" } };

      // 1. Single-file outline + node_kind search + pattern search for every language
      for (const fx of fixtures) {
        const outlined = await tool.execute({ action: "outline", path: fx.file, depth: 3 }, exec);
        expect(outlined.count, `outline count for ${fx.file}`).toBeGreaterThan(0);
        expect(outlined.text, `outline text for ${fx.file}`).toMatch(fx.expectOutline);

        const kindRes = await tool.execute(
          { action: "search", path: fx.file, node_kind: fx.searchKind },
          exec,
        );
        expect(kindRes.count, `node_kind search for ${fx.file}`).toBeGreaterThan(0);

        const patRes = await tool.execute(
          { action: "search", path: fx.file, pattern: fx.searchPattern },
          exec,
        );
        expect(patRes.count, `pattern search for ${fx.file}`).toBeGreaterThan(0);
        expect(patRes.text, `pattern location for ${fx.file}`).toMatch(fx.expectPatternHit);
      }

      // 2. Directory Repo Map spans all 9 languages in-process
      const repoMap = await tool.execute(
        { action: "outline", path: "src", depth: 2, max_lines: 300 },
        exec,
      );
      expect(repoMap.count).toBe(fixtures.length);
      for (const fx of fixtures) {
        expect(repoMap.text).toContain(fx.file);
      }

      // 3. Directory search works for dynamic languages (Python & Rust)
      const dirPySearch = await tool.execute(
        { action: "search", path: "src", language: "py", pattern: "Worker()" },
        exec,
      );
      expect(dirPySearch.count).toBe(1);
      expect(dirPySearch.text).toMatch(/src\/worker\.py:8/);

      const dirRsSearch = await tool.execute(
        { action: "search", path: "src", language: "rs", node_kind: "function_item" },
        exec,
      );
      expect(dirRsSearch.count).toBe(1);
      expect(dirRsSearch.text).toMatch(/src\/engine\.rs:3/);

      // 4. Invalid node_kind surfaces an explicit error instead of silently returning 0
      await expect(
        tool.execute(
          { action: "search", path: "src/app.ts", node_kind: "definitely_invalid_kind_xyz" },
          exec,
        ),
      ).rejects.toThrow(/ast-grep failed/i);
    } finally {
      if (prevBackend === undefined) delete process.env.DSH_CODE_STRUCTURE_BACKEND;
      else process.env.DSH_CODE_STRUCTURE_BACKEND = prevBackend;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!AST_GREP_PRESENT)(
    "supports DSH_CODE_STRUCTURE_BACKEND=cli opt-out with identical outline & search counts",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "kagari-cs-parity-"));
      const prevBackend = process.env.DSH_CODE_STRUCTURE_BACKEND;
      try {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(
          join(dir, "src", "mod.ts"),
          [
            "",
            "// leading blank line + comment",
            "export interface Entry { readonly id: string }",
            "export class Registry {",
            "  add(entry: Entry): number { return entry.id.length; }",
            "}",
            "export const createRegistry = (): Registry => new Registry();",
            "",
          ].join("\n"),
        );
        writeFileSync(
          join(dir, "src", "calc.py"),
          [
            "class Calc:",
            "    def add(self, a: int, b: int) -> int:",
            "        return a + b",
            "",
          ].join("\n"),
        );

        const tool = makeTool(dir);
        const exec = { agent: { id: "parity" } };

        delete process.env.DSH_CODE_STRUCTURE_BACKEND;
        const napiFile = await tool.execute(
          { action: "outline", path: "src/mod.ts", depth: 3 },
          exec,
        );
        const napiMap = await tool.execute({ action: "outline", path: "src", depth: 2 }, exec);
        const napiSearch = await tool.execute(
          { action: "search", path: "src", language: "ts", pattern: "new Registry()" },
          exec,
        );

        process.env.DSH_CODE_STRUCTURE_BACKEND = "cli";
        const cliFile = await tool.execute(
          { action: "outline", path: "src/mod.ts", depth: 3 },
          exec,
        );
        const cliMap = await tool.execute({ action: "outline", path: "src", depth: 2 }, exec);
        const cliSearch = await tool.execute(
          { action: "search", path: "src", language: "ts", pattern: "new Registry()" },
          exec,
        );

        expect(napiFile.text).toBe(cliFile.text);
        expect(napiFile.count).toBe(cliFile.count);
        expect(napiMap.text).toBe(cliMap.text);
        expect(napiMap.count).toBe(cliMap.count);
        expect(napiSearch.text).toBe(cliSearch.text);
        expect(napiSearch.count).toBe(cliSearch.count);
      } finally {
        if (prevBackend === undefined) delete process.env.DSH_CODE_STRUCTURE_BACKEND;
        else process.env.DSH_CODE_STRUCTURE_BACKEND = prevBackend;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
