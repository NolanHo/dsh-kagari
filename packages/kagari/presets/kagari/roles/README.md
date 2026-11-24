# 角色正文（随包）

这 8 个目录是 `kagari-spawn` 的角色载体。`source: <role>` 是目录源，`roles.js` 读其中的 `PERSONA.md`；`consult` 不在这里，它的 prompt 内联在 `agent.cordis.yml`。

## 来源

全部取自 `nolanho-harness` 在提交 `94df84c` 处的同名文件，**只保留正文**——YAML frontmatter 被剥掉（`roles.js` 运行时本来就会剥，留着只会让 `models:` / `dsh_models:` / `tools:` 这些属于 pi / codex 的字段看起来像是 kagari 的配置）。

**这些文件是提示词正文，不是仓库文档**：已加进 `.oxfmtrc.json` 的 `ignorePatterns`，`oxfmt` 不得重排它们。`oxfmt` 会给列表插空行、把表格重新对齐，那会改变模型的输入——第一版就因此与来源产生了 6 处差异。文件内容 = 源文件 body（剥 frontmatter 后 trim）+ 一个结尾换行；运行时也按 `trim()` 读取，所以渲染结果与源正文逐字一致。

| 目录                     | 来源（harness 相对路径）                   | 正文 sha256                                                        | 字节 |
| ------------------------ | ------------------------------------------ | ------------------------------------------------------------------ | ---- |
| `researcher/`            | subagents/researcher/PERSONA.md            | `0b0e8e07b014789818aa631b83f018c2aa6df48d0b84ddbf400ec41077b63367` | 2866 |
| `scout/`                 | subagents/scout/PERSONA.md                 | `ed68a60f8a86713d5389e98630529be202b5aa4e78c6922fc413d8f0cddf8b9c` | 1913 |
| `tdd-tester/`            | subagents/tdd-tester/PERSONA.md            | `71b77a526542552c602cfd7906f15c57375b003a5e7a2c8f525d46484c78b777` | 1851 |
| `implementer/`           | subagents/implementer/PERSONA.md           | `1c99ee61e94f4edd7448bd16bb526751c404d5a86871e66f46a75ece928b0245` | 2173 |
| `reviewer/`              | subagents/reviewer/PERSONA.md              | `d5ee33d609fe86efbbc8e71ce2b971b11ec20f31de5d2aef9250f81ac1dbca50` | 1462 |
| `code-quality-reviewer/` | subagents/code-quality-reviewer/PERSONA.md | `6b33d3c785414bf6c0c79cc1097f1ad8a3c65196089d2c812786b1049a46fd07` | 2088 |
| `lark/`                  | subagents/lark/PERSONA.md                  | `7d921fc46a09ae0810576a1899a1548f9fd822b675ac678127766d23fac66411` | 2803 |
| `roundtable/`            | skills/collective-intel/SKILL.md           | `155402df0ec3e4e33a23d08fdf337d6377024e9cf39357294f69fb2cff3bb62d` | 5450 |

## 谁维护

从搬进本包那一刻起，**这里就是正文的唯一 home**——DSH 不再从兄弟仓库读角色。分叉是预期的：改了这里不需要、也不应该回头同步 `nolanho-harness`；那边的同名文件只服务 codex / pi 侧。

## 验证方式

```sh
# 正文必须与上表哈希一致（本机有 harness checkout 时）
awk 'BEGIN{c=0} /^---$/{c++; next} c>=2' /root/code/nolanho-harness/subagents/researcher/PERSONA.md | sha256sum
# 无兄弟 checkout 时仍能加载全部角色
node --test packages/kagari/tests/preset.test.mjs
```

`packages/kagari/tests/preset.test.mjs` 覆盖：9 个角色全部可加载、每个 prompt 非空、目录源指向包内、`KAGARI_ROLES_ROOT` 仍可整体改指（fork 用）。
