# Upstream sync — 2026-12-13

自动/手动从 `deepseek-harness`(dsh) 与 `codex` 移植的机制。**只移植机制，不移植架构**，
选取标准三条（全部满足才做）：

1. 修的是 code-agent **已存在的缺陷或真实体验缺口**（能指出当前代码错在哪）；
2. **不引入运行时依赖**，不需要服务/数据库/新协议；
3. 能用**本地单测**闭环（不需要真实模型、设备或外网）。

本轮移植 2 项（各带 upstream 提交号），另把上一轮 `upstream-sync-2026-12-11.md`
"留给下一轮"里的 4 个 code-agent 自身缺陷一并修掉（第 3 项）。全部先写失败测试。

本轮三项有一个共同点：**工具把"我没看见"当成"不存在"说给模型听，或者把模型给的
参数直接当可信输入用**。前者让 agent 得出错误结论并停止查找，后者能一次调用毁掉文件。

---

## 1. `search_files`：`find -name` 换成 `rg --files --glob`（dsh `e0f20088d8` `feat: bash-backed glob/grep discovery tools`，`packages/fs/tool-fs-search/src/glob.ts`）

**缺陷**（`vs-core/node-runtime/nodeSearchService.ts`，改动前）：

```ts
const proc = spawnSync('find', [folder, '-name', pattern, '-type', 'f']);
```

`find -name` 是拿 **basename** 去匹配 shell glob：它没有 `**`，也**永远不匹配 pattern
里的 `/`**。于是工具自己 description 里推荐的两个写法**恒定返回 0 条**：

```
pattern "**/*.ts"           -> 0 result(s) []
pattern "src/**/test_*.py"  -> 0 result(s) []
pattern "**/*.yml"          -> 0 result(s) []      # .github/ 是隐藏目录，find 也看不到
pattern "*.ts"              -> 2 result(s) [ 'src/nested/b.ts', 'src/a.ts' ]
```

（上面是本机实测输出，目录里确实存在 `src/a.ts`、`src/nested/b.ts`、
`src/nested/test_widget.py`、`.github/workflows/ci.yml`。）

`search_files` 于是回答 **"No files found matching pattern: \*\*/\*.ts"**。对编码 agent
这不是少显示一行，而是**错误结论**：它认定文件不存在，于是新建/重写一个已经存在的文件。
与上一轮修掉的 `search_text` 假阴性是同一类缺陷。

同一段命令还有三个问题：

| 问题 | 旧行为 | 现在 |
|------|--------|------|
| 退出码被完全忽略 | `find` 在某个目录不可读时非零退出，但已打印的路径仍然有效——被当成"没有文件" | 复用 `classifyTextSearchRun`：退出 2 且有结果 = **部分结果保留 + 标记不完整**；退出 2 且无结果 = `SEARCH_FAILED` |
| 缺 `find` 二进制 | 抛裸 ENOENT 文本 | `SEARCH_NO_RIPGREP` + 安装提示 |
| `max_results` 截断 | "Found 100 file(s)" 读起来像完整答案 | 追加 `truncationNote`：只显示前 N 条 |

**实现**（`vs-core/workbench/services/search/common/ripgrepRun.ts` 新增两个纯函数）：

- `buildFileSearchArgs({ pattern, explicitPath })` — `--no-config --files --hidden
  --no-require-git [--no-ignore] --glob=<pattern>`，**不传路径参数**。
- `parseFileSearchOutput(stdout, maxResults)` — 一行一个路径、去空行、去 `\r`、按**总数**裁剪。

三个关键取舍（都写进了代码注释）：

1. **不传路径参数，改用 `cwd`**。ripgrep 的 `--glob` 是拿它**打印出来的路径**去匹配的：
   搜索根是绝对路径时，`src/**/*.py` 这种相对 pattern 永远匹配不上（只有 `**/…` 能用）。
   把 `cwd` 设成搜索根、不传路径，ripgrep 打印根相对路径，两种写法都能匹配；service 再把
   结果 `path.resolve(folder, p)` 回绝对路径，`read_file` 可以直接用。
2. **`--hidden` 但保留 ignore 规则**。仓库里值得找的目录是隐藏的（`.github/`、`.agents/`），
   所以开 `--hidden`；但 `node_modules/` 不能淹没结果，所以**不**开 `--no-ignore`。
   `--no-require-git` 让 `.gitignore` 在没有 `.git` 的目录里也生效（否则同一份 ignore 规则
   会随"是不是 git 仓库"静默改变行为）。
