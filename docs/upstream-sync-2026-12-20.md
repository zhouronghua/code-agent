# Upstream sync — 2026-12-20

从 `deepseek-harness`(dsh) 与 `codex` 移植的机制。**只移植机制，不移植架构**，
选取标准三条（全部满足才做）：

1. 修的是 code-agent **已存在的缺陷或真实体验缺口**（能指出当前代码错在哪）；
2. **不引入运行时依赖**，不需要服务/数据库/新协议；
3. 能用**本地单测**闭环（不需要真实模型、设备或外网）。

本轮 upstream 新增候选：dsh 7 个（全部是 exec-host-policy / 多执行主机）、codex 31 个
（多为 app-server / Guardian / rollout / turn-environment 内部改造）。逐条目测后
**只有 1 项**满足三条标准：MCP 元数据查询无上限。其余全部在下面给出拒绝理由。

---

## 1. MCP 探测（`initialize` / `tools/list`）必须有独立、很小的上限（codex `baea587286` `Bound remote metadata lookups during executor and MCP discovery (#69297)`）

codex 的机制：**metadata lookup 单独给一个 10 s 的 deadline**（覆盖连接建立 + 等待缓存 +
RPC 本身），普通请求保留原来的超时；超时还要**分别记下是哪一段**（连接/缓存等待 vs RPC）
超时，而不是只报一句 "aborted"。

### 缺陷（`src/vs/workbench/contrib/agent/common/agentMcp.ts`，改动前）

MCP server 是在**启动时**、**逐个**（`for (const spec of specs) { await … }`）探测的，
而这条路径上**两个 transport 都没有上限**：

| 位置 | 改动前 | 后果 |
|------|--------|------|
| `HttpMcpTransport._send` | 用 `opts.timeoutMs`（默认 `DEFAULT_MCP_TOOL_TIMEOUT_MS = 300000`，5 分钟）**同时**管 `initialize` / `tools/list` / `tools/call` | 网关接了 TCP 却不回包，启动被拖 **10 分钟**（initialize + tools/list 各 5 分钟）；配了 3 个 server 就是 30 分钟 |
| `StdioMcpTransport._request` | `new Promise(...)` **一个 timer 都没有** | 子进程起来了但不回 `initialize` → CLI **永久挂死**：没有报错、没有日志、只能 Ctrl-C。运行期 `tools/call` 同理 |
| `StdioMcpTransport.dispose()` | `this._pending.clear()` 直接丢弃在途请求 | 已经发出去的 `_request` promise **永远不会 settle**（既不 resolve 也不 reject） |

**改动前的失败证据**（本机，`--mcp` 实际启动路径用的就是 `createMcpTools`）：

```
# 一个接受连接但永不回包的 HTTP server，discoveryTimeoutMs=250 / timeoutMs=300000
BEFORE: HTTP discovery still pending after 4000ms (5-min budget in effect)

# 一个只 process.stdin.resume() 的 stdio 子进程，discoveryTimeoutMs=250 / timeoutMs=1000
BEFORE: stdio discovery still pending after 4000ms (no timer at all)
```

（两条都没有打印出任何错误——这正是问题所在。）

### 实现

新增纯模块 `src/vs/workbench/contrib/agent/common/mcpRequestBudget.ts`：

- `DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 10_000`（沿 codex 的 10 s）、
  `DEFAULT_MCP_TOOL_TIMEOUT_MS = 300_000`（保持不变）；
- `resolveMcpBudgets({ timeoutMs, discoveryTimeoutMs })` — **两个预算互相独立**：
  传一个很长的 `timeoutMs` 不会顺带放宽探测上限（"一个旋钮管两段"正是旧缺陷本身）。
  非正数 / 非有限 / 非数字一律回落默认值，配置写错也不能把上限关掉；
- `McpTimeoutError(stage, timeoutMs, kind)` — 带**阶段**（`initialize` / `tools/list` /
  `tools/call`）、**预算**、**预算种类**（`discovery` / `call`），
  不再是 `fetch` 自己的 `This operation was aborted`；
- `withMcpDeadline(promise, deadline)` — 唯一的 deadline 原语。

`agentMcp.ts` 接入：

