# 终端拖拽附件（drag & drop attachment）

> 状态：已实现（0.3.91）。代码：`src/vs/workbench/contrib/agent/common/agentAttachments.ts`，
> 接入：`vs-core/node-runtime/main.ts`，单测：`tests/attachments.test.ts`，
> PTY 端到端：`tests/e2e-attach-pty.py`。

## 1. 问题：终端拖拽只是"打路径"

拖文件进终端时，终端模拟器**不会**把文件内容交给进程，只会把**路径文本**写进 tty。
写法还因模拟器而异：

| 终端 | 拖拽插入的文本 |
|---|---|
| macOS Terminal / iTerm2（无空格） | `/Users/me/a.log` |
| macOS Terminal / iTerm2（有空格） | `/Users/me/My\ File.pdf` |
| Konsole / Windows Terminal | `'/Users/me/My File.pdf'` / `"C:\…"` |
| GNOME Terminal | `file:///home/me/My%20File.pdf` |

改动前 code-agent 的两种坏结果：

1. **拖一个文件就直接被拒**。`/Users/me/a.log` 以 `/` 开头，`splitCommand` 把它当
   未知斜杠命令 → `REFUSED: unknown command "/users/me/a.log" — type /help for the list`。
   最常见的拖拽手势根本发不出去。
2. **写在句子里也只是"提示 agent 去读"**。agent 要额外花一次 `read_file` 工具调用；
   而 SSH 连到远端机器时**根本读不到**——路径是本地笔记本上的路径。

## 2. 借鉴：其他 CLI 怎么做

- **codex**（`codex-rs/tui/src/clipboard_paste.rs::normalize_pasted_path`）把上面那张表
  里的写法统一归一化：去掉引号、解码 `file://` URI、还原 `\ `、展开 `~`，然后把
  路径当作**附件**而不是普通文本送进模型。
- **Claude Code** 文档里同样是"把图片拖进提示词"，实现也是从拖入的路径读文件。

两者都是"路径 → 附件"。差别在 payload：code-agent 的消息内容只有纯字符串
（`IMessage.content: string`，没有 image part），所以这里的附件是**内联文本块**。

## 3. 实现

### 3.1 归一化（纯函数，全部可单测）

- `decodeFileUri()`：`file:///home/me/My%20File.pdf` → `/home/me/My File.pdf`
  （去 `file://`、去 `localhost`、`decodeURIComponent`）。
- `looksLikePath()`：`/` 开头**必须有第二个 `/`** 才算路径，因此 `/help`、`/btw`、
  `/mode` 这些单斜杠命令不会被误判成文件（未知命令 `/frobnicate` 也照旧走拒绝路径）。
  `~/`、`./`、`../`、`C:\`、`file://` 直接算路径；**裸文件名 `a.log` 不算**
  （避免把普通文字当附件）。
- `findPathTokens()`：手写扫描器。引号只在 token 起始位置才开始（所以 `it's /tmp/a.log`
  里的撇号不会吞掉后面的路径）；反斜杠只对 shell 特殊字符（空格、引号、`()&;…`）算转义，
  Windows 的 `C:\Users\me\a.txt` 保留反斜杠；同时记录 `unambiguous`（引号 / 转义 /
  `file://` 说明这token是**拖进来的**，而不是手打的）。
- `isCommandLine()`：`/word`（单斜杠）形式才跳过展开，`/task /tmp/log` 的参数保持原样。

### 3.2 附件块

```
<attachment path="/Users/me/err.log" kind="text" bytes="1234" lines="42" truncated="false">
…文件内容…
</attachment>
```

- 正文里的 token 换成 `[attachment: /abs/path]`，句子读起来还是人话；路径单独一行时
  提示词以 `[attachment: …]` 开头，**不再以 `/` 开头**，所以不会被当成命令。
- `kind`：`text` / `directory`（内联列表，200 项上限，子目录带 `/`）/ `binary`
  （只给元数据，自闭合标签，不把二进制字节灌进上下文）。二进制判定用 git 的规则：
  前 8 KiB 里出现 NUL 字节。
- 上限：`maxChars=16000`（头 10000 + 尾 5000），复用 `agentResultRetention.retainResult`
  做头尾保留并给出**精确省略字符数**；超过 `maxBytes=512 KiB` 的文件只读头尾两个窗口
  （`readBytes(path, offset, len)`），省略量按字节给出，并提示可用 `read_file`
  的 offset/limit 继续读。
- **幂等**：`protectedRanges()` 把 `<attachment …>…</attachment>` 与 `[attachment: …]`
  区间保护起来，附件内容里的 `/usr/bin/env` 之类**不会**被二次当成拖拽。单测直接断言
  `expandAttachments(expandAttachments(x).prompt)` 不再新增附件、prompt 不变。

### 3.3 接入点（main.ts）

| 入口 | 行为 |
|---|---|
| `dispatchInput()` | 非命令行输入**先展开再分类**：裸拖路径因此不再被 `decideRunningLine` 当成未知命令；运行中拖路径则正常进入 `buffer` 队列 |
| `handleBtw()` / 空闲 `/btw <hint>` / 队列里的 `/btw` | 只展开 hint；`injectBtwHint(hint, { classifyText })` 用**用户自己的话**判 intent，附件内容不参与（否则日志里一个「改为」就会把提示判成 supersede） |
| `--batch` / `--parallel` | 同样展开（`code-agent --batch /tmp/report.log`） |
| 只有读不到的拖拽路径 | 直接不发送（`suppressed`），避免白烧一轮推理 |

### 3.4 SSH：本地路径问题

`sshSessionInfo(process.env)` 读 `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`。路径在本机
不存在，且（是拖拽形态 / 纯路径输入 / 处于 SSH 会话）时打印：

```
[ATTACH] /Users/me/My Shot.png not found on this host — nothing attached.
[ATTACH] this is an SSH session (from 10.0.0.7): a path dropped into the terminal is a LOCAL path, this host cannot read it.
[ATTACH]   copy it over, then drop the remote path:  scp '/Users/me/My Shot.png' ronghua@devhost:/tmp/
[ATTACH]   or send the text directly:  ssh ronghua@devhost 'code-agent -' < '/Users/me/My Shot.png'   (or paste the content — a bracketed paste becomes ONE prompt)
```

（`scp` 的目标主机取 `os.hostname()` + `$USER`，按实际 ssh 别名替换即可。）

**诚实边界**：SSH 会话里远端进程没有任何通道去读本地文件——终端只送了路径字符串。
所以这里能做的只有：**本机存在就内联**（同一路径、或 NFS/共享 home 场景直接可用）、
**不存在就把原因和两条真正可行的命令说清楚**（`scp` 过来 / `ssh … 'code-agent -' < file`
复用现有连接，或直接粘贴文本——多行粘贴本来就是一条提示词）。

## 4. 验证

```bash
npm run typecheck
npm run test:attachments                                     # 127 项断言
npm run test:multiline && npm run test:repl && npm run test:btw && npm run test:btw-undo
npm run build && CLI_JS=build/agent-cli.js python3 tests/e2e-attach-pty.py   # 真 PTY 4 个场景
```

PTY 场景覆盖：裸拖路径当提示词（回归：以前是 REFUSED）、句子里带路径、
`/btw <路径>`、拖入不存在的路径不发请求。手工还验了带空格的
`/tmp/…/My\ File.txt`（反斜杠转义）与 `SSH_CONNECTION` 下的提示文案。