3. **显式 `path` 才开 `--no-ignore`**。模型点名 `node_modules/react` 却得到"没有文件"，
   是同一个假阴性；默认根保持 ignore 规则。

**验证**：`tests/file-search-glob.test.ts`（44 项）：

- argv 矩阵（`--files` / `--glob=` 逐字 / `--hidden` / `--no-require-git` / 默认无
  `--no-ignore` / 显式 path 有 `--no-ignore` / 无路径参数 / 无 shell 拆分）；
- 解析矩阵（空行、顺序、总数裁剪、`limitHit`、空输出、CRLF）；
- 分类矩阵（0/1/2+有结果/2+无结果/ENOENT）；
- 工具层（部分结果仍是 success 且带 note；截断有 note；空结果保持原样；失败透出原因）；
- **真实 rg**（本机 14.1.0，无 rg 时打印 SKIP）：`**/*.ts` 找到嵌套文件、
  `src/**/test_*.py` 命中、`.github/` 可搜、`node_modules/` 不出现、显式 path 可搜、
  `max_results` 是总数、缺 rg 抛 `SEARCH_NO_RIPGREP`。

**旧实现下的失败证据**（用改动前的 `fileSearch` 跑同一批目录）：

```
pattern "**/*.ts"           -> 0 result(s) []          # 应为 2
pattern "src/**/test_*.py"  -> 0 result(s) []          # 应为 1
pattern "**/*.yml"          -> 0 result(s) []          # 应为 1
```

---

## 2. 管道 stdin 作为 prompt 上下文（codex `48056df0e4` `Append piped stdin to explicit prompts in exec resume and exec fork`）

**缺陷**：code-agent 从不读 stdin，prompt 只来自 argv。于是

```bash
git diff | code-agent "review this diff"      # diff 被丢掉，agent 凭空 review
echo "summarise this" | code-agent --batch    # [BATCH] no task provided; exit 2
code-agent -                                  # 模型收到的任务是字符串 "-"
```

第一条把"review 这个 diff"变成"猜一个 diff"；第二条在 prompt 明明就在 stdin 上的情况下
直接失败（实测：`echo "summarise this diff" | code-agent --batch` → exit 2）。这是 CI/cron
最常见的形状：作业把 diff / 日志 / 报告管道喂给 agent 再问一个问题。

**实现**（新增 `vs-core/node-runtime/cliPrompt.ts`，纯函数）：

- `promptWithStdinContext(prompt, stdinText)` — `prompt\n\n<stdin>\n…\n</stdin>`，
  末尾换行不重复。块带标签，模型能区分"用户的指令"和"管道里的载荷"。
- `resolvePromptWithStdin({ prompt, stdinText, allowStdinAsPrompt })` — codex 的四条规则：
  - 显式 prompt + 非空管道 → **追加** `<stdin>` 块；
  - 显式 prompt + 空/无管道 → prompt 原样；
  - `-` → stdin 就是整个 prompt（空 stdin 是**错误**，不是静默跑空任务）；
  - 无 prompt + 管道 → 只有 `allowStdinAsPrompt`（batch）才把 stdin 当 prompt；
    REPL 不设这个开关，因为 REPL 自己按行读 stdin，在这里消费掉会吞掉用户后面的输入。
- `main.ts`：`readPipedStdin()` 只在"这次运行确实消费 prompt"时读（有 argv prompt 或
  `--batch`），`--parallel "a" "b"` 不动（把同一份载荷追加到每个任务上是重复）。
- **REPL 注入改为直接 `dispatchInput(prompt)`**，不再 `rl.write(task + '\n')`：
  带 `<stdin>` 块的 prompt 是多行的，而 readline 每个换行发一个 `line` 事件——块会被拆成
  N 个任务。collector 的"管道一行一个输入"规则对人是对的，但已解析的 prompt 本来就是一个
  逻辑输入。

**验证**：`tests/cli-stdin-prompt.test.ts`（31 项）：块格式（含末尾换行、多行）、追加、
空白 stdin 不算上下文、TTY 不动、`-` 的三种情形（有内容/空白/无管道）、batch 无 prompt
时 stdin 即 prompt、REPL 模式不消费 stdin、显式 prompt 永远优先。

