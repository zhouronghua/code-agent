# CodeAgent 使用说明

基于 VS Code 架构的 AI 编码助手 CLI 工具。

## 安装

### 方法一：从 GitHub Releases 安装（推荐）

```bash
# 从 GitHub Release 下载 tgz 包
curl -LO https://github.com/zhouronghua/code-agent/releases/latest/download/zhouronghua-code-agent-0.3.36.tgz
npm install -g zhouronghua-code-agent-0.3.36.tgz

# 验证安装
code-agent --help
agent-cli --help    # 同一个程序，两个命令名都可以
```

安装后会注册两个全局命令：`code-agent` 和 `agent-cli`。

### 方法二：从 GitHub Packages 安装（GitHub registry.npm.pkg）

```bash
# 指向本仓库的 npm registry（包名作用域 @zhouronghua）
npm config set @zhouronghua:registry https://npm.pkg.github.com
# 需要具备 read:packages 权限的 GitHub PAT
npm config set //npm.pkg.github.com/:_authToken <YOUR_GITHUB_PAT>

npm install -g @zhouronghua/code-agent
```

### 方法三：从源码安装

```bash
git clone https://github.com/zhouronghua/code-agent.git && cd code-agent
npm install
npm run build          # 开发构建
npm run build:release  # 生产构建（minify）
npm link               # 全局注册命令
```

### 方法四：单文件直接运行（无需安装）

只需 `agent-cli.js` 一个文件即可运行，适合快速尝试：

```bash
# 从 GitHub Release 下载单文件
curl -LO https://github.com/zhouronghua/code-agent/releases/latest/download/agent-cli.js
node agent-cli.js --help
```

或者从 tgz 解压：

```bash
tar xzf zhouronghua-code-agent-x.y.z.tgz
cp package/build/agent-cli.js ./agent-cli.js

# 直接运行（需要 Node.js >= 18）
node agent-cli.js --help
node agent-cli.js "your task"
```

### 方法五：单文件可执行程序（自带 Node，离线拷贝即用）

目标机器**无法访问外网 / 不想装 Node.js / 不想跑 npm install** 时，用本方法。
产物是一个自包含单文件（内嵌 Node.js 运行时 + 编译后的 agent-cli.js），
拷过去 `chmod +x` 后直接执行即可。两种形态，按目标机情况二选一：

| 形态 | 构建命令 | 产物 | 目标机额外依赖 |
|------|----------|------|----------------|
| **真 ELF（推荐）** | `npm run build:portable-elf` | `build/code-agent-linux-x64`（~33MB） | 无（静态链接，只要内核 + glibc） |
| shell 启动器 | `npm run build:portable` | `build/code-agent-portable-linux-x64`（~29MB） | `bash` / `tar` / `gzip` |

```bash
# 1. 构建（需要一台能跑 npm 的机器）
npm run build:portable-elf
#    或指定内嵌的 node： NODE_SRC_BIN=/path/to/node bash scripts/build-portable-elf.sh
#    需要 bash/tar/gzip 兜底时： npm run build:portable

# 2. 自检：把 PATH 指向不含 node 的目录，直接跑产物
npm run verify:portable

# 3. 拷贝产物到目标 Linux 机器
scp build/code-agent-linux-x64 user@target:~/

# 4. 目标机器上直接执行（无需 node / npm / 外网）
chmod +x code-agent-linux-x64
./code-agent-linux-x64 --help
./code-agent-linux-x64 "your task"
```

说明：

- **真 ELF 形态**：启动器是静态链接 zlib 的 C 程序（`scripts/portable-launcher.c`），
  内嵌 payload 用 zlib 压缩，运行时解压到缓存目录后 `exec` 内嵌 node。
  目标机不需要 `bash` / `tar` / `gzip`，`PATH=/nonexistent` 也能跑。
- 首次运行会把内嵌内容解压缓存到 `${CODEAGENT_RUN_DIR:-${XDG_CACHE_HOME:-~/.cache}/codeagent-run}/<指纹>`，
  之后直接复用缓存，接近原生启动速度。缓存目录不可写时自动回退到 `/tmp/codeagent-run`。
- 内嵌 Node 来自构建机的 `node`（默认取 `PATH` 中的 node）。
  若目标机器系统更老（glibc 更低），请用 `NODE_SRC_BIN` 指定一个与目标机兼容的
  node 再构建（建议先在一台与目标机同代的机器上验证 `node --version` 可运行）。
- 产物是 **x86-64 Linux** 专用；换架构需在对应架构的构建机上重新构建。
- 为什么不用 Node 官方 SEA / `pkg`：见 `docs/portable-binary.md`（本机 node 18 无
  `--experimental-sea-config`，node 20+ 官方构建要求 glibc ≥ 2.28，`pkg` 的 base
  binary 走 GitHub release CDN 在本网络不可达）。
- **Langfuse tracing 在便携版中不可用**：便携包只内嵌 `agent-cli.js`，不含
  `@langfuse/*` / `@opentelemetry/*`（它们按需懒加载）。启动时会打印
  `[TRACING] Langfuse SDK failed to load — tracing disabled for this run`，
  其余功能不受影响。需要 tracing 请用方法一 / 方法二（npm 安装）。
- 使用方法三/方法四一致的配置方式：把 `config.template.yaml` 复制为
  `~/.agents/config.yaml` 并填入 API key 即可。

## 配置

CodeAgent 通过 YAML 配置文件管理 LLM 提供商和参数，**不需要每次手动设置环境变量**。

### 第一步：创建配置文件

复制模板到以下位置之一：

```bash
# 项目级配置（仅当前目录有效）
cp config.template.yaml config.yaml

# 或者全局配置（所有项目共享）
mkdir -p ~/.agents
cp config.template.yaml ~/.agents/config.yaml
```

### 第二步：填入 API 密钥

编辑 `config.yaml`，填写你的 LLM 提供商信息：

```yaml
active_profile: openai

profiles:
  openai:
    provider: openai
    model: gpt-4o
    api_key: "sk-your-actual-key-here"
    api_base: https://api.openai.com/v1
```

### 配置优先级

配置解析按以下优先级合并（高 -> 低）：

1. CLI 参数（`--profile`、`--mode` 等）
2. 环境变量（`OPENAI_API_KEY`、`LLM_MODEL`、`LLM_PROVIDER`、`LLM_API_BASE`）
3. 项目目录下的 `config.yaml`
4. `~/.agents/config.yaml`
5. 内置默认值

### 配置目录（`~/.agents`）与全局规则 `agent.md`

自 v0.3.53 起，全局配置目录改为主流约定的 **`~/.agents`**（复数，与 `AGENTS.md` 命名一致）。
历史上的两个位置仍然可用：`~/.agent`（v0.3.37–v0.3.52）与 `~/.codeagent`（更早）。
**`~/.agents` 是数据的唯一所有者**：首次启动会把已有安装迁移过去，旧目录只留下软连接，
确认无依赖后可以整目录删除。

| 内容 | 迁移方式 | 旧路径（`~/.agent/...`、`~/.codeagent/...`） |
| --- | --- | --- |
| `config.yaml` / `config.json` / `models.json` / `mcp.json` / `agent.md` | 复制到 `~/.agents` | 保留副本（仅在 `~/.agents` 缺失时兜底） |
| `rules/` / `skills/` / `sessions/` / `tasks/`（数据主体） | **移动到 `~/.agents`** | **软连接**指向 `~/.agents/...` |

两个旧目录按「新 → 旧」顺序迁移（先 `~/.agent`，再 `~/.codeagent`），所以两边都有数据时
以 `~/.agent` 为准。同时会把指向旧目录的**同伴软链接**（`~/.cursor/skills`、
`~/.codebuddy/skills`、`~/.codebuddy/rules`）改指到 `~/.agents`，因此旧目录不再被任何路径依赖：

```bash
# 迁移完成后（旧路径全部是软连接 / 冗余副本），可安全删除；
# 注意：`~/.agent/bench-tools`（claude / deepseek-harness 的 runtime）留在旧目录里，
# 它不参与迁移（venv / npm prefix 改名即失效），删除前先确认不再需要：
rm -rf ~/.agent ~/.codeagent
```

也可用环境变量 `AGENT_HOME=<dir>` 覆盖全局配置目录（便携版 / 隔离测试）。

全局/项目规则支持 Claude 风格的**单文件** `agent.md`（内容始终生效），加载顺序是
「全局 → 项目」，项目级后加载，可覆盖/补充全局：

```
~/.agents/agent.md              # 全局规则（本文档推荐的单一来源）
<项目根>/.agents/agent.md       # 项目级规则（推荐位置）
<项目根>/.agent/agent.md        # 旧项目位置，仍会加载（优先级低于 .agents）
~/.agents/rules/*.mdc           # 兼容保留：Cursor 风格多文件规则
```