| 位置 | 改动 |
|------|------|
| `McpLoadOptions` | 新增 `discoveryTimeoutMs`；注明 `timeoutMs` 只管 `tools/call`，不管探测 |
| `HttpMcpTransport._send` | 按 `kind` 取预算；`timedOut` 标记 + `AbortController.abort()`，abort 之后转成 `McpTimeoutError`（带 `payload.method`） |
| `HttpMcpTransport` | `initialize` / `tools/list` → `'discovery'`；`tools/call` → `'call'` |
| `StdioMcpTransport._request` | 每个请求一个 timer，到点删掉 pending 并 reject `McpTimeoutError`；settle 时 `clearTimeout` |
| `StdioMcpTransport.dispose()` | 逐个 `clearTimeout` + **reject** 在途请求（不再让 promise 悬空），并重置 `_initialized` |
| `createMcpTools` | `resolveMcpBudgets` 后传给两个 transport；超时的日志明确写成
`[MCP] <server> failed: discovery "initialize" timed out after 10000ms — tools from this server are skipped for this run` |

两处刻意的取舍（写进代码注释）：

1. **timer 不 `unref()`**。第一版加了 `unref()`，结果在"被等待的 promise 自己不带任何
   handle"时（正是"永远不回包"这种情形），Node 认为事件循环空了，**静默 exit(0)** ——
   比挂死更糟（测试就是这么发现的：跑到一半以 0 退出）。timer 在 settle 时都会 `clearTimeout`，
   所以 ref 住不会拖住进程。
2. **不把探测改成并发**。改成 `Promise.all` 能把 N 个挂死 server 压成 1 个 deadline，但会改变
   stdio 子进程的启动顺序和日志顺序；本轮只做"加界"，串行带来的代价现在已被 10 s 封顶。

### 验证

`tests/mcp-deadlines.test.ts`（**56 项**，全部本机、真实本地 HTTP mock + 真实 node 子进程）：

- **预算解析**：默认值、`timeoutMs` 不会放宽探测上限、非法值（0 / -1 / NaN / Infinity /
  undefined / null）回落默认；
- **`withMcpDeadline`**：及时 settle 透传值 / 及时 reject 保留**原**错误（不误报超时）/
  永不 settle 得到带 `stage`+`kind`+`timeoutMs` 的 `McpTimeoutError`（121 ms 时触发）/
  **超时之后才到来的 rejection 不会成为 `unhandledRejection`**（挂 `process.on` 计数为 0）/
  长预算不拖慢快结果；
- **HTTP（真实 http server）**：
  - 接了连接不回包 → 250 ms 预算下 **254 ms** 返回，0 个工具，日志写明 `initialize` 超时；
  - 回 `initialize` 但卡在 `tools/list` → **274 ms**，日志指名 `tools/list`（不是 `initialize`）；
  - 两个挂死 server 串行 → **402 ms**（≈2 个 deadline，不是 2 个 5 分钟预算）；
  - 正常 server 仍然注册全部工具、成功日志不变、`tools/call` 结果透传；
  - **600 ms 的 `tools/call` 在 200 ms 探测上限下照样成功** —— 证明两个预算确实分开
    （即 codex 那句 "Ordinary metadata reads keep their existing timeouts"）；
- **stdio（真实子进程）**：
  - 只 `stdin.resume()` 不回包的子进程 → **305 ms** 返回、日志写明 `initialize` 超时、
    **子进程被杀掉**（读它自己写下的 pid，200 ms 后 `kill(0)` 确认不在）；改动前这里永久挂死；
  - 正常假 MCP server（`initialize` / `tools/list` / `tools/call` 逐条 JSON-RPC）→ 工具注册成功、
    调用结果透传；
  - 500 ms 的工具调用在 300 ms 探测上限下仍成功（500 ms 实测）；
  - **永不回包的 `tools/call`** → 300 ms 工具预算下失败（301 ms），错误串是
    `MCP <server>/echo failed: call "tools/call" timed out after 300ms`。

真实 server 的余量（本机实测，说明 10 s 不会误伤）：dolphin 206 个工具 **231 ms**、
opendisplay 33 个 **51 ms**、weknora 11 个 **34 ms** —— 10 s 有约 40 倍余量。

---

## 未移植（本轮明确放弃）

