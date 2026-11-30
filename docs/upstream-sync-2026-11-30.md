# Upstream sync — 2026-11-30

自动/手动从 `deepseek-harness`(dsh) 与 `codex` 移植的机制。**只移植机制，不移植架构**，
选取标准三条（全部满足才做）：

1. 修的是 code-agent **已存在的缺陷或真实体验缺口**（能指出当前代码错在哪）；
2. **不引入运行时依赖**，不需要服务/数据库/新协议；
3. 能用**本地单测**闭环（不需要真实模型、设备或外网）。

本轮移植 4 项，全部带失败优先的单测。每条都记了 upstream 提交号，方便回溯。

---

## 1. 陈旧 todo 清单提醒（dsh `ad9c7144d2` `feat(todo): remind agents to reconcile stale task lists`）

**缺陷**：`todo_write` 对模型是**只写通道**——它在第一步写一份计划，之后循环里再没有任何
地方提到它。于是 checklist 会静默腐烂：模型做完第 2 项直接跳到第 4 项，终端上那行进度还
停在"1/5 done, 第 1 项 in progress"。清单刻意不放进上下文（`tools/todoWrite.ts` 里写明了
理由），模型也就没有任何机会发现它过期了。

**实现**（`src/vs/workbench/contrib/agent/common/agentTodoReminder.ts`）：

- `renderTodoReminder(todos, maxChars)` — 生成一条 `<system-reminder>`：逐项列出
  `1. [pending] "…"`，并给出恢复方式（整表替换、`status` 语义、以及"不想跟踪就 `todos: []`"）。
  超长时**围绕第一个未完成项**裁剪（那才是模型当前该做的），并明确告知"其余条目已省略，
  请重建或清空列表，不要猜"。
- `TodoReminderSchedule` — 纯状态机：`todo_write` 重新锚定计数、每完成一个模型步 +1、
  达到 `intervalSteps` 就到期、投递后归零。**已全部 completed 的清单不再提醒**（计划已结束，
  再提醒就是噪声）；`todos: []` 也会停掉提醒（模型明确说"不需要跟踪"）。
- 注入点是 `AgentLoop._runAgentLoop` 的请求组装处：

  ```ts
  const todoReminderText = this._todoReminder.pendingReminder(); // 每个 step 算一次
  ...
  messages = this._context.getContextWindow();
  if (todoReminderText) messages = [...messages, createMessage(User, todoReminderText)];
  ```

  **只在请求里，不进上下文**：提醒重复出现也不会在历史里堆积，也不会有"假的 assistant 轮次"。
  每一步的重试（context overflow）都会带上同一条提醒，因为它在重试循环**之外**计算。

**配置**：`config.yaml` → `agent.todo_reminder_interval`（默认 10 步；`0` 关闭）、
`agent.todo_reminder_max_chars`（默认 4096）。

**验证**：`tests/todo-reminder.test.ts`（41 项）：渲染/裁剪锚点、调度语义（不写不提醒、
完成态不提醒、清空即停、每区间一条）、以及**端到端**——用脚本化 provider 跑 `AgentLoop`，
断言提醒出现在请求尾部、且 `agent.context.messages` 里一条都没有。

---

## 2. 非法 tool 参数 = 可重试的模型输出失败（dsh `50669559f5`）

**缺陷**（两处，都在 `llmOpenai.ts`）：

`JSON.parse(tc.function.arguments)` 裸放在请求 `try` 里，唯一"认得"它的分支是

```ts
if (err.message?.includes('JSON.parse') && attempt < MAX_RETRIES)
```

**这个条件永远不成立**：V8 的报错是 `Unexpected end of JSON input` /
`Expected ',' or '}' after property value in JSON at position 41`，从不含 `JSON.parse`。
后果：模型吐出坏参数时，实际是被「网络错误」分支顺手重试的，日志写成
`[LLM Retry] Network error (attempt 1/4)` —— 把"模型输出坏了"误诊成"网络坏了"；
预算用尽后抛出裸 `SyntaxError`，调用方无法分类。

**实现**（`src/vs/workbench/services/agent/browser/toolArguments.ts`）：