`agent.md` 无需 frontmatter；若写了 frontmatter，可用 `description` 覆盖展示名，
`alwaysApply: false` 可把它降级为“按需匹配”。查看加载结果：

```bash
code-agent --show-skills    # 列出已加载的 skills 与 rules（含 agent.md）
```

即使没有配置文件，设置环境变量也能正常工作：

```bash
export OPENAI_API_KEY=sk-xxx
export LLM_MODEL=gpt-4o
agent-cli "create a hello world"
```

### Session / 任务日志的导出目录（自动化运行不污染 `~/.agents`）

默认情况下 session 与 task log 都写在 `~/.agents/sessions` / `~/.agents/tasks`。交互使用没问题，
但**自动化场景**（benchmark、CI、cron 一次跑上百次 CLI）会在 `~/.agents/sessions` 里堆出成百上千份
几乎一样的 session 文件，真正要看历史时反而不可用（实测曾累积 2000+ 份 / 539 MB）。

可以把这两类状态**导出到别的目录**（优先级：命令行 > 环境变量 > `config.yaml` > 默认）：

```bash
# 方式一：命令行（推荐，自动化脚本里显式声明）
code-agent --state-dir /tmp/agent-bm-state "task"     # sessions + tasks 都在该目录下
code-agent --sessions-dir /tmp/bm-sessions "task"     # 只改 session 目录
code-agent --tasks-dir    /tmp/bm-tasks    "task"     # 只改 task log 目录
code-agent --no-session-save "task"                   # 完全不写 session 文件（task log 照写）

# 方式二：环境变量
export AGENT_STATE_DIR=/tmp/agent-bm-state
export AGENT_SESSIONS_DIR=/tmp/bm-sessions     # 只覆盖 session
export AGENT_TASKS_DIR=/tmp/bm-tasks           # 只覆盖 task log
export AGENT_SAVE_SESSIONS=0                   # 关闭 session 落盘
```

```yaml
# 方式三：config.yaml（适合固定用某个目录的场景）
storage:
  state_dir: /tmp/agent-bm-state     # 基准目录；sessions/ 与 tasks/ 在其下
  sessions_dir: /tmp/bm-sessions
  tasks_dir: /tmp/bm-tasks
  save_sessions: false
```

路径支持 `~` / `~/...`，相对路径按当前工作目录解析。发生重定向时会打印一行提示，
便于事后确认日志去了哪里：

```
[STORAGE] sessions → /tmp/agent-bm-state/sessions | tasks → /tmp/agent-bm-state/tasks (cli flag)
```

`--sessions` / `--tasks` 列表与 `/sessions`、`/tasks`、`--resume` 等命令都跟随同一套设置。

### 工具 mock（让多次运行的 tool 结果保持一致）

LLM 本身是非确定的，但工具层还会额外引入噪声：`list_directory` 的返回顺序、`run_terminal` 的输出、
`read_file` 里回显的临时工作区路径……做 agent 回归基准时，这些噪声会淹没真实变化。

`--tool-mock` 提供了**录制 / 回放**的工具层，使重复运行拿到**完全一致的工具结果**：

```bash
# 第一次：真实执行并录制
code-agent --tool-mock record --tool-mock-file /tmp/bm/001.json "task"

# 之后：回放录制结果（不再碰文件系统，也不再耗时）
code-agent --tool-mock replay --tool-mock-file /tmp/bm/001.json "task"
```

要点：

- **默认只 mock 只读工具**：`read_file` / `list_directory` / `search_text` / `search_files` /
  `search_content`。`write_file` / `edit_file` / `run_terminal` / `poll` 仍然**真实执行**，
  否则工作区不会被修改，任务自身的验收（文件存在 / 内容正确）就失效了。
  用 `--tool-mock-tools all`（或 `read_file,list_directory`）改变覆盖范围。
- **工作区无关**：fixture 里的绝对路径会被替换成 `{{WS}}` / `{{HOME}}` 占位符，因此在
  `mkdtemp` 出来的新工作区里同样可以回放（benchmark 每个 task 都是新目录）。
- **调用序号**：同一工具 + 同一参数的多次调用按顺序对应多条记录（读同一个文件两次会得到两条不同结果）。
- **miss 行为**：回放时若 fixture 里没有对应记录，默认**真实执行一次并补录**（自愈）；
  加 `--tool-mock-strict` 则直接返回失败结果，让缺失暴露出来。
- 环境变量形式：`AGENT_TOOL_MOCK=record|replay`、`AGENT_TOOL_MOCK_FILE`、
  `AGENT_TOOL_MOCK_TOOLS`、`AGENT_TOOL_MOCK_STRICT`。
- fixture 默认落在 `<state-dir>/tool-mocks/default.json`。
- 注意：`--parallel` 模式下多个 agent 共享同一个 fixture，调用顺序不确定，不建议组合使用。

### 多 Profile 支持

可以在一个配置文件中定义多个 profile，通过 `--profile` 切换：

```yaml
profiles:
  openai:
    provider: openai
    model: gpt-4o
    api_key: "sk-xxx"

  local:
    provider: ollama
    model: llama3
    api_base: http://localhost:11434
```

```bash
agent-cli --profile openai "refactor this code"
agent-cli --profile local "explain this function"
```

### 模型路由（Model Routing）

开启后，agent 会在同一个 session 内根据每条 prompt 自动选择并切换模型，
支持第一个 prompt 的自动选择以及后续 prompt 的自动切换。场景由关键词识别：

| 场景 | 触发 | 典型任务 |
|------|------|---------|
| `vision` | 图片/截图/OCR/视觉关键词 | 看图、分析截图 |
| `reasoning` | 重构/调试/架构/性能等复杂关键词 | 重构、debug、架构设计 |
| `fast` | 其余任务 | 简单、快速任务 |

```yaml
model_routing:
  enabled: true
  default: deepseek-flash             # 未命中场景时的兜底模型
  fallback: gpt-5.6-luna              # 保底模型：场景/default 模型访问超时或限流(429/TPM)时自动切换并重试
  scenarios:
    reasoning: deepseek-v4-pro        # 复杂任务
    vision: deepseek-v4-flash-vision-exp  # 视觉任务
    fast: deepseek-flash              # 简单任务
```

`scenarios` 的取值可以是 `models.json` 里的模型 id，也可以是 `config.yaml` 里定义的
profile 名。存在 `model_routing` 配置段即默认启用（`enabled: false` 可关闭）。
模型切换会保留当前 session 的上下文历史。

`fallback` 是**保底模型**（当前默认 `gpt-5.6-luna`）：当某个场景/default 选中的模型在
调用时发生下面任一种情况时，agent 会自动切换到保底模型并对**同一请求**重试，
而不是让整个任务失败：

1. **访问超时**（request timeout / ETIMEDOUT / `UND_ERR_*_TIMEOUT`）；
2. **限流 / 配额用尽**（HTTP 429、`rate_limit_exceeded`、`Token usage exceeds the current
   model TPM (tokens per minute) limit`、RPM 限制）。配额属于**发起请求的那个模型**，
   在窗口滚动之前重试同一个模型必然继续 429；保底模型有自己的配额，因此切换才能真正
   把任务救回来。实测教训：14 天窗口里有 13 个任务就是因为 429 直接失败。
   注意 `reasoning_content must be passed back`（400）这类**请求格式**错误不属于限流，
   不会消耗保底模型。

保底模型建议使用**非 thinking（不支持 reasoning_content）**的模型。历史教训：hy3 作为
保底模型时，会接着「上一轮回答」的上下文反复重放同一段推理（实测 98k 字符里
`Let me do it.` 重复 1617 次），把整个输出预算烧光后**一个字的答案都没给**。

#### 模型切换是可见的

任何切换都会打印一行 `[MODEL] ...`，避免「换了个模型导致答案变差」却无从察觉：

```
[MODEL] ↪ routed deepseek-flash → deepseek-v4-pro          # 场景路由
[MODEL] ⚠ deepseek-flash unreachable → switched to 保底模型 gpt-5.6-luna, retrying the same request (timeout: request timed out)
[MODEL] ⚠ deepseek-flash rate-limited → switched to 保底模型 gpt-5.6-luna, retrying the same request (rate limit: OpenAI API error 429: Token usage exceeds the current model TPM (tokens per minute) limit 6000000)
[MODEL] ✓ deepseek-flash reachable again → switched back from 保底模型 gpt-5.6-luna
```

切换的完整记录也会写入 task log 的 `modelSwitches` 字段（`~/.agents/tasks/task_*.json`），
便于事后定位「当时到底是哪个模型在回答」。

#### 保底模型的后台探活

