# 角色正文（随包）

这 9 个目录是 `kagari-spawn` 的角色载体（`researcher` / `scout` / `tdd-tester` / `implementer` / `reviewer` / `consult` / `code-quality-reviewer` / `roundtable` / `coordinator`）。`source: <role>` 是目录源，`packages/kagari/src/plugins/spawn/roles.ts`（编译产物落在 `lib/`）读其中的 `PERSONA.md`。

## 来源

最初迁移自提交 `94df84c` 的历史角色模板，**只保留正文**——YAML frontmatter 已剥掉（`roles.ts` 运行时本来就会剥，留着只会让其他运行时的字段看起来像是 kagari 的配置）。历史来源版权声明保留在仓库根目录 `NOTICE`。

**这些文件是提示词正文，不是仓库文档**：已加进 `.oxfmtrc.json` 的 `ignorePatterns`，`oxfmt` 不得重排它们。`oxfmt` 会给列表插空行、把表格重新对齐，那会改变模型的输入——第一版就因此与来源产生了 6 处差异。文件内容 = 源文件 body（剥 frontmatter 后 trim）+ 一个结尾换行；运行时也按 `trim()` 读取，所以渲染结果与源正文逐字一致。

| 目录                     | 来源（harness 相对路径）                   | 正文 sha256                                                        | 字节 |
| ------------------------ | ------------------------------------------ | ------------------------------------------------------------------ | ---- |
| `researcher/`            | subagents/researcher/PERSONA.md            | `0b0e8e07b014789818aa631b83f018c2aa6df48d0b84ddbf400ec41077b63367` | 2866 |
| `scout/`                 | subagents/scout/PERSONA.md                 | `ed68a60f8a86713d5389e98630529be202b5aa4e78c6922fc413d8f0cddf8b9c` | 1913 |
| `tdd-tester/`            | subagents/tdd-tester/PERSONA.md            | `71b77a526542552c602cfd7906f15c57375b003a5e7a2c8f525d46484c78b777` | 1851 |
| `implementer/`           | subagents/implementer/PERSONA.md           | `1c99ee61e94f4edd7448bd16bb526751c404d5a86871e66f46a75ece928b0245` | 2173 |
| `reviewer/`              | subagents/reviewer/PERSONA.md              | `d5ee33d609fe86efbbc8e71ce2b971b11ec20f31de5d2aef9250f81ac1dbca50` | 1462 |
| `code-quality-reviewer/` | subagents/code-quality-reviewer/PERSONA.md | `6b33d3c785414bf6c0c79cc1097f1ad8a3c65196089d2c812786b1049a46fd07` | 2088 |
| `roundtable/`            | skills/collective-intel/SKILL.md           | `155402df0ec3e4e33a23d08fdf337d6377024e9cf39357294f69fb2cff3bb62d` | 5450 |
| `consult/`               | 本仓库新增（只读专家顾问）                 | —                                                                  | —    |
| `coordinator/`           | 本仓库新增（L1 工作流协调者）              | —                                                                  | —    |

## 谁维护

从搬进本包那一刻起，**这里就是正文的唯一 home**——DSH 不再从外部兄弟仓库读角色，也不再与外部仓库同步。

## 验证方式

```sh
# 无外部兄弟 checkout 时仍能加载全部角色
node --test packages/kagari/tests/preset.test.mjs
```

`packages/kagari/tests/preset.test.mjs` 覆盖：9 个角色全部可加载、每个 prompt 非空、目录源指向包内、`KAGARI_ROLES_ROOT` 仍可整体改指（fork 用）。
