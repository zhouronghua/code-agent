# Upstream sync — 2026-12-11

自动/手动从 `deepseek-harness`(dsh) 与 `codex` 移植的机制。**只移植机制，不移植架构**，
选取标准三条（全部满足才做）：

1. 修的是 code-agent **已存在的缺陷或真实体验缺口**（能指出当前代码错在哪）；
2. **不引入运行时依赖**，不需要服务/数据库/新协议；
3. 能用**本地单测**闭环（不需要真实模型、设备或外网）。

本轮移植 2 项（都带"先写失败测试"的证据），另有 1 项在同一函数里发现并顺手修掉的
code-agent 自身缺陷（不是 upstream 特性）。每条都记了 upstream 提交号。

本轮的两个缺陷有一个共同点：**工具把"我没看见"当成"不存在"说给模型听**。
一次假阴性会让 agent 得出错误结论并停止查找，比报错贵得多。

---

## 1. `search_text`：ripgrep 非零退出不再等于"无匹配"（dsh `5f3dc8397e` `fix(tool-fs-search): keep results when ripgrep exits 2 for some paths`）

**缺陷**（`vs-core/node-runtime/nodeSearchService.ts`，改动前）：

```ts
try {
    const output = execSync(`rg --no-heading -n "${pattern}" "${folder}" --max-count ${maxResults}`)…
    …parse…
    return { results: [...fileMap.values()] };
} catch {
    return { results: [] };            // ← 每一类失败都变成"空结果"
}
```

ripgrep 的退出码是有语义的：`0` 有匹配、`1` 无匹配、`2` **部分路径出错但已经打印出的
匹配仍然有效**。上面这个 `catch` 把退出码 2 连同它已经找到的匹配一起丢掉，
`search_text` 于是回答 **"No matches found for pattern: …"**。同一个分支还吞掉了：

- **没有安装 `rg`**（`ENOENT`）——机器上完全无法搜索，却报"没有匹配"；
- 超时（`SIGTERM`）与 stdout 超过 maxBuffer；
- glob/正则在 rg 侧被拒绝（此时错误信息本来是唯一能修好的线索）。

对一个编码 agent，这不是少显示一行，而是**错误结论**：它会认定符号不存在、于是改写
而不是复用，或者直接告诉用户"代码里没有"。dsh 的修法正是把退出码 2 变成
"结果保留 + 标记不完整"。

**实现**（新增 `vs-core/workbench/services/search/common/ripgrepRun.ts`，纯函数）：

- `classifyTextSearchRun(run, found)` — 退出码 → `{ error?, incomplete? }`：
  - `0` / `1`：完整（1 = 完整且为空）；
  - `2` 且有结果：**结果保留**，stderr 作为 `incomplete`（部分搜索）；
  - `2` 且无结果：`SEARCH_FAILED`（空页绝不能读成"完整搜索了但不存在"）；
  - stderr 命中 `regex parse error` / `error parsing glob`：`SEARCH_INVALID_PATTERN`，
    **即使别的文件有命中也不保留**（正则错了，结果不可信）；
  - 其它退出码、`status === null`（超时/被 kill）、stdout 溢出：`SEARCH_FAILED`
    （带 15 s 超时、16 MiB 上限的具体原因）；
  - `ENOENT`：`SEARCH_NO_RIPGREP` + **安装提示**（`RIPGREP_MISSING_HINT`）。
- `parseTextSearchOutput(stdout, maxResults)` — 分组、行号、**总条数**上限。
- `partialSearchNote` / `appendPartialNote` — 给模型的 `<note>` **放在结果末尾**：
  `agentResultRetention` 只保留头+尾，放开头在最需要它的时候会被裁掉。
- `ISearchComplete.incomplete` 是新增字段，`searchText.ts` 据此在输出末尾追加
  "Incomplete result …"，并把带类型的失败变成 `success: false`。

**顺带修掉的三个 code-agent 自身缺陷**（同一段命令，都有单测）：