切到保底模型后，agent 会在后台以**闲时探针**持续检测默认模型是否恢复
（30s 起步，失败后指数退避到 120s；每次探测只发一个极小的 completion）：

- 探针**连续成功 2 次**才切回默认模型（不必等下一个任务或下一次超时）：单次成功
  不足以证明恢复——主模型可能只是「先答一次、下一个请求又失败」，那样会在两个模型之间反复
  抖动；因此第 1 次成功后立刻再补一次确认探针（间隔重置为起始值），任何一次失败都会把计数清零、
  重新退避；
- 探针定时器 `unref()`，不会阻止 CLI 退出；
- 进行中的请求不会被中途打断（在下一个 step 切回），保证日志里每条回复的模型归属正确。

健康判定（实测 api.enflame.cn 网关）：`2xx/400/429` 视为可达（400 说明模型只是不喜欢
探针请求、429 说明只是限流），`5xx`、`401/403/404`、超时、网络错误视为不可达。
切回门限为 **2 次连续成功探针**（内置常量 `FALLBACK_RECOVERY_SUCCESS_THRESHOLD`，
避免主模型 flapping 时反复切换）。
注意不能用 `max_tokens: 1` 探测——GPT-5.x 系列会返回 400 `max_tokens ... limit was
reached`，会把健康模型误判成不可达。探针节奏可用 `model_routing.fallback_probe_interval_s`
（秒，默认 30，失败退避至 120）配置，或调用 `AgentLoop.setProbeSchedule(initialMs, maxMs)`。

**限流回退时 429 不算恢复**：如果这次回退的原因是限流（429/配额），那么探针拿到 429 只说明
「对方还在限流」，此时切回去下一个请求立刻又是 429，两个模型之间来回抖动。因此探针会把
`throttleSensitive: true` 传给 `healthCheck`，这时只有真正的回答（2xx/400）才算恢复；
超时回退仍沿用上面的宽松策略（429 = 网关活着 = 已恢复）。

#### 切换模型时的上下文一致性

切换模型时上下文必须一起「搬家」，否则会出现「模型一换，上下文就不对了」：

1. **窗口预算跟随新模型**：`AgentContext` 的 `maxTokens/maxOutputTokens` 会更新为新模型的窗口。
   否则用大窗口模型的预算去装小窗口模型（如 500k tokens 历史 → hy3 的 256k 窗口），滑动窗口会
   继续保留超出新模型上限的历史，新模型把 completion 预算压到近乎 0 后直接
   `ContextOverflowError`，agent 只能强制压缩历史——用户看到的就是「上下文突然被吃掉了」。
2. **切换时丢弃「上一个模型的 `reasoning_content`」**：思维链是模型的私有状态，把 A 模型的思考喂给
   B 模型既会让 B 顺着别人的计划继续念，也会触发 thinking 模式的「要么全有、要么全无」约束
   （provider 会给每条 assistant 消息补空 `reasoning_content`）。因此**切到不支持 thinking 的模型时
   会清掉历史里的 `reasoning_content`**；两个 thinking 模型之间切换则保留历史（provider 已有的
   归一化逻辑会处理，避免引入新风险）。只清 `reasoning_content`，`content` 与 `tool_calls`
   保持不变，不会产生孤儿 tool 消息。

   > **注意（v0.3.37 修复）**：清空后必须保证「网关要求回传」的模型仍能收到该字段。
   > 实测 `api.enflame.cn` 的 `deepseek-flash` / `deepseek-v4-pro` **本身就是 thinking 模式**
   > （即使 `models.json` 标注 `supportsReasoning: false`、请求里也不带 `thinking` 参数，
   > 返回依然带 `reasoning_content`），并且要求请求里**每条** assistant 消息都带
   > `reasoning_content`（空串可以，缺字段报 400
   > `The reasoning_content in the thinking mode must be passed back to the API`）。
   > 只要请求以 tool 结果结尾（agent 循环的常态），缺字段就会让任务直接失败——这正是
   > 「切回默认模型后立刻 400」的根因。现在 provider 会：
   >
   > 1. 记住该模型**实际**返回过 `reasoning_content`（以实测为准，而不是只看模型名/配置）；
   > 2. 只要在 thinking 模式，就给每条 assistant 消息回填 `reasoning_content`（有则原值，无则空串）；
   > 3. 若仍然收到该 400（例如新进程 resume 一个 reasoning 已被清掉的历史），自动补全字段**重发一次**，
   >    并记住该模型处于 thinking 模式，后续请求不再失败。

另外，控制台打印的 `THINKING` 内容超过 4000 字符时会做首尾截断并标注省略量，不会再把
一个 98k 字符的死循环思考整段刷到终端上。

```bash
# 无需任何额外参数，agent 会根据任务自动选择模型
agent-cli "重构这个模块的认证逻辑"
agent-cli "分析这张截图的布局问题"
agent-cli "写一个 hello world 脚本"
```

## 使用方法

### 基本用法

```bash
# Agent 模式（默认）：全自动读写文件、执行命令
agent-cli "create a fibonacci function in Python and test it"

# Plan 模式：只生成实施计划不执行
agent-cli --mode plan "add caching to the database layer"

# Ask 模式：只读探索代码库回答问题
agent-cli --mode ask "how does the auth middleware work?"

# 流式输出
agent-cli --stream "explain the project structure"

# 并行任务
agent-cli --parallel "write unit tests for auth" "add API docs"
```

### 交互式 REPL

不带任务参数启动进入交互模式：

```bash
agent-cli
Agent> write a sort function
Agent> /mode plan
Agent> design a caching system
Agent> /skill cpp-forge
Agent> compile the project with warnings
Agent> /stream
Agent> explain this code
Agent> exit
```

REPL 命令：
- `/mode <agent|plan|ask>` -- 切换模式
- `/stream` -- 开关流式输出
- `/skills` -- 列出已加载技能
- `/skill <name>` -- 激活指定技能；**不带名字（`/skill`）即清除**本次会话激活的技能，回到默认提示词
- `/parallel "t1" "t2"` -- 并行执行任务
- `/btw <hint>` -- agent 运行中插入提示；空闲时作为直接任务执行
- `/btw` -- 进入多行提示块：逐行输入，最后单独输入一行 `.` 发送（Ctrl+C 取消）
- `/btw-undo [all]` -- **撤回已注入的 /btw 提示**（别名 `/unbtw`）；默认撤最新一条，`all` 撤全部
- `/btw cancel` -- 取消当前正在执行的工具调用（长构建 / poll 等）
- `exit` / `quit` -- 退出

#### 每次改代码都在独立工作区里做（per-run workspace，默认开）

**每次运行都会先把当前仓库 clone 一份到独立工作区**，agent 的读写 / 搜索 / 终端工具
都以工作区为工作目录，修改、编译、测试全在工作区里做；**你启动时所在的仓库目录不会被写**，
所以多个 agent（或同一仓库的多次运行）不会互相踩工作树 / index / 构建产物。

```
~/.agents/workspaces/<repo>-<hash>/<YYYYMMDD-HHMMSS>-<rand6>/   ← 本次运行的工作区
~/.agents/workspaces/<repo>-<hash>/patches/<工作区名>.patch      ← 退出时导出的 diff
```

- 启动时打印 `[WORKSPACE] run: clone of <原仓库>` + 工作区路径 + 起始 commit；
  退出时打印工作区路径、patch 路径，以及 `git -C <原仓库> apply <patch>` 一行命令。
- **未提交的改动会带进工作区**（tracked diff 用 `git apply`，未忽略的 untracked 文件逐个
  复制；搬不过去的会明确打印 `not carried: …`）。原仓库自己的未提交状态原样保留。
- 开关：`--no-workspace`（就地运行，旧行为）、`--workspace worktree`（用 worktree 代替
  clone）、`--workspace-root <dir>`（换根目录）；`config.yaml` 里是 `workspace:` 段
  （`enabled` / `mode` / `root_dir` / `carry_dirty` / `keep`）。
- 非 git 目录没有可 clone 的东西 → 打印 `not a git repo — running in place`，就地运行。
- 共享记忆的 L1 作用域、会话归属（`--resume` / `/sessions`）仍按**启动目录**算，不按工作区
  路径 —— 否则每次运行的随机路径会让历史记忆和会话全部找不到。
- 详见 `docs/workspace-isolation.md`。

#### 多 agent 默认开启（一拖 N：3 槽位 + 双评审）

**默认就是多 agent 模式**：一个任务也会起 3 个隔离的 agent —— 1 个干活，另外 2 个
作为助理**独立 review** 它的改动，两个都投 `PASS` 才算通过；任一 `FAIL` 必须带具体
issue，理由回灌给干活的 agent 返工（最多 `max_review_rounds` 轮，默认 5）。

