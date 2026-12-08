# 便携单文件可执行程序（不依赖目标机的 node / npm）

目标：把 code-agent 打成一个**拷贝即用**的可执行文件，目标机不需要 Node.js、不需要
`npm install`、不需要外网。

结论：**可以，且已实现并验证**。仓库里有两条构建路径，产物都是单文件：

| 形态 | 命令 | 产物 | 目标机依赖 |
|------|------|------|-----------|
| 真 ELF（推荐） | `npm run build:portable-elf` | `build/code-agent-linux-x64`（~33MB） | 无（静态链接，只要内核 + glibc） |
| shell 启动器 | `npm run build:portable` | `build/code-agent-portable-linux-x64`（~29MB） | `bash` / `tar` / `gzip` |

两者内嵌的都是「Node.js 运行时 + `build/agent-cli.js` + `config.template.yaml`」，
首次运行解压到缓存目录，之后复用缓存。

---

## 1. 真 ELF 形态（`build:portable-elf`）

### 1.1 产物结构

```
[ launcher ELF ][ zlib payload ][ 24 字节 trailer ]
```

- **launcher**：`scripts/portable-launcher.c`，`gcc -O2 -static ... -lz` 编译后 `strip`，
  静态链接，`ldd` 报 `not a dynamic executable`。
- **payload**：`scripts/pack-portable.py` 生成，条目格式
  `u32 name_len | name | u64 raw_len | u64 comp_len | zlib(data)`。
- **trailer**：`CAELF001` + `u64 payload_len` + `u64 build_id`（小端），
  启动器据此定位 payload，并用 `payload_len-build_id` 作为缓存指纹。

### 1.2 运行时行为

1. `readlink("/proc/self/exe")` 解析自身路径（软链接、任意目录拷贝都能跑）；
2. 读 trailer 校验完整性（截断/损坏会报 `artifact is corrupt (bad trailer magic)`）；
3. 缓存目录优先级：`CODEAGENT_RUN_DIR` → `$XDG_CACHE_HOME/codeagent-run` →
   `$HOME/.cache/codeagent-run` → `/tmp/codeagent-run`，子目录为 `<payload_len>-<build_id>`；
4. 缓存里没有 `.ready` 标记就解压（先写 `.<name>.tmp.<pid>` 再 `rename`，避免半成品）；
   首选目录不可写时自动回退到 `/tmp/codeagent-run`；
5. `execv(<cache>/node, [node, <cache>/agent-cli.js, ...原参数])`。

### 1.3 构建

```bash
npm run build:portable-elf
# 指定内嵌的 node（目标机 glibc 更老时用）：
NODE_SRC_BIN=/path/to/node bash scripts/build-portable-elf.sh
```

构建脚本自带自检：产物必须能跑，且 `--version` 必须报告 `package.json` 里的版本
（防止陈旧产物被当成新版本发出去）。

### 1.4 验证证据（本机实测，Ubuntu 18.04 / glibc 2.27 / x86-64）

```bash
$ file build/code-agent-linux-x64
ELF 64-bit LSB executable, x86-64, statically linked, BuildID[sha1]=8f62fd90...

$ ldd build/code-agent-linux-x64
not a dynamic executable

$ env -i HOME=/tmp/h PATH=/nonexistent ./build/code-agent-linux-x64 --version
code-agent v0.3.72
path: /tmp/h/.cache/codeagent-run/33050225-1796712771/agent-cli.js
node: v18.20.8 (linux-x64)
```

`PATH=/nonexistent` 意味着目标机上**连 bash / tar / gzip 都没有**也能启动。

端到端（无 node 的 PATH + 本地 mock LLM，验证 agent 循环与工具执行）：

```bash
$ env -i HOME=/tmp/cleanhome2 PATH=/tmp/cleanbin ./build/code-agent-linux-x64 "say hi"
[USER] say hi
[TOOL] run_terminal({"command":"echo MOCK_TOOL_OK"}...)
[RESULT] MOCK_TOOL_OK
[AGENT] MOCK_FINAL_ANSWER
--- Task completed ---
```