| 缺陷 | 旧行为 | 现在 |
|------|--------|------|
| pattern 被塞进 **shell 字符串**，只转义了 `"` | `` search_text(`hi`) `` 会先被 `/bin/sh` 执行命令替换，rg 收到空 pattern → 匹配所有行 | `spawnSync('rg', argv)`，无 shell 层；pattern 逐字传入（并把 `--no-config` 前置，见下） |
| `--max-count N` 是 rg 的**每文件**上限 | `max_results: 4` 在 3 个文件里返回 7 条 | 解析后按总数裁剪，`limitHit` 透出 |
| `isCaseSensitive` / `isWordMatch` 写在 query 上但从未传到 rg | 两个字段是"死参数"，读起来像生效了 | 从工具侧移除（行为不变：rg 默认大小写敏感）；`buildTextSearchArgs` 仍正确实现它们 |

**额外一处**：`--no-config`（dsh 同款）。rg 会先读 `RIPGREP_CONFIG_PATH` / `rg.conf`，
其中可以注入 `--pre`（对每个文件执行任意预处理器）。搜索后端必须是确定的。

**另一处假阴性**：被 `max_results` 截断的一页原本读起来像完整答案
（"Found 50 match(es)"），现在追加 `truncationNote(maxResults)`：明确"只显示前 N 条，
调大 max_results 或用 path/glob 收窄"。

**验证**：`tests/search-partial.test.ts`（75 项）：