设计依据（见 `docs/multi-agent.md`）：单 agent 上下文一长就失焦、目标走偏；把任务拆小、
把决策集中，每个 agent 只在自己边界清晰的范围里干活，牺牲一点调度开销换质量。

- 命令行：`code-agent "任务"` 直接走 3 槽位流程；多个任务 `code-agent "w1" "w2" "w3"`。
- REPL：直接输入提示词即可，同样走 3 槽位流程（1 个 work → 1 worker + 2 reviewer）。
- 关闭：`--no-multi-agent`，或 `config.yaml` 里 `multi_agent.enabled: false`。
- `--batch` / `--parallel` 保持单 agent 语义（除非显式加 `--multi-agent`）。
- **一拖 N 拆解**：`--decompose`（或 `multi_agent.decompose: true`）先让编排者把**一个**
  任务拆成若干窄子任务（各自带 `scope` 与 `dependsOn`），再交给 3 槽位流程跑；拆解结果
  解析失败就退回「整任务当一个 work」，不会让运行失败。
- **多仓库任务自动拆**：提示词里出现**两个及以上仓库**（已知仓库名或 `~/work/xxx` 这类
  路径）时**自动**拆成「每个仓库一个子任务」，不需要 `--decompose`；每个子任务带自己的
  `repo`、自己的工作区与上下文，worker 提示词里写明「只改这个仓库，不要碰别的仓库」——
  避免一个 agent 同时扛多个仓库的上下文互相污染。路由上多仓库任务也一律走多 agent。
- **什么时候用多 agent**：`--auto-route`（或 `multi_agent.auto_route: true`）把简单/单点
  问题交给单 agent，只有长任务 / 跨领域 / 跨仓库任务才走 3 槽位；`--multi-agent` /
  `--no-multi-agent` 永远优先于该启发式。
- **评审契约**：`VERDICT: PASS | FAIL | INCONCLUSIVE` + `CHECKS:` / `ISSUES:` /
  `BLOCKED_BY:` / `NEXT_PROBE:`（旧的 `VOTE: +1/-1` 仍兼容）。三条硬规则：
  只有 `PASS` 算通过（`INCONCLUSIVE` 不是通过）；**没有证据的 PASS 会被降级成
  `INCONCLUSIVE`**（无 check、无 `file:line`、无命令/测试计数）；`PASS` 与 `-1` 冲突时
  取保守结论。`INCONCLUSIVE` 走**探针分支**：用 reviewer 给的 `NEXT_PROBE` 重审同一份
  产出（不要求 worker 改代码），探针仍无法判定才回到返工路径。
- **返工无新信息即停**：worker 返工后产出与上一轮完全一致时直接停止（不再空转剩余轮次）。
- **依赖图**：work 可带 `dependsOn`；无依赖的并行跑，有依赖的等下一批；依赖未通过则
  阻塞下游（不拿缺失的输入硬跑），依赖成环会报错而不是死锁。
- **scope + 产物落盘**：work 可带 `scope`（如 `['kurama','gcusim']`），worker 提示词会
  声明边界；worker 把验证日志写到 `<isolationRoot>/artifacts/<workId>/`（在槽位工作区
  之外，reviewer 能读到），review 提示词明确「worker 的 summary 只是声明、不是证据」。
- **审计留痕**：每次运行写 `<isolationRoot>/trace/<sessionId>/{trace.jsonl,MARKDOWN.md,meta.json}`
  （事件：task_start/step_start/dispatch/return/review/retry/decision/artifact/task_end）。
  `code-agent --trace-show <sessionId>` 打印该次运行的 markdown + 统计 + 下一步动作；
  不带 id 则列出磁盘上的 trace。
- **通过（APPROVED）一定产出真实 patch**：finalize 会把槽位工作区的 diff 导出到
  `<isolationRoot>/patches/<workId>.patch` 并在结果里打印路径；工作区没有任何改动时
  不会报 APPROVED（报 `no changes in the isolated workspace — nothing to patch`）。
- **session id**：每次多 agent 运行都有自己的 session，启动时和退出时（含 Ctrl+C / `exit`）
  都会打印 `[SESSION] multi-agent session <id> — continue with \`code-agent --session <id>\``；
  `code-agent --session <id>`（或 `--resume`）会跳过已 approved 的 work、把剩下的重新排队继续跑。
- **退出时恢复终端**：独立运行时回到 canonical 模式（shell 换行/回显正常）；从 REPL 进入时
  退出后保持 raw 模式给 footer，且 TUI 占用屏幕期间 REPL 的 readline 不再抢 Ctrl+C（不会
  打印 `Goodbye!` 把 REPL 杀掉）。**被信号杀掉（`kill` / 非 raw 终端下的 Ctrl+C）时同样恢复**：
  离开备用屏、显示光标、复位滚动区域；否则 shell 里回车不再换行。TUI 停下后会把共享 stdin
  `resume()` 回来（`readline.close()` 会 `pause()` 它），否则 REPL 的输入行收不到按键。
- 详见 `docs/multi-agent.md`。

#### 底部固定行（状态 + 输入，永不被 agent 输出刷掉）

终端**最后一行**是固定 footer：`<状态> │ <提示符><输入>`。agent 的输出写在这一行之上并
**按终端正常滚动**，所以：

- 无论单 agent 还是多 agent，最后一行都不会被 agent 自己的打印冲掉；
- 滚出屏幕的输出**留在终端的 scrollback 里**：鼠标滚轮上/下可以翻看历史输出
  （早期版本用 DECSTBM 滚动区域把输出限制在最后一行之上，终端会把滚出区域的行走丢，
  scrollback 是空的 —— 滚轮只能看到最后一页，已改掉）；
- **键盘上下键翻输入历史**（bash 语义：即使已经敲了字，↑ 也总是上一条提交过的输入，
  ↓ 回到正在编辑的草稿；不再是 readline 的「前缀过滤搜索」）；
- 状态区实时显示 `Agent · running · <工具名> · 12s` 这类信息，长任务也能看出在跑什么；
- 输入区始终可编辑（readline 的行编辑 / Tab 补全照常工作），**光标停在 footer 的输入插入点**
  并显式 `ESC[?25h` 显示（被 kill 掉的全屏 UI 可能把光标藏起来，footer 每次渲染都会重新显示）；
- 多 agent 分屏 TUI 的最后一行同样是输入行，输入的内容会作为新的 work item 排进下一轮，
  `/quit` 在当前轮结束后取消。

#### 撤回错误的 `/btw` 提示（`/btw-undo`）

`/btw` 提示会写入三个地方，写错后不会自动消失：

1. 会话消息（渲染成一条 `[User intervention via /btw]: ...` 的 user 消息，**后续每个请求都会重放**）；
2. `extraSystemPrompt`（跨 `run()` 保留）；
3. 待注入队列（还没被 agent 消费的提示）。

`/btw-undo` 会把这些一起撤掉：

| 场景 | 处理 |
|---|---|
| 提示还在队列里（未送达模型） | 直接从队列移除，不进入上下文 |
| 提示已进入会话 | 按消息 id 精确删除该条 user 消息 |
| 提示还在 `extraSystemPrompt` | 剥掉对应片段，保留 skills 等其它内容 |
| 提示是 **取代型**（supersede） | 额外把被替换的**任务描述与任务锚点**还原回去 |
| 会话从磁盘恢复、没有记账 | 退回按 `[User intervention via /btw` 标记匹配删除 |

如果 agent 正在运行，撤回时会额外注入一条**撤回声明**让模型立刻停止遵循该提示
（声明不回引原文，避免把要删的内容又写回去）。

```text
[running - /btw to intervene] /btw-undo
[NOW] /btw-undo — removes previously injected /btw hints from the context
[BTW] Removed 1 injected hint(s) from the context:
    - "注意 用 tab 缩进"
[BTW] Told the running agent to disregard the withdrawn hint(s).
```

> 已被上下文压缩（compaction）汇总进摘要的提示无法逐条摘除，此时会明确提示
> "already compacted into a summary"，不会假装删除成功。

#### 多行输入

REPL 支持三种多行输入方式（`readline` 本身是"一行一个事件"，所以需要显式聚合）：

1. **直接粘贴**：粘贴的多行文本作为一个**整体**输入（一个任务 / 一条提示），
   不再被拆成 N 个任务。终端会把整块粘贴内容一次性写进 stdin，程序用 30ms
   的窗口把这些行聚合成一条逻辑输入；人手输入的相邻两行不会被误合并。
