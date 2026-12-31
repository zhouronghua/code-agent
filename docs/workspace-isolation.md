# 每次改代码都在独立工作区里做（per-run workspace）

> 需求原话：**「每次需要修改代码的时候，都是创建一个工作区目录，基于当前仓库 clone 一份到
> 工作区，并在工作区做相关的修改、编译和测试，避免多个 agent 使用同一个目录时的相互影响」**

## 1. 行为

每次运行（交互 REPL、`--batch`、以及多 agent 的每个槽位）在**动手之前**先建一个工作区：

```
~/.agents/workspaces/<repo>-<hash>/<YYYYMMDD-HHMMSS>-<rand6>/     ← 本次运行的工作区
~/.agents/workspaces/<repo>-<hash>/patches/<工作区名>.patch        ← 退出时导出的 diff
```

- 工作区是**当前仓库的 clone**（`git clone --local`，对象硬链接，便宜），保留 `.git`，
  所以 agent 在工作区里照样能 `git diff` / `git commit` / push。
- agent 的**所有**工具（`read_file` / `write_file` / `edit_file` / `search_text` /
  `search_files` / `run_terminal` / `poll`）都以工作区为工作目录；系统提示里的
  `Current working directory` 也是工作区。
- **启动时所在的仓库目录不会被写**：不产生 untracked 文件、不动 index、不动 HEAD、
  不产生构建产物。两个 agent（或同一仓库的两次运行）因此不会互相踩。
- 退出时打印工作区路径 + patch 路径，并给出 `git -C <原仓库> apply <patch>` 一行命令。

```
[WORKSPACE] run: clone of /work/me/repo
  dir:    /home/me/.agents/workspaces/repo-1a2b3c4d/20261231-101500-a1b2c3
  base:   5d410a6f1c2b
  carried 2 uncommitted file(s): src/a.ts, notes.md
  the repo you launched in is NOT modified; edits/builds/tests happen in the workspace
...
Workspace: /home/me/.agents/workspaces/repo-1a2b3c4d/20261231-101500-a1b2c3
Patch:     /home/me/.agents/workspaces/repo-1a2b3c4d/patches/20261231-101500-a1b2c3.patch
Apply:     git -C /work/me/repo apply /home/me/.agents/workspaces/.../20261231-101500-a1b2c3.patch
```

## 2. 为什么是 clone，而不是「就在仓库里改」

| 冲突面 | 同一目录 | 独立工作区 |
|---|---|---|
| 同一文件被两个 agent 改 | 后写的覆盖先写的，另一份 diff 直接消失 | 各自一份，互不可见 |
| `git checkout` / `stash` / `commit` | 移动共享的 HEAD / index，另一个 agent 的工作被带走 | 各自 HEAD / index |
| 构建产物（`build/`、`*.o`、`__pycache__`） | 一个 agent 的编译结果喂给另一个 agent 的测试 | 各自一份 |
| 缓存（`TRITON_CACHE_DIR`、`TMPDIR`） | 共享，互相污染 | 多 agent 槽位各自独立 |

## 3. 未提交的改动会被带进工作区

clone 只包含**已提交**的对象，所以工作区建好后会把原仓库的未提交状态搬过去
（`workspace.carry_dirty: true`，默认开）：

1. **tracked 改动**（staged + unstaged）：`git diff HEAD --binary` → 在工作区 `git apply`；
2. **untracked 且未被 `.gitignore` 忽略的文件**：逐个复制（单文件 > 5 MB 跳过，避免把
   构建产物搬过去）；
3. 搬不过去的（apply 冲突、超大文件）会**明确打印** `not carried: …`，不会静默丢。

原仓库自己的未提交状态**原样保留**，不会被清、不会被 stash。

## 4. 配置与开关

`config.yaml`：

```yaml
workspace:
  enabled: true        # 默认开；--no-workspace 或 enabled: false 就地运行
  mode: clone          # clone（默认）| worktree | off
  root_dir: ""         # 默认 ~/.agents/workspaces/<repo>-<hash>（在仓库之外）
  carry_dirty: true    # 把未提交改动带进工作区
  keep: true           # 退出后保留工作区（false = 退出即删）
```

命令行：

```bash
code-agent "fix the dot kernel"            # 默认：clone 到工作区再干活
code-agent --no-workspace "…"              # 就地运行（旧行为）
code-agent --workspace worktree "…"        # 用 git worktree 代替 clone
code-agent --workspace-root /data/ws "…"   # 换工作区根目录
```

## 5. 边界与已知取舍

- **非 git 目录**：没有可 clone 的东西 → 打印 `not a git repo — running in place`，就地运行。
- **`--parallel`**：多个任务共用一个 `ParallelAgentManager` 工作目录，暂未按任务拆工作区
  （多 agent 模式 `--multi-agent` 的每个槽位本来就有独立工作区）。
- **submodule**：`git clone --local` 不会初始化子模块；需要子模块的仓库请用
  `--workspace worktree` 或就地运行。
- **L1 共享记忆的 workspace 作用域**仍按**启动目录**（原仓库）打标，不按工作区路径 ——
  否则每次运行的随机工作区路径会让历史记忆全部召回不到。
- **会话（`--resume` / `/sessions`）**也仍按启动目录归档，工作区路径不参与会话归属。
- 工作区默认**保留**（`keep: true`）：用户需要它来取改动 / 复现失败。清理：
  `rm -rf ~/.agents/workspaces/<repo>-<hash>/<旧时间戳>-*`。

## 6. 实现

| 文件 | 作用 |
|---|---|
| `src/vs/workbench/contrib/agent/common/agentWorkspace.ts` | 工作区创建（clone / worktree / copy 兜底）、未提交状态搬运、patch 导出、默认根目录 |
| `src/vs/workbench/contrib/agent/common/agentConfig.ts` | `workspace:` 配置段解析与默认值 |
| `vs-core/node-runtime/main.ts` | `--workspace` / `--no-workspace` / `--workspace-root`；单 agent 与 `--batch` 路径创建工作区、把工具与 `AgentLoop` 的 cwd 指到工作区、退出时打印工作区与 patch |
| `tests/workspace.test.ts` | 66 条断言：根目录在仓库外、clone 隔离、未提交状态搬运、patch 可 apply、off/非 git 兜底、worktree、keep/dispose、配置解析 |