**端到端实测**（本机，真实 provider）：

```
$ echo "hello from a pipe" | code-agent "summarise the piped text"
[PROMPT] read 18 byte(s) from stdin and appended them as a <stdin> block
… 模型回答：The piped input contained exactly one line — `hello from a pipe` …
（任务结束后进程正常退出，不挂住）
```

---

## 3. 文件工具的参数与行号契约（code-agent 自身缺陷，上一轮"留给下一轮"）

没有 upstream 对照提交——这四条是上一轮 `upstream-sync-2026-12-11.md` 明确留给下一轮的
自身缺陷，本轮在移植搜索修复时一并做掉。新增纯模块
`src/vs/workbench/contrib/agent/common/tools/fileToolContracts.ts`。

| 缺陷 | 旧行为（本机实测） | 现在 |
|------|--------------------|------|
| `edit_file` 的 `old_string: ""` + `replace_all: true` | `text.split('')` 是字符数组，`occurrences = text.length`，`split('').join(new)` 在**每个字符之间**插入 new_string：`"const a = 1;\n"` → `"cXoXnXsXtX XaX X=X X1X;X\n"`，**整个文件被毁** | 空 `old_string` 直接拒绝，并说明"用 write_file 替换整个文件" |
| `edit_file` 缺 `new_string` | `text.substring(0, idx) + undefined + …` 把字面量 `undefined` 写进文件：`"const a = 1;\n"` → `"undefined\n"` | 缺 `new_string` 直接拒绝（`""` 仍然允许 = 删除） |
| `read_file` 行数 | 以 `\n` 结尾的文件多算一行：3 行文件报 `4 lines total, showing 1-4` | 3 行就是 3 行（末尾空元素不是一行） |
| `read_file` 越界 offset | `offset: 5000` 返回空页 + `showing 5000-4` 这种无意义表头 | 返回空页 + 明确说明 `offset 5000 is past the end of the file (3 line(s))` |
| `write_file` 缺 `content` | 裸 Node 类型错误 `The first argument must be of type string…` | 明确说 `write_file needs "content"` |

**实现**：

- `selectFileLines(text, offset, limit)` — 行切分（末尾换行不多算）、1-based offset 钳制、
  `limit 0` = 不限、越界/空文件给出 `note`。
- `validateEditArgs(args)` / `validateWriteArgs(args)` — 在**碰文件之前**校验：
  `old_string` 必须是非空字符串（纯空白允许，替换一段空格是真实编辑）、`new_string` 必须是
  字符串（`""` 允许）、`replace_all` 只认布尔 `true`（`"yes"` 这种真值不能把单次替换变成全局）。
- 三个工具改为先校验再执行；`read_file` 用 `selectFileLines` 的表头/note。

**验证**：`tests/file-tool-contracts.test.ts`（59 项）：行选择矩阵（末尾换行、无末尾换行、
空文件、offset/limit、越界、0/负数 offset、limit 0、limit 越界）、参数校验矩阵、
以及**真实临时文件**上的工具层断言——空 `old_string` 调用失败且文件**逐字节不变**、
缺 `new_string` 不写入 `undefined`、正常编辑仍然生效且仍产出 diff、缺 `content` 不创建文件、
空 `content` 截断文件。

**旧实现下的失败证据**（用改动前的三个工具跑同一批临时文件）：

```
read 3-line file header: File: …/three.txt (4 lines total, showing 1-4)
read offset=5000: "File: …/three.txt (4 lines total, showing 5000-4)\n"
edit empty old_string success= true file now: "cXoXnXsXtX XaX X=X X1X;X\nXcXoXnXsXtX XbX X=X X2X;X\n"
edit missing new_string success= true file now: "undefined\n"
write missing content success= false error: Failed to write file …: The first argument must be of type string …
```

---

## 未移植（本轮明确放弃）