- argv 矩阵（pattern 带 `` ` `` / `$( )` / 引号仍是**单个** argv 元素；无 `--max-count`；
  glob 各自成参；大小写/整词开关）；
- 解析矩阵（分组、行号、路径里带冒号、总条数上限、空输出）；
- 分类矩阵（0/1/2+有结果/2+无结果/正则被拒/glob 被拒/未知退出码/超时/ENOENT/ENOBUFS）；
- 工具层（部分结果仍是 success 且带 note；空结果保持原样；缺 rg / 正则被拒是 failure；截断有 note）；
- **真实 rg**（本机 14.1.0，无 rg 时打印 SKIP）：带反引号的 pattern 只命中 1 行
  （旧实现会命中 2 个文件）、不可读路径与可读路径并存时保留匹配并标记不完整、
  `max_results` 是总数、指定不存在的 rg 路径抛 `SEARCH_NO_RIPGREP`。

**旧实现下的失败证据**（把 `nodeSearchService.ts` 换回改动前版本跑同一套测试）：

```
FAIL: backticks in the pattern match literally (expected 1, got 2)
FAIL: exactly one line matches (expected 1, got 3)
FAIL: the result is marked incomplete
FAIL: the diagnostics name what could not be searched
FAIL: max_results: 4 returns 4 matches in total (expected 4, got 7)
FAIL: a capped page reports limitHit (expected true, got undefined)
FAIL: a missing rg binary throws SEARCH_NO_RIPGREP instead of returning an empty result
TESTS FAILED: 64 passed, 7 failed
```

---

## 2. 一次性命令按**进程组**终止，并升级到 SIGKILL（codex `142cc38efc` `Clean up local stdio MCP descendants on Unix`）

**缺陷**（`vs-core/node-runtime/nodeTerminalService.ts`，改动前）：

```ts
sendText(text) { proc = spawn('sh', ['-c', cmd], { cwd, stdio: ['pipe','pipe','pipe'] }); … }
dispose()      { proc?.kill(); … }        // ← 只 SIGTERM 那个 sh -c 包装进程
```

`run_terminal` 在超时、`/cancel`、以及正常返回时都会 `instance.dispose()`；`poll` 每次
单次尝试超时也会。`proc.kill()` 杀的是 `sh` 包装进程，**不是命令本身**：

- 管道 / 后台任务 / 子 shell 的命令，真正的进程是 `sh` 的子进程；
- 构建命令的编译器子进程（`ninja` → `cc1plus`）全部存活；
- 于是 `run_terminal` 已经回答 `[Command timed out after 30000ms]`，工作却还在继续：
  泄漏的编译器吃满 CPU、继续往工作区写文件、占着端口和锁，**下一条命令**反而踩到
  半成品构建或 `EADDRINUSE`；
- `poll` 把它放大：每次超时的检查都再留下一个活着的进程。

codex 的机制是"向进程组发信号 + 宽限期 + 升级 SIGKILL"（它用在 MCP stdio 启动器上）。
这里把同一机制用在一次性命令上——那才是 code-agent 唯一 spawn 的地方。

**实现**：

- `spawn(..., { detached: true })`（POSIX）→ 子进程成为**新进程组的组长**，
  组 id = pid，于是 `process.kill(-pid, …)` 覆盖整个命令树。stdio 本来就是 pipe，
  脱离会话/终端不改变任何观察行为。
- `dispose()`：`SIGTERM` 到组 → 宽限期（`DEFAULT_KILL_GRACE_MS = 2000`，构造参数可覆盖）
  → 组里还活着就 `SIGKILL`。**忽略 SIGTERM 的后代**（`trap "" TERM` 的守护式命令、
  某些测试脚本）也在宽限期后结束。
- 升级定时器 `unref()`，绝不因为"还要 2 秒后补一刀"而让 CLI 挂住（与
  `upstream-sync-2026-11-30.md` 第 4 项的排空退出策略一致）。
- **组长退出不等于组空了**：`exit` 只清除"组已消失"（`kill(-pid, 0)` → ESRCH）时的
  升级定时器；后台孙进程仍会被补刀。
- **CLI 退出时排空**：`detached` 让子进程进入**自己的会话**，也就收不到终端发给 CLI
  前台组的 SIGINT——Ctrl-C 会"取消"CLI 却留下命令。因此仍在运行的命令登记在模块级
  `LIVE_COMMANDS` 里，`process.once('exit')`（同步，覆盖 `process.exit(130)` 与批次模式）
  调用 `killTrackedCommandTrees()` 对整组 SIGKILL。
- 已退出的子进程不再被 signal（避免 pid 被回收后误杀），`dispose()` 幂等。
- Windows 没有这种进程组语义，退回 `child.kill()`。

**踩到的坑（已写进代码注释）**：`createTerminal()` 返回的是**对象字面量**，它上面的
`dispose()` 里 `this` 指向那个字面量、不是 service，于是 `this._killGraceMs` 是
`undefined` → `setTimeout(fn, undefined)` = **0 ms**，变成"没有宽限期，立刻 SIGKILL"。
测试（"SIGTERM alone does not stop a TERM-ignoring descendant"）第一次就是在这里失败的；
现在在 `createTerminal()` 开头把 `killGraceMs` 捕获成常量。

**验证**：`tests/terminal-tree-kill.test.ts`（18 项，全部只 spawn 本机 sh/sleep）：

| 用例 | 断言 |
|------|------|
| happy path | `echo` 正常退出、stdout 抓得到、重复 `dispose()` 不抛 |
| `dispose()` | 孙进程（`sh -c "sleep .7; echo leaked > m"; sleep 5`）不再写出 marker |
| TERM 免疫后代 | 120 ms（< 宽限期）仍活着 → 800 ms（> 宽限期）已被 SIGKILL；`alive()` 把僵尸（`/proc/pid/stat` 状态 `Z`）视为已死——僵尸不能运行、不能占端口 |
| `run_terminal` 超时 | 仍返回 `[Command timed out…]`，且超时命令的后代不再写 marker |
| `/cancel` | 返回 cancelled，且被取消命令的后代不再写 marker |
| CLI 退出（Ctrl-C 路径） | `killTrackedCommandTrees()` 后进程树消失，它排的 `marker` 不再出现（detached 后没有终端 SIGINT 兜底） |

**旧实现下的失败证据**（`git checkout` 换回改动前的 `nodeTerminalService.ts`）：

```
FAIL: the descendant did not survive dispose() — the process GROUP was signalled
FAIL: the descendant is gone after the SIGKILL escalation
FAIL: nothing the timed-out command spawned is still running
FAIL: nothing the cancelled command spawned is still running
TESTS FAILED: 10 passed, 4 failed
```

（happy path 两条在旧实现下同样通过，说明测试抓的是终止行为，不是"整个测试重写了"。）

---

## 未移植（本轮明确放弃）

| 项 | 原因 |
|----|------|
| dsh `7e2bfd9cf8` `fix(latest-reminder): fail an invalid timeZone with a coded HarnessError` | code-agent 的 `latest-reminder` 等价物（会话列表时间戳）直接用 `Date#toLocaleString()`，没有可配置 timeZone，也就没有"非法 tz"这个失败面。 |
| dsh `8204d48a7f` `fix(llm-pi-ai): retry a Gemini MALFORMED_RESPONSE stop by default` | 空回答在 code-agent 里**已经被**"empty answer is never accepted" 验证回合覆盖（`agent.ts`），再加重试是同一语义的第二条路径。 |
| dsh `c3b4cd86f8` `fix(llm-pi-ai): match the upstream SSE failure wording by pattern` | `streamErrors.ts` 早已按正则（而不是精确措辞）分类 `rate.?limit|overloaded|temporarily unavailable|try again`，语义已等价。 |
| dsh `06cb453d25` / `833b74ff42` `fix(agent-loop): reject removed agents config at load` | code-agent 的 config 解析是"逐键读取"，没有 dsh 那种整体 schema；要"拒绝已移除的键"得先有一套 dsh 的声明式 agents 配置，属于架构而非机制。 |
| dsh `5f3dc8397e` 中的 `presentationMeta` / PTC 声明 / spill 路径 | 依赖 dsh 的会话日志投影与 spill 存储；code-agent 只有文本结果，已用 head+tail 保留替代（`agentResultRetention.ts`）。 |
| codex `3da5a55b5b` `Abort pending terminal writes when their turn is cancelled` | 针对 `write_stdin` 的审批后取消；code-agent 没有 stdin 写入/审批流程，`run_terminal` 的取消路径已由本轮第 2 项覆盖。 |
| codex `3c2206dadf` `Surface gateway spend-limit errors with actionable guidance` | 主体是 app-server 协议字段与 TUI 呈现；code-agent 侧"429 一律按可重试处理"的差异需要实测网关证据（哪个 code 表示额度耗尽）才能改，本轮没有证据，不猜。 |
| codex `41d73c61e1` / `7d43193423` / `21755a23f6` 等 TUI/会话/并发执行器改动 | 纯 TUI、app-server 协议、或 dsh 的 exec-host 多主机架构，本地单进程 CLI 无对应表面。 |