2. **行尾反斜杠续行**：行尾写 `\` 表示"下一行接着"，与 shell 习惯一致：

   ```
   Agent> 第一行内容 \
   ...> 第二行内容
   ```

3. **`/btw` 多行提示块**：单独输入 `/btw`（不带提示）进入 `btw>` 提示块，
   逐行输入后单独一行 `.` 发送；`Ctrl+C` 取消该块（不会退出程序）。

> 管道输入（`printf '/help\n/tasks\n' | code-agent`）保持"一行一条命令"的
> 语义不变，不受粘贴聚合影响。

#### 拖拽 / 粘贴附件：文件内容直接进提示词

终端**不会**把拖进来的文件传给你，它只是把**路径**打进 tty。code-agent 现在会
识别这个路径、把文件内容作为一个带标签的 `<attachment>` 块内联进提示词，
普通提示词和 `/btw <hint>` 都支持：

```
Agent> 帮我看看 /Users/me/err.log 为什么挂了
[ATTACH] /Users/me/err.log — text, 42 lines, 1.2 KB (content inlined)
[USER] 帮我看看 [attachment: /Users/me/err.log] 为什么挂了

<attachment path="/Users/me/err.log" kind="text" bytes="1234" lines="42" truncated="false">
…文件内容…
</attachment>
```

- **支持终端实际打出来的所有写法**（借鉴 codex `clipboard_paste.rs::normalize_pasted_path`）：
  裸路径 `/Users/me/a.log`、反斜杠转义空格 `/Users/me/My\ File.pdf`
  （macOS Terminal / iTerm2）、引号 `'/Users/me/My File.pdf'`（Konsole / Windows
  Terminal）、`file:///home/me/My%20File.pdf`（GNOME Terminal）、`~/…`、`./…`。
- **单独拖一个路径**（没有别的话）就能跑：以前这种输入以 `/` 开头，会被当成未知
  斜杠命令 `REFUSED`；现在会替换成 `[attachment: …]`，正常作为提示词发送。
- **目录**拖进来 → 内联目录列表（200 项上限）。**二进制/图片** → 只内联元数据
  （类型、字节数），不把字节丢进上下文。
- **大文件有上限**：单文件最多内联 16000 字符（头 10000 + 尾 5000，中间给出
  精确省略量）；超过 512 KiB 的文件只读头尾窗口，并提示可用
  `read_file` 的 offset/limit 继续读。
- **重复展开是 no-op**：`<attachment>` 块内和 `[attachment: …]` 占位符里的路径
  不会被再次扫描（否则文件内容里的 `/usr/bin/…` 会被误当成拖拽）。
- **`/btw` 的意图判定只看你自己的话**：附件内容里出现「改为」之类的词，不会让
  这条提示被误判成"取代任务"。

**SSH 连到远端机器时**（最常见也最痛的情况）：拖进来的路径是**本地**机器的路径
（例如 Windows 上的 `E:\code\vrtl\...\report.html`），远端进程读不到——终端只送了
路径字符串，没有任何终端协议能替你搬文件。此时 REPL 会说明原因，并给出**三条真的
能用**的路子（按路径形态给 PowerShell 还是 POSIX 语法）：

```
Ask> E:\code\vrtl\round_058_b06_maxbytes32\report\report.html
[ATTACH] E:\...\report.html not found on this host — nothing attached.
[ATTACH] this is an SSH session (from 10.0.0.7): a path dropped into the terminal is a LOCAL path, this host cannot read it.
[ATTACH] bring it over with the clipboard (paste the result back here — it is uploaded to this host):
[ATTACH]   [Convert]::ToBase64String([IO.File]::ReadAllBytes('E:\...\report.html')) | Set-Clipboard
[ATTACH] or scp it, then drop the remote path:  scp 'E:\...\report.html' ronghua@devhost:/tmp/
[ATTACH] or stream its text:  Get-Content -Raw 'E:\...\report.html' | ssh ronghua@devhost 'code-agent -'
[ATTACH] nothing was sent — the dropped path is not readable on this host.
```

**① 剪贴板桥接（推荐，任何终端都能用，零额外软件）**：在你自己的机器上跑那条
一行命令把文件 base64 放进剪贴板，然后在 REPL 里**直接粘贴**（Ctrl+V）。粘贴进来的
内容会被识别为上传载荷，写到**远端这台机器**的 `$(tmpdir)/code-agent-uploads/`
下（`<hash8>-<原文件名>` 或 `upload-<ts>-<hash8>.<ext>`），再作为一个普通附件内联
进提示词，同时给出真实路径（agent 后续可以用 `read_file` 或任何工具继续处理它）：

```
[ATTACH] clipboard payload (1.2 MB, base64) → /tmp/code-agent-uploads/a11d8356-report.html — text, 2.3 KB, 240 lines (content inlined)
```

- 识别形态：`data:<mime>[;name=<文件名>];base64,<载荷>`（整个输入），或**整段裸
  base64**（≥256 字符、严格字母表）。散文永远不会被误判；非 base64 的普通粘贴
  照旧当提示词。
- 想保留文件名，用 data URI 形式（`name=` 会用作文件名）：
  `"data:text/html;name=report.html;base64," + [Convert]::ToBase64String([IO.File]::ReadAllBytes('E:\...\report.html')) | Set-Clipboard`
- 上限 8 MiB（解码后）；更大的文件请走 ② `scp`。粘贴本身会走 pty，几 MB 的
  base64 粘进去会慢，几十上百 KB 是最舒服的区间。
- 二进制（截图/PDF/zip 等）也会落盘成真实文件，附件块只给元数据（不解字节进上下文），
  agent 可以在远端用对应工具处理。

**② `scp`**：文件大、或者本来就要留在远端时用；scp 完再拖远端路径即可。

**③ 直接把文本灌进来**：`ssh … 'code-agent -' < file`（PowerShell 用
`Get-Content -Raw … | ssh …`），或者干脆复制文本后在 REPL 里粘贴（多行粘贴本来就是
一条提示词）。

> 如果本地终端本身支持 ZMODEM / trzsz（如 tssh、MobaXterm、Tabby），`trz` 是另一条
> 现成的搬运路径；code-agent 没有内置它（它会抢 tty），这里只做说明。

**④ 零本地命令：直接把文件内容当文本粘贴**（文本类文件，最接近 Claude Code 的"直接粘贴"）

懒得开 PowerShell 时：在本地编辑器里 `Ctrl+A`、`Ctrl+C`，在 REPL 里直接 `Ctrl+V`。
多行粘贴本来就是**一条**提示词；如果粘贴内容**超过 16000 字符**（= 附件内联预算），
它会被当成一个文件块处理——落盘到远端、模型只拿到头 10000 + 尾 5000 字符 + 路径：

```
Ask> <把 150 KB 的 report.html 全文粘进来>
[ATTACH] large paste (151317 chars) → /tmp/code-agent-uploads/paste-1798008314414-4e5f7aa9.html — text, 2605 lines, 147.8 KB, truncated (content inlined)
[USER] [attachment: /tmp/code-agent-uploads/paste-1798008314414-4e5f7aa9.html]
```

模型看到头尾 + 一个**真实存在于远端**的路径，中间部分用 `read_file` / `grep`
自己翻。16000 字符以下的粘贴行为不变（一条提示词原样发送）。
限制：只有**文本**能这么搬（终端不会把剪贴板里的图片字节送进 pty，截图/PDF 还是
得走 ①②③ 或本地粘贴）。单次粘贴几十万字符会走 pty 传输，慢一些但可用。

如果输入里**只有**读不到的拖拽路径，这一轮不会发给模型（避免浪费一次推理）。
批量模式同样生效：`code-agent --batch /tmp/report.log` 会内联该文件。

#### 中途干预 `/btw`：提示 vs. 取代任务

agent 运行中发送 `/btw <指令>` 时会先**判断这条指令与正在执行的任务是否冲突**：

- **补充提示**（加约束、提醒、补充说明）：保留当前计划，提示注入到后续步骤。
- **取代任务**（改了目标 / 要求基于最新版本重跑 / 让当前工作作废）：立即
  `abort` 正在执行的工具调用（长构建、poll、CI 等待），丢弃当前计划，把新指令
  作为新任务重新规划——不会先把旧的长时间任务跑完再读这条指令。

判定顺序：先看确定性关键词（如「改为 / 改成 / 重来 / 重新执行 / 基于最新版本 /
算了 / 放弃 / instead / start over」→ 取代；「注意 / 记得 / 补充 / 另外 / note」
→ 提示），无法判定时再用一次轻量 LLM 调用评估。评估超时或失败一律**降级为提示**，
绝不误杀正在跑的工作。

系统会记录 `task-superseded` 信号到任务日志（`~/.agents/tasks/`），便于事后审计。

#### 防止"干到一半停在那里"：两道停滞守卫

长任务最常见的失败不是报错，而是**空转**。任务日志里实测到两种形态，各烧掉大量时间：

