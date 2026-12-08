#!/usr/bin/env bash
# =============================================================================
# verify-portable.sh — 证明便携产物"不依赖目标机的 node / npm"
#
# 做法：把 PATH 指向一个**不含 node** 的目录，直接执行产物，检查
# --version / --help 是否正常，并核对版本号与 package.json 一致。
#
#   - 真 ELF 产物（build:portable-elf）：PATH=/nonexistent（连 bash/tar 都没有）
#   - shell 启动器（build:portable）  ：PATH=<临时目录，只放 bash/tar/gzip 等，无 node>
#
# 用法:
#   bash scripts/verify-portable.sh                                  # 默认 build/code-agent-linux-x64
#   bash scripts/verify-portable.sh build/code-agent-portable-linux-x64
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

artifact="${1:-build/code-agent-linux-x64}"
if [ ! -x "$artifact" ]; then
	echo "error: $artifact not found or not executable (run npm run build:portable-elf first)" >&2
	exit 1
fi

version="$(node -p "require('./package.json').version")"
tmp_home="$(mktemp -d)"
tmp_bin="$(mktemp -d)"
trap 'rm -rf "$tmp_home" "$tmp_bin"' EXIT

kind="$(file -b "$artifact")"
case "$kind" in
	ELF*)
		clean_path="/nonexistent"
		note="PATH=/nonexistent (no node, no bash, no tar)"
		;;
	*)
		# shell 启动器：只给 bash/tar/gzip 等基础工具，仍然没有 node。
		for b in bash sh env tar gzip grep cut head wc mkdir rm tail cat readlink dirname; do
			p="$(command -v "$b" 2>/dev/null || true)"
			[ -n "$p" ] && ln -sf "$p" "$tmp_bin/$b"
		done
		clean_path="$tmp_bin"
		note="PATH=$tmp_bin (bash/tar/gzip only, no node)"
		;;
esac

echo "artifact : $artifact"
echo "size     : $(du -h "$artifact" | cut -f1)"
echo "type     : $(printf '%s' "$kind" | cut -c1-90)"
echo "expected : code-agent v$version"
echo "clean env: $note"
echo

run_clean() {
	env -i HOME="$tmp_home" PATH="$clean_path" TERM=dumb "$artifact" "$@"
}

echo "--- [1/3] --version"
out_version="$(run_clean --version 2>&1)"
echo "$out_version" | sed 's/^/    /'
case "$out_version" in
	*"code-agent v$version"*) echo "    => OK" ;;
	*) echo "    => FAIL: version mismatch" >&2; exit 1 ;;
esac

echo "--- [2/3] --help"
out_help="$(run_clean --help 2>&1)"
echo "$out_help" | head -4 | sed 's/^/    /'
case "$out_help" in
	*Usage:*) echo "    => OK" ;;
	*) echo "    => FAIL: no usage text" >&2; exit 1 ;;
esac

echo "--- [3/3] embedded runtime extracted"
run_dir="$(printf '%s\n' "$out_version" | sed -n 's/^path: //p' | head -1)"
if [ -n "$run_dir" ] && [ -f "$run_dir" ]; then
	echo "    extracted to: $run_dir"
	echo "    => OK"
else
	echo "    => FAIL: no extracted bundle path reported" >&2
	exit 1
fi

echo
echo "PASS: $artifact runs with no node/npm on PATH and reports v$version"
