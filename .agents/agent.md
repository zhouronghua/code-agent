---
description: code-agent 仓库默认规则（提交前必须先升级版本号 + 构建打包 + 安装验证 + push）
alwaysApply: true
---

# code-agent 仓库规则

> 项目级规则：`<repo>/.agents/agent.md`（与全局 `~/.agents/agent.md` 合并生效，项目级后加载）。
> 全局配置目录为 `~/.agents`；旧 `~/.agent`、`~/.codeagent` 仍兼容读取并在启动时自动迁移。

## 1. 代码修改后工作流（Always Active，缺一不可）

**本仓库默认要求**：完成代码修改后，默认执行「升级版本号 → 重新构建打包 → 本地/容器安装验证 →
生成 commit → push」，不要只改代码就结束。

### 1.1 升级版本号（第一步，**仅"有修改"时**）

修改 `package.json` 的 `version`（默认补丁位 +1，如 `0.3.36` → `0.3.37`；破坏性变更升次版本）。
**必须**在构建前改完，保证 `code-agent-<version>.tgz` 与 commit 一一对应。

**但"有修改"指会进交付产物的修改**：只有改动 `package.json` 的 `files` 白名单里那些文件
（`build/agent-cli.js`、`docs/*.md`、`USAGE.md`、`config.template.yaml`、`agent.template.md`
等）才升版本号。

- 纯规则/元数据改动（`.agents/`、`.gitignore`、`scripts/`、`tests/` 等**不进 tarball** 的内容）
  **不升版本号**，commit 用 `docs:`/`test:`，不要为了"流程完整"空转一个版本号 ——
  否则同一个 bundle 对应多个版本号，反而破坏"tgz ↔ commit 一一对应"。
- 判定方法（以包内实际内容为准，不靠猜）：

```bash
tar tzf zhouronghua-code-agent-<version>.tgz | grep -E '^package/(\.agents|docs)/'
# 有输出 = 该路径在包内，改了就要升版本；.agents/ 永远无输出 → 不升版本
```

### 1.2 重新构建打包

```bash
npm run typecheck          # 类型检查必须先过
npm run test:model-switch  # 模型切换/保底模型相关单测
npm run test:agent-home    # 配置目录（~/.agents）与 agent.md 规则单测
npm run pack               # build:release (esbuild + minify) + npm pack
```

### 1.3 安装 / 运行验证

```bash
node build/agent-cli.js --help          # 至少验证构建产物可运行
# 可选（Docker 不可用则跳过并在报告中注明）
docker build -t code-agent:latest -f Dockerfile .
docker run --rm code-agent:latest code-agent --help
```

#### 1.3.1 安装后必须回读「用户实际能拿到的版本号」（Always Active）

**安装完不是结束，「回读确认」才是结束。** 每次安装（`npm i -g ./<tgz>`）之后必须自己回归查询一遍，
把三重证据一起贴出来，不允许只说「已安装」：

```bash
npm i -g ./zhouronghua-code-agent-<version>.tgz
code-agent --version                    # ① 用户视角：必须是 code-agent v<version>
sha256sum "$(npm root -g)/@zhouronghua/code-agent/build/agent-cli.js" build/agent-cli.js   # ② 两个 sha256 必须一致
python3 -c "import json,os;print(json.load(open(os.popen('npm root -g').read().strip()+'/@zhouronghua/code-agent/package.json'))['version'])"  # ③ 安装物内版本
```

已知坑（实测）：

- 全局同时存在**两个同名 bin** 的包：`@zhouronghua/code-agent`（现役）与历史遗留的 `code-agent@0.3.36`
  （`build/agent-cli.js` 只有 150 KB，且不含新功能）。`which -a code-agent` 只指向现役包时是正常的，
  但若用户反馈「还是老版本」，先查这两处：`ls -la $(npm root -g)` 与 `readlink -f $(which code-agent)`。
- 多 node 版本（nvm）各有一份全局前缀，`~/.nvm/versions/node/*/bin/code-agent` 要逐个查；
  只查当前 shell 的那份会得出错误结论。
- 打包只跑 `npm run pack` **不会**更新全局安装；`npm run pack` 之后必须显式 `npm i -g` 并回读。

### 1.3.2 打 tgz 时同时产出并推送 exe（Always Active）

**每次 `npm run pack` 产出的 tgz，必须同时构建 exe 版本并一起推 JFrog**，不许只推 tgz。

**落点与命名以既有目录为准，不要新造路径**（先回读一次再上传）：

```
cross_build_tool/code-agent/code-agent-<version>-linux-x64          # exe
cross_build_tool/code-agent/zhouronghua-code-agent-<version>.tgz    # tgz
```

```bash
curl -s "http://artifact.enflame.cn/artifactory/api/storage/cross_build_tool/code-agent" \
  | python3 -c "import json,sys;[print(c['uri']) for c in json.load(sys.stdin)['children']]"

bash scripts/build-portable-elf.sh                 # 产物 build/code-agent-linux-x64（静态 ELF，33 MB）
./build/code-agent-linux-x64 --version             # 必须回显 code-agent v<version>

~/.agents/skills/jfrog-upload/upload.sh --checksum ./zhouronghua-code-agent-<version>.tgz \
  cross_build_tool/code-agent/zhouronghua-code-agent-<version>.tgz
~/.agents/skills/jfrog-upload/upload.sh --checksum build/code-agent-linux-x64 \
  cross_build_tool/code-agent/code-agent-<version>-linux-x64
```

回读确认（缺一不算完成）：

1. 上传返回 `HTTP 201` + `originalChecksums.sha256` == 本地 `sha256sum`；
2. `upload.sh --checksum` 的重新下载校验通过；
3. 再**匿名下载 exe 并执行** `./code-agent-<version>-linux-x64 --version`，版本号必须与本次 tgz 一致。

**历史坑（实测）**：0.3.75 / 0.3.76 一度被推到自造的 `module_package/code-agent/<version>/`
目录，导致
`cross_build_tool/code-agent/` 下的最新 exe 长期停在 0.3.74，用户按老链接取到的永远是旧版本。
发现版本断档时按上面的目录列表逐版核对并回填（0.3.75 由提交 `e174315` 用 worktree 重建补齐）。

### 1.4 生成 commit 并推送

1. `git status` + `git diff --stat` 检查变更
2. 用 `commit` skill 生成规范 message（`<type>: <description>`）
3. `git add -A` → `git commit -m "<message>"` → `git push origin HEAD`
4. 如需同步 GitHub：`git push github HEAD`

## 2. 仓库约定

- 配置目录：全局 `~/.agents`（`config.yaml` / `models.json` / `mcp.json` / `agent.md` / `rules/`
  / `skills/` / `sessions/` / `tasks/`）；项目级 `<repo>/config.yaml`、`<repo>/.agents/agent.md`。
- `~/.agents` 是数据唯一所有者；旧 `~/.agent`、`~/.codeagent` 只保留软连接（首次启动自动迁移：
  配置文件复制、数据目录移动、同伴软链接改指），确认无依赖后旧目录可整目录删除。
- LLM 网关行为以实测证据为准写进注释（如 `llmOpenai.ts` 里 `deepseek-flash` 实为 thinking 模式、
  `reasoning_content` 必须全量回传的 400 规则），不要把猜测当结论。
- 涉及模型切换 / 上下文 / provider 的改动，必须补 `tests/` 单测（本地 HTTP mock 即可），
  并保留「实测日志 + 复现 payload」作为证据。