| 形态 | 实测证据 | 根因 |
|---|---|---|
| **验证乒乓** | 单任务 2109 轮验证 / 4723 步 / **8.28 小时**；17 个任务共约 **45 小时** | 每步只要调了工具就把验证预算重置为 0，于是"回答→验证→重跑同一个检查→回答"永不结束 |
| **重复同一动作** | 同一条命令原样重跑 **451 次 / 308 次 / 98 次**，输出逐字节相同 | 只有"连续无文字的工具调用"才被检测，而模型在重复之间**有输出文字**，守卫永不触发 |

现在有两道守卫：

1. **验证预算不再被重复动作重置**。只有"做了新事情"的步骤才刷新每轮验证预算；
   另有 `MAX_TOTAL_VERIFICATION_ROUNDS`（40）作为整轮硬上限，任何情况下都不会
   超过。正常任务（2 轮验证）完全不受影响。
2. **动作停滞检测**。同一工具 + 同一参数 + **同一结果**连续出现 6 次即判定停滞，
   直接停止并说明原因：

   ```text
   [AGENT] I have repeated the same action (run_terminal) 6 times and it returned
   an identical result each time, so nothing new is being learned. Stopping here
   instead of burning more steps. ...
   ```

   关键判据是**结果是否变化**：同一条命令但结果不同（poll 从 running 变 passed、
   构建报出新的错误）算**真实进展**，不会被误杀。`poll` 工具本身豁免——等待 CI
   时重复同一个调用是它的正常节奏。

对应信号：`verification-cap`、`stagnation`（可在 `--self-scan` 里看到）。

### 查看信息

```bash
agent-cli --profiles   # 列出所有配置 profile
agent-cli --skills     # 列出已加载的技能
agent-cli --help       # 显示帮助
```

### 批处理 / 定时任务（--batch）

`--batch` 为无交互（headless）模式：跑完任务即退出，**不需要 TTY**，并返回确定的
退出码，适合 cron / CI。配合 `--use-skill` 可让 agent 完整执行某个技能流程，
而不是写死一条 shell 脚本。

```bash
code-agent --batch \
  --mode agent \
  --use-skill caps-llvm-nda-daily \
  --mcp on --mcp-tools "add_gerrit_review,list_pipeline_runs,trigger_pipeline" \
  --cwd /home/ronghua.zhou/.agents/skills/caps-llvm-nda-daily \
  --batch-log   logs/daily.log \
  --batch-result logs/daily.result.json \
  --lock        logs/daily.lock \
  --batch-timeout 82800 \
  "按 SKILL.md 完整执行今天的流程"
```

| 参数 | 说明 |
|------|------|
| `--batch` | 无交互批处理模式，跑完即退出 |
| `--batch-log <file>` | 同时把全部输出追加写入该文件（便于 cron 留档） |
| `--batch-result <file>` | 写出 JSON 结果摘要（status/duration/taskLogId/error/lastAssistant） |
| `--batch-timeout <sec>` | 整体墙钟上限，0 = 不限制；超时退出码 124 |
| `--lock <file>` | 建议锁文件；已被其它进程持有时本次直接跳过（退出 0） |
| `--cwd <dir>` | 运行前切换工作目录 |
| `--step-timeout <ms>` | 覆盖单次工具调用超时（长任务可调大） |
| `--mcp <off\|on\|a,b>` | 加载 MCP 服务器（`on` = config.yaml + ~/.agents/mcp.json） |
| `--mcp-tools <a,b,c>` | 只暴露这些 MCP 工具（全局白名单，强烈建议） |

退出码：`0` 成功 / `1` 任务失败 / `2` 用法错误 / `124` 超时；`--lock` 被占用时跳过为 `0`。

#### 后台跑完的会话可以续跑（0.3.78 起）

`--batch` 结束时**会同交互模式一样把会话上下文写进 `<state>/sessions/`**，并把会话 id 打进
`--batch-result` 的 `sessionId` 字段和日志（`[BATCH] session: <id>`，打印在 `[BATCH] SUCCESS`
/`FAILED` 之前，父任务 grep 的末行仍是状态行）。所以后台跑完之后可以基于同一份上下文追加
提示词继续，而不是从零重来：

```bash
# 第一轮：后台跑完，记下 id（也在 --batch-result 的 sessionId 里）
code-agent --batch --batch-result logs/r.result.json "把今天的流程跑完"
# 输出： [BATCH] session: session_1796867726624_8ke9f3 — continue with ...

# 第二轮：同一个会话 + 新提示词（上下文、工具调用记录都带过来）
code-agent --batch --session session_1796867726624_8ke9f3 "CI 挂了，看下失败 job 继续修"

# 不想记 id：接当前目录最近一次会话
code-agent --batch --resume "接着上一步继续"
```

- 会话按**工作目录**归属：`--resume` 只取当前目录最近一次会话（`--cwd` 也会参与判定）；
  指定 `--session <id>` 可跨目录恢复。
- 续跑会**更新同一个 session 文件**（不新建），`--batch-result` 里返回的 `sessionId` 不变。
- 显式 `--session <id>` 找不到时报错退出 `1`，不会静默开一个空会话。
- 不想留会话（压测/CI 用一次性目录）：`--no-session-save` 或 `--state-dir /tmp/xxx`。
- 同一份上下文在交互模式下用 `--resume` / `/resume <id>` 也能打开——两者共用同一个会话库。

> 长任务（数小时）建议把长命令 `nohup ... &` 后台执行，再用内置 `poll` 工具
> 周期检查；agent 在 batch 模式下同样拥有 `poll` 工具。

#### `poll` 的等待上限（0.3.79 起）

单次 `poll` 调用最多等 **30 分钟**（`agent.poll_max_total_minutes`，可调），不再受
`task_timeout`（默认 10 分钟）的连带限制。之前 10 分钟的上限会让真实的 CI 等待中途被打断：

```
⏳ Still running — NOT a failure, just the end of this call's wait budget.
No attempt saw the target finish or die: 2 attempt(s) in ~570s ...
poll_budget_exhausted: call poll again to keep waiting
```

- 这行是**观察**，不是错误：没有任何一次查询看到目标"终结/死掉"，所以 agent 不允许据此收尾
  （最多驳回 3 次，之后才放行），必须继续 poll 或拿到终态。
- **等待间隔是递增的**：`initial_delay`（默认 60s）起，每次翻倍 —— 1 → 2 → 4 → 8 → 16 → 32 分钟，
  由 `max_delay`（默认 1920s = 32 分钟）封顶，`max_attempts` 决定查几次。
  **不要**写 `max_delay: 300` 这种等于 `initial_delay` 的值：那会把间隔变成固定 5 分钟，
  失去递增（历史 1500+ 次调用全是这种写法，所以"exponential backoff"一次都没生效；新版即使这么写
  也会被纠正成递增并在输出里提示）。想等更久就只调 `initial_delay`，或干脆省略 `max_delay`。
- 单次调用还受 `poll_max_total_minutes`（默认 30 分钟）限制：一轮 1+2+4+8+16 分钟正好覆盖，
  到点未出终态会返回 "⏳ Still running"，接着再发起一次 poll 即可。
- 想更快拿到结论：查**更细的粒度**（job 级状态 / 单用例结果），而不是整条 run 的汇总 status
  —— 汇总会被其它平台的超时 job 拖住（实测单轮 11 小时，目标 job 1.5–3 小时就有结论）。

定时任务示例（本机为 UTC，`0 18 * * *` = 北京时间 02:00）：

```cron
0 18 * * * /path/to/skill/run.sh >> /path/to/skill/logs/daily.log 2>&1
```

## MCP 工具（--mcp）

技能（如 `dolphin-mcp`、`caps-llvm-nda-daily`）会调用外部 MCP 工具。CLI 通过
`--mcp` 加载 MCP 服务器并把其工具注册为 agent 工具：

- `--mcp off` / 不传：只加载 `config.yaml` 的 `mcp_servers`（默认行为）；
- `--mcp on`：加载 `config.yaml` 的 `mcp_servers` **加上** `~/.agents/mcp.json`
  的 `mcpServers`（dolphin / opendisplay 等）；
- `--mcp dolphin,opendisplay`：只加载指定服务器。

部分网关工具极多（如 dolphin 约 180 个），建议用 `--mcp-tools a,b,c` 做全局白名单，
或在服务器配置里加 `tools: [...]` 逐服务器白名单：

```yaml
mcp_servers:
  dolphin:
    type: streamableHttp
    url: http://10.9.92.215:9666/mcp
    headers: { Authorization: "Bearer ..." }
    tools: [list_pipeline_runs, trigger_pipeline, add_gerrit_review]
```

> MCP 加载失败为**非致命**：只会打印告警并继续，不会中断本次运行。

## Skills 支持