| 项 | 来源 | 拒绝理由 |
|----|------|----------|
| exec-host-policy（按会话限制可用执行主机、`HOST_NOT_ALLOWED`、`list_host`/`change_host`） | dsh `15ea6f1ffc` / `43c7cca3ed` / `4e1705ed10` / `0949109fcf` / `92f01b1cc8` / `9f668795a2` | code-agent 是**单机单进程 CLI**，没有 Session/execution-host 概念，也没有远端执行器；整条 feature 无挂载点。 |
| 跨 Host/Client TypeScript project 编译（shared packages） | dsh `6c323533c0` | 纯 dsh monorepo 构建配置，code-agent 单 tsconfig（`tsc --noEmit` 一次过）。 |
| 单遍裁剪 executed tool call 参数（原实现每次裁剪都重扫并重算整条 message 的 metadata 字节） | codex `6c66988334` | 是**性能**修复，不是缺陷修复；code-agent 没有"每消息 metadata 字节预算"，也没有对应重扫路径（`retainResult` 是单条结果一次切片）。 |
| 按 per-model ETag 刷新模型目录 | codex `2a2b04163e` | code-agent 没有模型目录缓存（无 `listModels` / 无 etag），整条机制无宿主。 |
| 一次性模型回退：cyber refusal 后允许换模型重试一次 | codex `3a4cca3ab9` | code-agent **没有 refusal 语义**（无"安全拒答"分类）。要做就得先定义并分类模型拒答，属于改行为的猜测，风险大于收益。 |
| rollout 搜索改为命中渲染后的 Markdown | codex `ad29dc197a` | code-agent 没有 rollout/session 全文搜索（`/sessions` 只按目录列会话文件）。 |
| deferred context / `get_additional_context` / eager 注入选择 | codex `751c474bc9` / `942b33d1cd` | 是 codex app-server 的 world-state 协议；code-agent 的上下文构造是一次性拼 prompt，没有可延迟的 context key 协议。 |
| 复用 thread connection 查 MCP server 状态 | codex `07dbaa63b2` | code-agent 没有 MCP 状态查询接口（`/mcp` 之类的命令不存在），也没有 thread connection 复用层。 |
| 动态工具目录写入历史去重、app-server 消息/渲染器字段、turn environment 生命周期、Guardian reviewer 状态机与证据预算 | codex `228aae5e05` `1d85c8498f` `a48588f0e9` `0519eb6b04` `80ff018848` `c5f1086a89` `50dd439e13` `9598f49314` `e9cc1a7d7f` `1b58a74538` `1a37fdd102` `88d2548721` `dd58ebe5af` `f5a2ea15a8` `6b83a14a13` `8819fe8ef3` `14a40726b8` `bd3c57cf5c` `ffcce01a0a` `84bae7cbca` `833450da93` `5a8ea17bde` `2a2b04163e` | 全部依赖 code-agent 不存在的子系统（app-server 协议层、Guardian 影子评审、turn environment 快照、插件对账），属"架构建模"而非可移植机制。 |
| 测试稳定性整理 | codex `1db06bf4d7` | 只动 codex 自己的 sandbox/approval 测试。 |

## 留给下一轮

| 项 | 说明 |
|----|------|
| 搜索的取消 | `search_text` / `search_files` 仍是同步 `spawnSync`（15 s 预算），`/cancel` 打断不了。改成异步 spawn + `AbortSignal`（codex `2cfd9a8b07` 的机制）要贯穿 `ISearchService` 接口。 |
| `read_file` 的 CRLF | 行数已经正确，Windows 文件的行尾 `\r` 仍原样显示。要不要归一化需要先定契约（显示 vs 逐字）。 |
| `--parallel` 与管道 stdin | 多任务并行时 stdin 被忽略（追加到每个任务上是重复）。要么拒绝并说明，要么只追加到第一个。 |
| dsh 的 `apply_patch` | 见 `docs/deepseek-harness-borrowings.md`：整套补丁解析/预检/回滚层，是新增工具而非修缺陷。 |
| MCP 探测并发化 | 串行 + 10 s 上限已经把最坏情况封顶（N 个 server 最坏 N×10 s）；要再降到 1 个 deadline 需要同时处理 stdio 子进程启动顺序与日志顺序，值得单独一轮。 |

---

## 交付清单

| 文件 | 类型 | 说明 |
|------|------|------|
| `src/vs/workbench/contrib/agent/common/mcpRequestBudget.ts` | 新增 | 两个独立预算 + `McpTimeoutError` + `withMcpDeadline`（纯函数） |
| `src/vs/workbench/contrib/agent/common/agentMcp.ts` | 改 | 探测/调用分开计时、超时带阶段、stdio 请求有界、`dispose` 结算在途请求 |
| `tests/mcp-deadlines.test.ts` | 新增 | 56 项（本地 HTTP mock + 真实子进程） |
| `package.json` | 改 | `test:mcp-deadlines` 接入 `npm test`；`docs/upstream-sync-2026-12-20.md` 进 `files` |
| `docs/upstream-sync-2026-12-20.md` | 新增 | 本文件 |