| 项 | 原因 |
|----|------|
| dsh `ebc989b996` / `ea5a7f8701`（Device Hub 登录与设备在线状态） | 需要设备注册表 + 浏览器会话服务，本地单进程 CLI 没有这个信任边界。 |
| dsh `8ec577d982` / `b4d79b15ec` / `351939f960` / `6bf4cb63ff` / `424015b54d` 等 exec-host 多主机系列 | 整套"模型可切换执行主机"的架构（host 视图、路径命名、批量 RPC），code-agent 只有一个本机。 |
| dsh `fbbbfcd0c2`（session projection 逐键 meta/error） | 依赖 dsh 的 projection 存储层；code-agent 的会话是整份 JSON。 |
| dsh `e45d189d60` / `ad067228e4` / `c069eeb2f1`（把多次 exec-host 读合并成一次 RPC） | 纯远程执行性能优化，本机没有 RPC 往返。 |
| codex `24231465b3`（additional context 放在 `AGENTS.md` 之前） | 依赖 codex 的 world-state section 架构；code-agent 的额外上下文是请求级拼接，没有可排序的 section 层。 |
| codex `c673918d11`（重建模型上下文时裁掉 tool completion 载荷） | 针对 rollout 的 completion 事件；code-agent 的会话里只有消息，没有可裁的聚合输出字段。 |
| codex `2cfd9a8b07`（客户端断开时取消一次性模糊文件搜索） | 机制本身对（搜索要能被取消），但 code-agent 的 `search_text`/`search_files` 是 `spawnSync`，取消需要先改成异步 spawn + AbortSignal 贯穿，属独立一轮。 |
| codex `9b04ebb905`（auto-compaction 后第一个请求带上排队的 steer） | code-agent 在每轮循环**开头**排空 `/btw` 队列，窗口比 codex 窄；要证明"压缩期间到达的 hint 会丢"需要先有可复现的时序证据，本轮没有，不猜。 |
| dsh `apply_patch` | 见 `docs/deepseek-harness-borrowings.md`：整套补丁解析/预检/回滚层，是新增工具而非修缺陷。 |

## 留给下一轮

| 项 | 说明 |
|----|------|
| 搜索的取消 | `search_text` / `search_files` 仍是同步 `spawnSync`（15 s 预算），`/cancel` 打断不了。改成异步 spawn + `AbortSignal` 是 codex `2cfd9a8b07` 的机制，但要贯穿 `ISearchService` 接口。 |
| `read_file` 的 CRLF | 行数已经正确，但 Windows 文件的行尾 `\r` 仍原样显示。要不要归一化需要先定契约（显示 vs 逐字）。 |
| `--parallel` 与管道 stdin | 多任务并行时 stdin 被忽略（追加到每个任务上是重复）。要么拒绝并说明，要么只追加到第一个。 |
| dsh 的 `apply_patch` | 同上，仍是"新增工具"而非修缺陷。 |

---

## 交付清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `vs-core/workbench/services/search/common/ripgrepRun.ts` | 改 | `buildFileSearchArgs` + `parseFileSearchOutput`（`rg --files` 机制） |
| `vs-core/workbench/services/search/common/search.ts` | 改 | `IFileQuery.explicitPath` |
| `vs-core/node-runtime/nodeSearchService.ts` | 改 | `fileSearch` 改用 rg（cwd=搜索根、部分结果、缺 rg 分类、根不存在报错） |
| `src/vs/workbench/contrib/agent/common/tools/searchFiles.ts` | 改 | 部分/截断提示、带类型失败、空 pattern 校验 |
| `vs-core/node-runtime/cliPrompt.ts` | 新增 | 管道 stdin → prompt 解析（纯函数） |
| `vs-core/node-runtime/main.ts` | 改 | `readPipedStdin`、prompt 解析接入、REPL 直接 dispatch |
| `src/vs/workbench/contrib/agent/common/tools/fileToolContracts.ts` | 新增 | 行选择 + 参数校验（纯函数） |
| `src/vs/workbench/contrib/agent/common/tools/readFile.ts` | 改 | 行数/越界契约 |
| `src/vs/workbench/contrib/agent/common/tools/editFile.ts` | 改 | 空 `old_string` / 缺 `new_string` 拒绝 |
| `src/vs/workbench/contrib/agent/common/tools/writeFile.ts` | 改 | 缺 `content` 明确报错 |
| `tests/file-search-glob.test.ts` | 新增 | 44 项（含真实 rg） |
| `tests/cli-stdin-prompt.test.ts` | 新增 | 31 项 |
| `tests/file-tool-contracts.test.ts` | 新增 | 59 项（含真实临时文件） |
| `package.json` | 改 | `test:file-search` / `test:cli-stdin` / `test:file-tools` 接入 `npm test` |