- `parseToolArguments(raw)` — 接受对象、JSON 对象字符串，以及**空字符串 → `{}`**
  （多个 OpenAI 兼容网关就是这样表达"这个工具没有参数"）。数组 / 裸字符串 / `null` /
  数字一律拒绝，并给出单行原因（截取 120 字符原文，便于看日志定位）。
- `InvalidToolArgumentsError` 带 `code = 'INVALID_TOOL_ARGUMENTS'`，重试分支改为按类型判断，
  日志也改成自己的标签。
- **截断（`finish_reason: "length"`）不重试**：这种响应的 tool call 本来就是一个 JSON 前缀，
  重试只会再截断一次。所以截断响应里解析失败的调用被**丢弃**（保留已到达的文本），其余照常。

**验证**：`tests/tool-arguments.test.ts`（64 项）：解析矩阵、错误码/识别、以及三个
真实 HTTP mock 场景——坏参数重发一次并采用重试结果、`length` 截断只发一次且丢掉坏调用、
预算耗尽时抛的是 `INVALID_TOOL_ARGUMENTS` 而不是裸 SyntaxError。

---

## 3. 流内 `error` 事件分类与重试（codex `e0c727de04` `Classify streaming rate-limit errors`）

**缺陷**：`stream()` 只取 `choices[0].delta.content`，其余全部 `catch { /* skip */ }`。
而 OpenAI 兼容网关的限流/过载/内容安全失败是**在 HTTP 200 的事件流里**报的：

```
data: {"error":{"message":"Rate limit reached … try again in 11.054s",
                "code":"rate_limit_exceeded"}}
```

于是 code-agent 拿到 0 个 token、空回答，报给用户"模型没说话"——不重试、不等待、
也不提限流。顺带两个同源缺陷：网络错误在**已经吐了一半 token 之后**还会重试
（把答案拼两遍）；`[DONE]` 提前 return 时 5 分钟的 `apiTimeout` 没清（`process.exit()`
掩盖了它，改成排空退出后就会变成挂住进程）。

**实现**（`src/vs/workbench/services/agent/browser/streamErrors.ts` + `llmOpenai.ts`）：

- `extractStreamError(payload)` — 先看**结构化 `code`/`type`**（OpenAI error schema），
  文本只是兜底；`parseRetryAfterMs()` 从 "try again in 11.054s" 这类说法里取出服务端
  建议的等待时间（封顶 5 分钟，避免一次调用把任务睡超时）。
- 重试策略：**只在还没吐过 token 时**重发（`emittedAny`）。已经吐过就抛
  `StreamServiceError`，绝不重发——重发就是重复文本。
- 上下文窗口类错误（`context_length_exceeded` / "maximum context length"）转成
  `ContextOverflowError`，走既有的压缩重试路径，而不是当瞬时错误重试。
- 顺带修：`ContextOverflowError` 原本会落进「网络错误」分支，白等 1+2+4s 再压缩。
- 顺带修：SSE 读取移进重试循环 + `try/finally` 清 `apiTimeout`；三个
  "重发但不带某个参数"的恢复分支（temperature / thinking / max_tokens 上限）
  从 `break` 改成 `break recovered` 标签块——原来的 `break` 会跳出重试循环，
  在读取 body 之前离开，于是恢复分支全部变成空回答（`Max retries exceeded`）。

**验证**：`tests/tool-arguments.test.ts` 中的 4 个 SSE 场景：首个事件就限流（重发一次、
答案只出现一次）、非可重试错误（不重发、保留服务端分类）、吐字之后报错（不重发、不重复）、
上下文窗口错误（一次都不重发，且以 `ContextOverflowError` 上报）。
`tests/agent-harness.test.ts` 的 streaming 恢复用例也由红转绿。

---

## 4. `process.exit()` 截断输出 → 排空后退出（dsh `ece60ba9c7`）

**缺陷**：`--batch` 的 tee 日志是异步 `fs.WriteStream`，`stream.end()` 之后立刻
`process.exit()`，缓冲区被直接丢掉。**实测**：尾部 202 行只活下来 2 行。丢的正是最后一行
`[BATCH] SUCCESS|FAILED` —— agent_bm 的 `self_evolve.mjs` 就是 grep 这一行来判断结果的。