CodeAgent 支持 Cursor 兼容的 SKILL.md 技能文件。技能提供特定领域的专业知识，
自动注入到 Agent 的系统提示词中。

### 技能目录

默认扫描以下目录：

```yaml
skills:
  - ~/.cursor/skills
  - ~/.cursor/skills-cursor
  - .cursor/skills
```

### 使用技能

```bash
# 列出可用技能
agent-cli --skills

# 激活特定技能执行任务
agent-cli --use-skill cpp-forge "compile and fix all warnings"
agent-cli --use-skill code-review-excellence "review the latest changes"
```

### 自定义技能

创建目录结构：

```
~/.cursor/skills/my-skill/
  SKILL.md
```

SKILL.md 格式（推荐使用完整的前置元数据，支持自动匹配）：

```markdown
---
name: my-skill
description: Description of what this skill does
whenToUse: Situations the skill applies to (used for self-matching)
trigger:
  - trigger-keyword-1
  - trigger-keyword-2
disable-model-invocation: false
user-invocable: false
---

# My Skill

Detailed instructions for the agent when this skill is active...
```

- `name`：小写 kebab-case（如 `cpp-forge`）
- `description`：一句话说明技能用途和调用时机（必需）
- `whenToUse`：可选的适用场景说明，帮助 Agent 自匹配
- `trigger`：可选的触发关键词列表，命中任务时自动激活并注入完整内容
- `disable-model-invocation` / `user-invocable`：调用权限标记

### 技能封装（Meta-Skill：skills of skills）

CodeAgent 内置了从 `dsh-run2skill` 移植的技能封装逻辑，让 Agent 自己就能
创建、去重和发布规范的 SKILL.md，实现"技能的技能"：

- **规范渲染**：`renderCanonicalSkill` 按统一契约（name/description/whenToUse/trigger/invocation）
  渲染 SKILL.md，非法名称、缺少描述、内容无标题等都会在写入前被拒绝。
- **技能目录**：`skill_catalog` 工具快照所有已加载技能；传入 `query` 时按
  相关性排序（拉丁词 + 中文二元组模糊匹配），提示 `COVERED` / `PARTIAL` / `UNRELATED`。
- **去重召回**：创建前先召回已有技能，避免重复造轮子——`COVERED` 应更新旧技能，
  `PARTIAL` 应合并扩展，`UNRELATED` 才新建。
- **发布**：`create_skill` / `update_skill` 将技能原子写入 `{skills 目录}/{name}/SKILL.md`，
  默认不覆盖已存在技能。

```bash
# 在会话中直接让 Agent 管理技能库
Agent> 把刚才的提交流程保存成一个 skill
Agent> 查一下有没有和"提交代码"相关的技能   # Agent 会调用 skill_catalog
```

## Rules 支持

自动加载 Cursor 兼容的 `.mdc` 规则文件。标记为 `alwaysApply: true` 的规则
会自动注入到每次对话中。

规则目录：

```yaml
rules:
  - ~/.cursor/rules
  - .cursor/rules
```

## MCP (Model Context Protocol) 支持

CodeAgent 支持通过 MCP 协议扩展工具能力。在 `config.yaml` 中配置 MCP 服务器：

```yaml
mcp_servers:
  filesystem:
    command: npx
    args:
      - -y
      - "@modelcontextprotocol/server-filesystem"
      - /path/to/workspace

  github:
    command: npx
    args:
      - -y
      - "@modelcontextprotocol/server-github"

  custom-api:
    url: http://localhost:3000/mcp
```

每个 MCP 服务器提供额外的工具，agent 可以在对话中调用它们。

## 共享记忆（tdai_agent_mem）支持

