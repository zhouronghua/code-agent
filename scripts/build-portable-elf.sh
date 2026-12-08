#!/usr/bin/env bash
# =============================================================================
# build-portable-elf.sh — 把 code-agent 打成"真 ELF"单文件可执行程序
#
# 产物: build/code-agent-linux-x64
#   一个自包含 ELF（内嵌 Node.js 运行时 + 编译后的 agent-cli.js）。
#   目标机不需要 Node.js / npm / 外网，也**不需要 bash / tar / gzip**：
#   启动器是静态链接 zlib 的 C 程序，只依赖内核 + glibc。
#
# 与 scripts/build-portable.sh 的区别:
#   build-portable.sh      -> bash 启动器 + tar.gz payload（需要 bash/tar/gzip）
#   build-portable-elf.sh  -> C 启动器 + zlib payload（真 ELF，无 shell 依赖）
#
# 用法:
#   bash scripts/build-portable-elf.sh
#   NODE_SRC_BIN=/path/to/node bash scripts/build-portable-elf.sh
#
# 说明:
#   - 内嵌的 node 默认取 PATH 中的 node；目标机 glibc 更老时用 NODE_SRC_BIN 指定
#     一个与目标机兼容的 node（node 18 官方构建要求 glibc >= 2.17）。
#   - 首次运行把内嵌内容解压到 ${CODEAGENT_RUN_DIR:-${XDG_CACHE_HOME:-~/.cache}/codeagent-run}/<指纹>，
#     之后复用缓存，启动速度接近原生。
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

NODE_SRC_BIN="${NODE_SRC_BIN:-$(command -v node || true)}"
if [ -z "$NODE_SRC_BIN" ] || [ ! -x "$NODE_SRC_BIN" ]; then
	echo "error: cannot find a Node.js binary to embed. set NODE_SRC_BIN=/path/to/node" >&2
	exit 1
fi

out="build/code-agent-linux-x64"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo ">> building release bundle ..."
npm run build:release >/dev/null

echo ">> preparing bundled defaults (models.bundled.json + agent.md) ..."
node scripts/prepare-portable-assets.mjs --out build/portable

echo ">> compiling launcher ..."
# 静态链接 zlib：产物不依赖目标机的 libz.so。
if ! gcc -O2 -Wall -Wextra -static -o "$work/launcher" scripts/portable-launcher.c -lz 2>"$work/gcc.log"; then
	echo "   static link failed, retrying dynamically linked ..." >&2
	sed -n '1,5p' "$work/gcc.log" >&2 || true
	gcc -O2 -Wall -Wextra -o "$work/launcher" scripts/portable-launcher.c -lz
fi
strip "$work/launcher" 2>/dev/null || true

echo ">> packing payload ..."
python3 scripts/pack-portable.py "$work/launcher" "$out" \
	"node=$NODE_SRC_BIN" \
	"agent-cli.js=build/agent-cli.js" \
	"config.template.yaml=build/config.template.yaml" \
	"models.bundled.json=build/portable/models.bundled.json" \
	"agent.md=build/portable/agent.md"

echo ">> embedded node: $("$NODE_SRC_BIN" --version)  from: $NODE_SRC_BIN"

# 自检：产物必须能跑，且报告的版本必须与 package.json 一致（防止陈旧产物）。
version="$(node -p "require('./package.json').version")"
seen="$(CODEAGENT_RUN_DIR="$work/run" "$out" --version 2>&1 | head -1)"
case "$seen" in
	*"$version"*) echo ">> self-check: $seen ✓" ;;
	*)
		echo "error: artifact does not report version $version (got: $seen)" >&2
		exit 1
		;;
esac

size="$(du -h "$out" | cut -f1)"
echo "OK: $out ($size)  — 拷贝到目标 Linux 机器后执行: ./$(basename "$out") --help"
