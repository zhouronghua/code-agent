# 终端拖拽附件（drag & drop attachment）

> 状态：已实现（0.3.91 拖拽识别 / 0.3.92 剪贴板桥接 / 0.3.93 大段粘贴落盘）。
> 代码：`src/vs/workbench/contrib/agent/common/agentAttachments.ts`（本机文件 → 附件）、
> `agentClipboardAttachment.ts`（跨 SSH 的剪贴板传输 + 本地命令提示 + 大粘贴命名），
> 接入：`vs-core/node-runtime/main.ts`，单测：`tests/attachments.test.ts`、
> `tests/clipboard-attachment.test.ts`，PTY 端到端：`tests/e2e-attach-pty.py`。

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
| 剪贴板载荷（`data:` URI / 裸 base64） | 在 `expandInputAttachments()` **最前面**判定（先于路径扫描，避免 base64 里的 `/` 被当成路径），写盘后按普通附件处理 |

### 3.4 SSH：本地路径问题 + 剪贴板桥接

`sshSessionInfo(process.env)` 读 `SSH_CONNECTION` / `SSH_CLIENT` / `SSH_TTY`。路径在本机
不存在，且（是拖拽形态 / 纯路径输入 / 处于 SSH 会话）时打印按路径形态（Windows →
PowerShell，POSIX → sh）给出的三条路子：

```
[ATTACH] E:\code\vrtl\round_058_b06_maxbytes32\report\report.html not found on this host — nothing attached.
[ATTACH] this is an SSH session (from 10.0.0.7): a path dropped into the terminal is a LOCAL path, this host cannot read it.
[ATTACH] bring it over with the clipboard (paste the result back here — it is uploaded to this host):
[ATTACH]   [Convert]::ToBase64String([IO.File]::ReadAllBytes('E:\...\report.html')) | Set-Clipboard
[ATTACH] or scp it, then drop the remote path:  scp 'E:\...\report.html' ronghua@devhost:/tmp/
[ATTACH] or stream its text:  Get-Content -Raw 'E:\...\report.html' | ssh ronghua@devhost 'code-agent -'
```

**诚实边界**：SSH 会话里远端进程没有任何通道去 `open()` 本地文件——终端只送了路径
字符串，没有任何终端协议替你搬字节，远端也通常无法反向连回笔记本（没 sshd、没凭据、
可能还没路由）。唯一确定能跨边界的东西是**用户自己的剪贴板**（粘贴 = pty 上的字节）。

所以真实的解法是 **clipboard bridge**（`agentClipboardAttachment.ts`）：

1. 用户在本地跑那条一行命令，把文件 base64 放进剪贴板
   （Windows：`[Convert]::ToBase64String([IO.File]::ReadAllBytes('E:\…')) | Set-Clipboard`;
   macOS/Linux：`base64 '…' | pbcopy` / `| xclip -selection clipboard`）。
2. 在 REPL 里粘贴 —— 粘贴内容作为字节流到达远端，`parseClipboardPayload()` 只认两种
   形态：整段 `data:<mime>[;name=…];base64,<载荷>`，或整段**裸 base64**
   （≥256 紧凑字符、严格字母表、长度 4 的倍数）。散文永远不会被误判；非 base64 的
   普通粘贴照旧当提示词（多行粘贴本来就是一个 prompt）。
3. `saveClipboardUpload()` 解码后写到 `os.tmpdir()/code-agent-uploads/`
   （`<hash8>-<给定文件名>` 或 `upload-<ts>-<hash8><ext>`，扩展名按 mime → magic →
   文本嗅探推导），然后**当成一个普通本机文件**再走 `expandAttachments()`：
   文本内联进提示词，二进制只给元数据，但**文件已经真实存在于远端**，agent 可以用
   `read_file` 或任何工具继续处理它。
4. 上限 8 MiB（解码前先用算术长度拦截，不会真的解开超大载荷）；超限会明确拒绝并
   建议走 `scp`。

其余两条路（`scp` 过来 / `ssh … 'code-agent -' < file` 或 `Get-Content -Raw … | ssh …`）
仍作为大文件与纯文本场景的备选打印出来。trzsz/ZMODEM（tssh、MobaXterm、Tabby 自带）
是社区另一条现成路径，但会抢 tty，code-agent 不内置，只在文档里说明。

### 3.5 零本地命令：大段文本粘贴落盘（`LARGE_PASTE_ATTACH_MIN_CHARS`）

剪贴板桥接需要用户在本地跑一行 base64 命令。不想跑命令时，文本文件还有一条完全
不需要本地工具的路：**在编辑器里 Ctrl+A/C，在 REPL 里 Ctrl+V**。多行粘贴本来就聚合
成一条输入（0.3.x 多行输入机制），`expandInputAttachments()` 在路径扫描之前判断长度：

- `input.length < 16000` → 行为不变（一条提示词原样发送）；
- `>= 16000`（`LARGE_PASTE_ATTACH_MIN_CHARS`，等于附件内联预算）
  → `savePastedBlock()` 写到 `$(tmpdir)/code-agent-uploads/paste-<ts>-<hash8>.<ext>`
  （`.html` 由文本嗅探决定，其余 `.txt`），再走普通附件流程：
  头 10000 + 尾 5000 字符内联 + **远端真实路径**，模型可以 `read_file`/`grep` 补齐中段。

实测 151 KB 的 HTML 报告粘贴：一条任务、文件落盘成 `paste-…html`、prompt 约 30 KB
（含上下文），中段确实没进上下文但可通过路径读取。

**限制**：只有文本能走这条路——终端不会把剪贴板里的图片/PDF 字节送进 pty。

## 4. 验证

```bash
npm run typecheck
npm run test:attachments                                     # 127 项断言
npm run test:clipboard                                       # 72 项断言（剪贴板桥接 + 大粘贴）
npm run test:multiline && npm run test:repl && npm run test:btw && npm run test:btw-undo
npm run build && CLI_JS=build/agent-cli.js python3 tests/e2e-attach-pty.py   # 真 PTY 7 个场景
```

PTY 场景覆盖：裸拖路径当提示词（回归：以前是 REFUSED）、句子里带路径、
`/btw <路径>`、拖入不存在的路径不发请求、粘贴 `data:` URI 落盘成 `.html` 附件、
粘贴裸 base64 落盘成附件、**20 KB 文本粘贴落盘成 `paste-…` 附件且中段没进上下文**。
手工还验了带空格的 `/tmp/…/My\ File.txt`（反斜杠转义）、`SSH_CONNECTION` 下 Windows
路径（`E:\…\report.html`）的 PowerShell 提示文案，以及 151 KB HTML 粘贴。