## 留给下一轮

| 项 | 说明 |
|----|------|
| `search_files` 的 `find` 后端 | 已顺手改成 argv（无 shell）并保留部分结果，但 `find` 的语法表达力（`**` glob）仍是短板，迁移到 `rg --files --glob` 是独立的一步。 |
| `read_file` 的 1-based 行号与 EOF 越界 | `allLines.length` 对以 `\n` 结尾的文件多算一行；`offset` 越过 EOF 会返回空页而不是说明。属小缺陷，需单独定契约。 |
| `edit_file` 的 `old_string: ""` | `replace_all=true` 时 `text.split('').join(new)` 会**毁掉整个文件**；空串应直接拒绝。没有 upstream 对照提交，按"新增校验"另立一轮。 |
| dsh 的 `apply_patch` | 见 `docs/deepseek-harness-borrowings.md`：整套补丁解析/预检/回滚层，是新增工具而非修缺陷。 |

---

## 交付清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `vs-core/workbench/services/search/common/ripgrepRun.ts` | 新增 | argv 构建 + stdout 解析 + 退出码分类 + 部分/截断提示（纯函数） |
| `vs-core/workbench/services/search/common/search.ts` | 改 | `ISearchComplete.incomplete` |
| `vs-core/node-runtime/nodeSearchService.ts` | 改 | `spawnSync` argv、保留部分结果、失败分类、`find` 去 shell、可注入 rg 路径 |
| `src/vs/workbench/contrib/agent/common/tools/searchText.ts` | 改 | 部分结果/截断提示、带类型失败、去掉死参数 |
| `vs-core/node-runtime/nodeTerminalService.ts` | 改 | 进程组终止 + SIGKILL 升级 + 宽限期 |
| `tests/search-partial.test.ts` | 新增 | 75 项（含真实 rg） |
| `tests/terminal-tree-kill.test.ts` | 新增 | 18 项（真实进程树 + 退出钩子） |
| `package.json` | 改 | `test:search` / `test:terminal-tree` 接入 `npm test` |
