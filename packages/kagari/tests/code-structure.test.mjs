import assert from "node:assert/strict";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, batchFileArgs } from "../lib/plugins/code-structure/index.js";
import { buildAstTree, formatFileOutline, langByAlias } from "../lib/plugins/lib/ast-outline.js";

const AST_GREP_PRESENT =
  existsSync("/root/.local/bin/ast-grep") || existsSync("/usr/local/bin/ast-grep");

function makeTool(cwd, config = {}) {
  let tool;
  apply(
    {
      workingDirectory: { ensure: async () => cwd },
      tools: {
        register(def) {
          tool = def;
          return () => {};
        },
      },
    },
    config,
  );
  return tool;
}

test("ast-outline builds true AST parent-child nesting from byteOffset containment", () => {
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
  assert.equal(tree.length, 2);
  assert.equal(tree[0].signature, "class Outer");
  assert.equal(tree[0].children.length, 1);
  assert.equal(tree[0].children[0].signature, "def m(self) -> int");
  assert.equal(tree[0].children[0].children.length, 1);
  assert.equal(tree[0].children[0].children[0].signature, "def inner()");
  assert.equal(tree[1].signature, "def top() -> None");

  const rendered = formatFileOutline("a.py", "py", tree, 50);
  assert.match(rendered.text, /L1-9\s+class\s+class Outer/);
  assert.match(rendered.text, /  L2-4\s+fn\s+def m\(self\) -> int/);
  assert.match(rendered.text, /    L3\s+fn\s+def inner\(\)/);
  assert.equal(langByAlias("python")?.astGrepLang, "Python");
});

test("code_structure degrades clearly when ast-grep binary is missing and validates args", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kagari-cs-miss-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export function hello() { return 1; }\n");
    const tool = makeTool(dir, { binary: "/nonexistent/ast-grep-missing" });
    assert.equal(tool.isConcurrencySafe(), true);
    await assert.rejects(
      () => tool.execute({ action: "outline", path: "a.ts" }, { agent: { id: "a1" } }),
      /ast-grep.*not found/i,
    );
    await assert.rejects(
      () => tool.execute({ action: "search", path: "a.ts" }, { agent: { id: "a1" } }),
      /exactly one of "pattern" or "node_kind"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "code_structure outlines Python (with return annotations & docstring trap), TS, Rust, and directory Repo Map",
  { skip: !AST_GREP_PRESENT },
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
      assert.doesNotMatch(pyOut.text, /FakeInDocstring/);
      assert.match(pyOut.text, /class RealService/);
      assert.match(pyOut.text, /  L7-10\s+fn\s+def compute\(self, x: int\) -> int/);
      assert.match(pyOut.text, /    L8-9\s+fn\s+def helper\(y: int\) -> int/);
      assert.match(pyOut.text, /def top_level\(name: str\) -> str/);

      // 2. Directory Repo Map spans TS, Python, Rust.
      const mapOut = await tool.execute({ action: "outline", path: "src", depth: 2 }, exec);
      assert.match(mapOut.text, /Repo map: src/);
      assert.match(mapOut.text, /src\/index\.ts/);
      assert.match(mapOut.text, /src\/sample\.py/);
      assert.match(mapOut.text, /src\/lib\.rs/);

      // 3. Read-only AST search by node_kind and by pattern + zero-hit recovery guidance.
      const kindSearch = await tool.execute(
        { action: "search", path: "src/sample.py", node_kind: "function_definition" },
        exec,
      );
      assert.equal(kindSearch.count, 3);
      assert.match(kindSearch.text, /apply_patch/);

      const patSearch = await tool.execute(
        { action: "search", path: "src", language: "ts", pattern: "new Store()" },
        exec,
      );
      assert.equal(patSearch.count, 1);
      assert.match(patSearch.text, /src\/index\.ts:5/);

      const zeroHit = await tool.execute(
        { action: "search", path: "src", language: "py", pattern: "nonexistent_call($$$A)" },
        exec,
      );
      assert.equal(zeroHit.count, 0);
      assert.match(zeroHit.text, /Verify before concluding absent/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "code_structure captures TS/TSX exported arrow functions and honors .gitignore in git repos",
  { skip: !AST_GREP_PRESENT },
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
      assert.match(tsxOut.text, /export const Button = \(\{ label \}: \{ label: string \}\) =>/);
      assert.match(tsxOut.text, /const helper = function \(n: number\): number/);
      assert.doesNotMatch(tsxOut.text, /localCb/);

      const repoMap = await tool.execute({ action: "outline", path: ".", depth: 2 }, exec);
      assert.match(repoMap.text, /src\/Button\.tsx/);
      assert.doesNotMatch(repoMap.text, /generated\/noise\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("batchFileArgs keeps batches under the argv budget and always emits at least one file per batch", () => {
  assert.deepEqual(batchFileArgs([]), []);
  const batches = batchFileArgs(["a.ts", "b.ts", "c.ts", "d.ts"], 16);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches, [
    ["a.ts", "b.ts"],
    ["c.ts", "d.ts"],
  ]);
  const singleLong = batchFileArgs(["very/long/path/that/exceeds/budget.ts"], 10);
  assert.deepEqual(singleLong, [["very/long/path/that/exceeds/budget.ts"]]);
});

test("code_structure passes cwd-relative paths, parallelizes per-language scans, and excludes git-deleted files", async () => {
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
        "const files = args.slice(4);",
        `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ files }) + "\\n");`,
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
    assert.match(out.text, /src\/keep\.ts/);
    assert.match(out.text, /src\/helper\.py/);
    assert.doesNotMatch(out.text, /src\/gone\.ts/);

    const invocations = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 2, "one scan per language (ts + py)");
    const allPassedFiles = invocations.flatMap((entry) => entry.files);
    assert.ok(allPassedFiles.includes("src/keep.ts"));
    assert.ok(allPassedFiles.includes("src/helper.py"));
    assert.ok(!allPassedFiles.includes("src/gone.ts"), "deleted tracked file must be excluded");
    for (const fileArg of allPassedFiles) {
      assert.ok(!fileArg.startsWith("/"), `expected cwd-relative path, got ${fileArg}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