（最小复现：把 `installBatchLog` 的写法抄出来，`createWriteStream` 后连写 2000 行，
`stream.end()` + `process.exit(0)`，日志文件**根本没被创建**。）

**实现**（`vs-core/node-runtime/main.ts`）：

- `installBatchLog()` 的 teardown 改成 `async`，`await new Promise(r => stream.end(r))`；
  `runBatchMode` 三处退出全部 `await teardownLog()`；
- 新增 `holdExit(code)`：`process.exitCode = code` + 返回，让 Node 自己排空 stdout 与
  文件流；同时挂一个 **unref** 的 2s 兜底 `process.exit(code)`（排空不能变成挂死——
  一个残留 timer 或未关闭的 MCP 子进程会一直吊着事件循环）；
- REPL 的 `gracefulExit` 与 `main().catch()` 同样换成 `holdExit`。

**验证**：`tests/e2e-batch-exit.mjs`（对**打包产物**跑真 CLI）：

| 场景 | 旧 build | 新 build |
|------|----------|----------|
| SUCCESS：日志最后一行是 `[BATCH] SUCCESS` | ❌（最后一行是答案正文） | ✅ |
| SUCCESS：日志尾部与 stdout 尾部完全一致 | ❌ | ✅ |
| FAILED：日志最后一行是 `[BATCH] FAILED` | ❌（最后一行是 `[ERROR] …`） | ✅ |
| 退出码仍为 0 / 1，且进程不挂住 | ✅ | ✅ |

---

## 未移植（本轮明确放弃）

| 项 | 原因 |
|----|------|
| dsh `fix(repeat-tool-reminder): stop reminding repeated subagent and job waits` | code-agent 的 `ProgressTracker` 已把 `poll` 排除在重复检测之外，语义等价；dsh 的 `exclude`（透明）与 `restartCountAfter`（重置）二分在本 CLI 没有对应用例。 |
| codex `RateLimitExceeded` 协议字段、TUI banner | 纯 app-server 协议/呈现层，CLI 只需要分类 + 等待时间（已做）。 |
| dsh `feat(agent-loop): recover inbox claims` / `feat(session): archive idle SQLite Sessions` | 依赖 dsh 的 inbox / SQLite 会话存储，code-agent 没有对应结构。 |
| codex `Guardian` 相关系列改动 | 依赖云端 guardian 服务，本地 CLI 无信任边界。 |
| codex `Make the update_plan tool opt-in` | code-agent 的 `todo_write` 是显式工具调用、且已有提醒机制，无需再开关。 |

---

## 交付清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/vs/workbench/contrib/agent/common/agentTodoReminder.ts` | 新增 | 陈旧清单提醒（纯函数 + 调度） |
| `src/vs/workbench/services/agent/browser/toolArguments.ts` | 新增 | tool 参数解析 + `INVALID_TOOL_ARGUMENTS` |
| `src/vs/workbench/services/agent/browser/streamErrors.ts` | 新增 | 流内 error 分类 + Retry-After 解析 |
| `src/vs/workbench/services/agent/browser/llmOpenai.ts` | 改 | 参数解析接入、流内错误重试、超时/标签块修复 |
| `src/vs/workbench/contrib/agent/common/agent.ts` | 改 | 提醒调度接入（请求级注入） |
| `src/vs/workbench/services/agent/common/agentModels.ts` | 改 | `todoReminderInterval` / `todoReminderMaxChars` |
| `src/vs/workbench/contrib/agent/common/agentConfig.ts` | 改 | 读取 `agent.todo_reminder_*` |
| `vs-core/node-runtime/main.ts` | 改 | `holdExit` 排空退出、`installBatchLog` 可等待 |
| `config.template.yaml` | 改 | 新配置项说明 |
| `tests/todo-reminder.test.ts` | 新增 | 41 项 |
| `tests/tool-arguments.test.ts` | 新增 | 64 项 |
| `tests/e2e-batch-exit.mjs` | 新增 | 打包级 e2e（日志尾部 + 退出码 + 不挂住） |