一键复现：`npm run verify:portable`（把 PATH 指向 `/nonexistent`，校验
`--version` / `--help` / 缓存路径，并核对版本号）。

---

## 2. shell 启动器形态（`build:portable`）

`scripts/build-portable.sh`：`#!/usr/bin/env bash` 头 + `#__PAYLOAD_BELOW__` 标记 +
`tar.gz` payload。运行时用 `grep -a` 找标记、`tail -c` 取 payload、`tar -xz` 解压到
`${XDG_CACHE_HOME:-~/.cache}/codeagent-run/<size>-<build_id>`，再 `exec` 内嵌 node。

保留它的理由：实现更简单、可读性更好，且 `bash`/`tar`/`gzip` 在 Linux 上几乎必然存在；
真 ELF 形态则是「连 shell 都不想依赖」时的选择。

---

## 3. 为什么不用 Node 官方 SEA / `pkg` / `nexe`

三条路都试过，卡在**构建机环境**而不是代码：

| 方案 | 结论 | 原因 |
|------|------|------|
| Node SEA（`--experimental-sea-config` + `postject`） | 不可用 | 本机 node 18.20.8 没有该 flag（SEA 从 19.7/20 起才有）；node 20/22 官方构建要求 **glibc ≥ 2.28**，本机 glibc 2.27 直接 `GLIBC_2.28 not found`；`unofficial-builds` 的 glibc-217 构建在本网络不可达 |
| `pkg`（vercel/pkg 5.8.1） | 不可用 | 需要 `pkg-fetch` 的 base binary（`node-v18.15.0-linux-x64`），走 GitHub release CDN（`release-assets.githubusercontent.com`）在本网络**连接挂死**；回退到「从源码构建 node」时 pkg-fetch 在非 TTY 下断言崩溃 |
| `nexe` | 未采用 | 同样依赖下载/源码构建 node，成本高于收益 |

> 顺带记录：仓库里遗留的 `build/code-agent-linux-x64`（2026-09-04，92MB）是一次
> **失败的 SEA 尝试**——blob 没注入成功，跑起来只是普通 node（`--version` 打印
> `v18.20.8`）。现在的 `build:portable-elf` 产物会自检版本号，不会再出现这种
> 「看起来是产物、其实是裸 node」的情况。

### 如果构建机有 node ≥ 20（glibc ≥ 2.28）

那时可以改用官方 SEA，产物更小（~80MB 未压缩、可 strip 到 ~70MB，但**不需要**
解压到缓存，启动更快）：

```bash
npm run build:release
cat > sea-config.json <<'EOF'
{ "main": "build/agent-cli.js", "output": "build/sea-prep.blob", "disableExperimentalSEAWarning": true }
EOF
node --experimental-sea-config sea-config.json
cp "$(command -v node)" build/code-agent-sea
npx postject build/code-agent-sea NODE_SEA_BLOB build/sea-prep.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
```

注意 SEA 的限制：只支持 CJS 入口（本仓库 bundle 正好是 CJS）、`require` 只能命中
内嵌代码（`@langfuse/*` 这类 external 会加载失败 → tracing 自动降级为 no-op）。

---

## 4. 已知限制

- **架构**：产物是 x86-64 Linux；换架构要在对应架构的构建机上重新构建。
- **glibc**：内嵌 node 的 glibc 下限就是产物的下限（node 18 官方构建要求 glibc ≥ 2.17）。
  目标机更老时用 `NODE_SRC_BIN` 指定兼容的 node。
- **Langfuse tracing**：便携包只内嵌 `agent-cli.js`，不含 `@langfuse/*` /
  `@opentelemetry/*`（按需懒加载）。启动会打印
  `[TRACING] off — no Langfuse API keys` 或 SDK 加载失败提示，其余功能不受影响。
- **首次启动**：要解压 ~90MB 的 node（约 1 秒级），之后走缓存。
- **self-improve 的产物冒烟**：`agentSelfImprove` 用 `process.execPath` 跑
  `build/agent-cli.js`，在便携产物里没有仓库目录，该步骤会自动 skip（不影响其它功能）。