CodeAgent 支持接入 [tdai_agent_mem](https://github.com/Tencent/TencentDB-Agent-Memory)
多机/多 Agent 共享记忆中心。开启后：

- **自动召回**：每次任务开始前，按 Memory 分级召回相关记忆注入系统提示词
  - L1（原子事实）`searchAtomic` → `<relevant-memories>`（**按工作区目录隔离**，见下）
  - L2（场景索引）`scenario/ls` → Scenario Index（跨项目，不做隔离）
  - L3（用户画像）`core/read` → `<user-persona>`（跨项目，不做隔离）
  - L0（原始对话）**不参与自动召回**，只能由模型主动调用工具检索
- **自动捕获**：每次任务结束后，把本轮对话写入 L0（`conversation/add`），
  记忆中心的后台流水线会自动把 L0 蒸馏为 L1 → L2 → L3，实现多机共享
- **记忆工具**：注册 `tdai_memory_search`（L1 搜索）、`tdai_conversation_search`
  （L0 对话搜索）—— 两者**都按工作区隔离**；`tdai_read_file`（读取 L2/L3 文件）、
  `tdai_memory_write`（按 l1/l2/l3 分级写入；写 L1 时自动打上工作区标签）

### L0 / L1 工作区隔离

多条流水线/多个项目共用同一个记忆中心时，A 项目的事实不应该泄漏到 B 项目。
因此 **L0（原始对话轮次）与 L1（原子事实）都会按工作区目录隔离**，L2/L3 仍然跨项目：

- **打标签**：捕获 L0 时把当前工作区绝对路径写入 `task_id` 字段
  （已实测 `/v3/conversation/add` 会落库，`/v3/conversation/search`、
  `/v3/atomic/search` 均支持按 `task_id` 精确过滤），同时在**用户与助手两条消息**
  的行首都写入可读标记 `[workspace:<绝对路径>]`；通过 `tdai_memory_write` 写 L1 时
  同样写入 `task_id` 并追加一行标记到 `background`。
- **一个实测细节**：`/v3/conversation/search` 的回包**不回传 `task_id`**
  （只有 `/v3/conversation/query` 回传），所以客户端会把"按标签查询"返回的轮次
  用**查询时用的那个标签**补写 `task_id` 再进入统一过滤 —— 这样没有标记的助手轮次
  在 strict 下也不会被误伤；正文里只是"提到"标记语法的内容不会被当成标签
  （标记只在一行开头才生效）。
- **召回规则**（L0 与 L1 完全一致）：
  - 工作区目录**完全相同** → 完整召回该工作区的记忆；
  - 两个目录是**父子关系**（当前目录是标签目录的子目录，或反之）→ 互相召回；
  - **兄弟目录**（不存在父子关系）→ 不召回对方的记忆；
  - 完全没有标签的历史数据 → 由 `workspace_scope` 决定（默认 `strict` 不召回）。
- **实现方式**：召回时先按"当前目录 + 各级父目录"分别做
  `task_id` 精确查询，再叠加一次不限标签的过量召回（覆盖子目录与无标签数据），
  合并去重后统一按工作区规则过滤：L1 按相似度取 top-N，L0 按相似度 + 时间排序取 top-N。

```yaml
memory:
  workspace_scope: strict   # strict(默认) | loose | off
  workspace_dir: ""         # 可选，绝对路径；默认取进程工作目录
```

- `strict`（默认）：只召回"打过标签且与本工作区相同/父子"的记忆，无标签的隐藏；
- `loose`：打过标签的仍按规则隔离，无标签的历史数据保持可见（向后兼容）；
- `off`：完全不做工作区过滤（旧行为）。

CLI 启动时会打印生效的作用域与目录，例如
`L1 workspace scope: strict @ /work/ronghua.zhou/code/code-agent`；
召回时若有其它工作区的记忆被隐藏，会打印
`[memory] L1 workspace scope (strict) [...]: hid N memory(ies) tagged to other workspaces`；
两个检索工具在输出末尾也会附一行 withheld 说明。

### 配置方式一：config.yaml（推荐）

```yaml
memory:
  enabled: true
  endpoint: http://10.9.114.25:8420   # Memory 内核 / gateway 地址
  api_key: sk-mem-xxx                 # 你的用户 key（sk-mem-...）
  service_id: default                 # 实例 ID（x-tdai-service-id）
  username: zrh                       # 记忆平台上的用户名
  team_id: team-xxx
  agent_id: agt-xxx
  user_id: usr-xxx
  session_id: ""                      # 可选；留空则按工作目录聚合
  recall: true                        # 任务前自动召回（默认 true）
  capture: true                       # 任务后自动捕获 L0（默认 true）
  workspace_scope: strict             # L0/L1 工作区隔离：strict | loose | off
  workspace_dir: ""                   # 可选；默认取进程工作目录
```

### 配置方式二：MCP 配置（~/.agents/mcp.json）

用户名与凭据也可以写在 `~/.agents/mcp.json` 的 `mcpServers.tdai_agent_mem` 条目：

```json
{
  "mcpServers": {
    "tdai_agent_mem": {
      "type": "streamableHttp",
      "url": "http://10.9.114.25:8420",
      "headers": {
        "Authorization": "Bearer sk-mem-xxx",
        "X-Tdai-Service-Id": "default",
        "X-Tdai-User-Key": "sk-mem-xxx"
      },
      "username": "zrh",
      "teamId": "team-xxx",
      "agentId": "agt-xxx",
      "userId": "usr-xxx"
    }
  }
}
```

记忆服务不可用时所有操作静默降级（fail-open），不会影响主流程。

## LLM 可观测性（Langfuse Tracing）

接入 [Langfuse](https://langfuse.com) 后，每次 agent 运行都会作为一条 trace 上报：

```
agent-task（根，输入=用户消息，输出=最终答复）
└─ agent-step-N（每次 ReAct 迭代）
     ├─ llm-call（generation：模型名、采样参数、输入消息、token 用量）
     └─ tool:<name>（tool：参数、结果、失败时 level=ERROR）
└─ subagent: <任务>（--parallel 并行子代理，类型为 agent，出现在 Agent Graph 中）
```

- **成本/用量**：每次 generation 都带 `model` + `usageDetails(input/output/total)`，
  Langfuse 据此自动计算费用并支持模型对比
- **归因**：trace 上带 `user.id`（`$USER`）、`environment`、`release`（agent 版本），
  tags 含模式 / provider / 模型，可按用户、环境、模型过滤
- **隐私**：所有上报字符串都会自动脱敏（`sk-*`、Bearer、JWT、`api_key=` 等）；
  `capture_content: false` 时只上报名称、模型、token、耗时与错误级别，**不上报任何
  prompt / 输出 / 工具参数**
- **fail-open**：Langfuse 不可达、SDK 缺失或 key 错误都不会影响 agent 正常运行

### 配置方式一：环境变量（优先级最高）

```bash
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_BASE_URL=https://cloud.langfuse.com   # 美国区：https://us.cloud.langfuse.com
```

### 配置方式二：config.yaml

```yaml
tracing:
  enabled: true
  public_key: pk-lf-xxx
  secret_key: sk-lf-xxx
  base_url: https://cloud.langfuse.com   # 或自建部署地址
  environment: local                     # 部署环境分组
  release: 0.3.39                        # 默认取 agent 版本号
  capture_content: true                  # false = 只上报元数据，不带任何内容
  user_id: zrh                           # 默认取 $USER
  tags:
    - code-agent
```

### 命令行开关

```bash
code-agent --tracing off "task"     # 本次运行关闭 tracing
code-agent --tracing on  "task"     # 本次运行强制开启（覆盖 config.yaml 的 enabled: false）
```

启动时会打印一行状态，便于确认是否真的生效：

```
[TRACING] Langfuse tracing enabled: Langfuse https://cloud.langfuse.com env=local (content=full)
```

未配置 key 时打印 `[TRACING] off — no Langfuse API keys ...`，不影响使用。

> 说明：依赖 `@langfuse/tracing` / `@langfuse/otel` / `@opentelemetry/sdk-trace-node`
> （当前 SDK 世代，非已废弃的 v3 `langfuse` 包）。它们在构建时被标记为 external 并按需
> 懒加载，未安装时 tracing 自动降级为空操作。

## 自演化（Agent 自己找缺陷、自己发布修复）

把 RSI-Harness 的 **harness-rsi** 方法移植过来：*以历史记录为证据、事实与解释分离、
有界读取、先讲方案再落笔、发布必须过机器校验闸门*。区别在于这里的对象是 code-agent
自己的源码。

### 证据：`agent_self_scan` / `--self-scan`

读取 `<agent home>/tasks/*.json`（每次任务都会写的执行日志），返回**事实**：

- **按归一化错误聚合的失败**：`count` 是重复次数。同一缺陷发生 40 次是**一行**，
  不是 40 条发现（id、数字、引号参数、绝对路径都会被归一化掉）
- **工具直方图**：调用数、失败数、失败率、最坏耗时
- **运行信号**：用户中途 `/btw` 纠偏、保底模型切换、上下文压缩重试、推理死循环、
  步数上限、模型编造的工具名、**验证轮次上限**、**动作停滞** —— 这些是"没报错但也不对"的证据
- **最贵/最慢的任务**：时间与 token 实际花在哪

不返回 transcript，不做排序、不给结论 —— 排序是解释，解释是 reviewer 的活。

```bash
# 不需要 LLM 调用，直接看证据（默认窗口取配置）
code-agent --self-scan 30
```

### 发布：`agent_release`

机械步骤不让模型即兴发挥：

```
版本号 +1 → npm run typecheck / test / pack → 冒烟新构建产物 → git commit →（可选）push
```

**故障即中止**：测试红就绝不产生 commit；commit 前中止会把 `package.json` 版本改回去，
不留半发布状态；全程不使用 `--force` / `--amend` / `--no-verify`；push 需要显式开启。
实际跑过的每一步会作为 `Verified-by:` trailer 写进 commit message。

### 配置

```yaml
self_update:
  enabled: true            # 注册 agent_self_scan（只读，默认开）
  allow_release: false     # 注册 agent_release（会写仓库、产生 commit），默认关
  allow_push: false        # 允许 push（需 allow_release: true）
  evidence_days: 14        # 证据回看窗口
  evidence_tasks: 200      # 最多扫描多少个任务日志（取最新）
  remote: origin
  release_scripts: ["typecheck", "test", "pack"]
  install_command: ""      # 可选：脚本之后再跑一条命令（如 npm link）
```

启用后会向系统提示词注入方法论（是否允许发布也会如实写进去），完整方法见
[`docs/self-evolve.md`](docs/self-evolve.md)。

典型用法：先看一眼证据，再让 agent 走一遍完整流程

```bash
code-agent --self-scan 30
code-agent "根据你自己最近 30 天的运行证据，找出一个真实缺陷并修复它，先用 dry_run 验证发布流程"
```

> 边界：证据来自任务日志，因此"答案错误但没报错"的缺陷它看不见；自演化会改代码，
> 所以 `allow_release` 默认关闭。

## 分发

### 通过 GitHub Releases 分发（推荐）

推送 git tag 即可自动触发 GitHub Actions 生成 Release：

```bash
# 1. 更新版本号
npm version patch   # 0.2.0 -> 0.2.1（修复）
# 或 npm version minor  # 0.2.0 -> 0.3.0（新功能）
# 或 npm version major  # 0.2.0 -> 1.0.0（重大变更）

# 2. 推送 tag
git push origin --tags
```

CI 自动完成：构建 -> 打包 tgz -> 创建 GitHub Release -> 发布到 GitHub Packages (npm)。

用户安装：`npm install -g https://github.com/zhouronghua/code-agent/releases/latest/download/zhouronghua-code-agent-x.y.z.tgz`

### 通过 GitHub Packages (npm registry) 分发

包名作用域 `@zhouronghua`，registry 为 `https://npm.pkg.github.com`：

```bash
# 本地手发（需要 write:packages 权限的 PAT）
export NODE_AUTH_TOKEN=<YOUR_GITHUB_PAT>
npm publish

# 安装
npm config set @zhouronghua:registry https://npm.pkg.github.com
npm install -g @zhouronghua/code-agent
```

> 推 tag 时 `release.yml` 的 `publish-github-packages` job 会自动发布，无需手工执行。
> 如需同时发布到公共 npmjs.com，需在仓库 Secrets 中配置 `NPM_TOKEN` 并恢复对应 job。

### 单文件分发

最轻量的分发方式，只需 1 个文件 + 1 个配置模板：

```bash
npm run build:release
# 将以下文件发给对方：
#   build/agent-cli.js         (44 KB, 可执行)
#   config.template.yaml       (1.7 KB, 配置模板)

# 对方运行：
cp config.template.yaml config.yaml
# 编辑 config.yaml 填入 API key
node agent-cli.js "your task"
```

## 快速上手（收到安装包后）

```bash
# 1. 安装（从 GitHub Releases 或 GitHub Packages）
npm install -g @zhouronghua/code-agent

# 2. 创建配置（全局，只需一次）
mkdir -p ~/.agents
code-agent --help   # 查看模板位置
# 从安装包复制模板：
cp $(npm root -g)/@zhouronghua/code-agent/config.template.yaml ~/.agents/config.yaml

# 3. 编辑配置，填入你的 API key
vi ~/.agents/config.yaml
# 修改 active_profile 和对应 profile 的 api_key

# 4. 验证
code-agent --profiles    # 查看可用 profile
code-agent --skills      # 查看可用技能

# 5. 开始使用
code-agent "write a hello world in Python"
code-agent --mode plan "design a REST API"
code-agent --mode ask "explain the project structure"
```

## 系统要求

- Node.js >= 18.0.0
- 至少一个 LLM API 密钥（OpenAI / Anthropic / Ollama / 或其他 OpenAI 兼容服务）
