#!/usr/bin/env bash
# =============================================================================
# verify-portable.sh — 证明便携产物"不依赖目标机的 node / npm"
#
# 做法：把 PATH 指向一个**不含 node** 的目录，直接执行产物，检查
# --version / --help 是否正常，并核对版本号与 package.json 一致；
# 另外验证"零配置"契约：产物自带 models.bundled.json + agent.md，
# 在空 HOME 下 --profiles / --skills 也能列出内置模型与内置提示词。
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

echo "--- [1/5] --version"
out_version="$(run_clean --version 2>&1)"
echo "$out_version" | sed 's/^/    /'
case "$out_version" in
	*"code-agent v$version"*) echo "    => OK" ;;
	*) echo "    => FAIL: version mismatch" >&2; exit 1 ;;
esac

echo "--- [2/5] --help"
out_help="$(run_clean --help 2>&1)"
echo "$out_help" | head -4 | sed 's/^/    /'
case "$out_help" in
	*Usage:*) echo "    => OK" ;;
	*) echo "    => FAIL: no usage text" >&2; exit 1 ;;
esac

echo "--- [3/5] embedded runtime extracted"
run_dir="$(printf '%s\n' "$out_version" | sed -n 's/^path: //p' | head -1)"
if [ -n "$run_dir" ] && [ -f "$run_dir" ]; then
	echo "    extracted to: $run_dir"
	echo "    => OK"
else
	echo "    => FAIL: no extracted bundle path reported" >&2
	exit 1
fi

# Zero-config contract: a bare machine (empty HOME, no node/npm) must get a
# working model AND the default instructions out of the artifact itself.
echo "--- [4/5] bundled defaults are inside the artifact"
bundle_dir="$(dirname "$run_dir")"
for f in models.bundled.json agent.md; do
	if [ -f "$bundle_dir/$f" ]; then
		echo "    $f: $(wc -c < "$bundle_dir/$f") bytes"
	else
		echo "    => FAIL: $f missing from $bundle_dir" >&2
		exit 1
	fi
done
echo "    => OK"

echo "--- [5/5] zero-config run reports the built-in model and instructions"
out_profiles="$(run_clean --profiles 2>&1)"
printf '%s\n' "$out_profiles" | sed 's/^/    /'
case "$out_profiles" in
	*deepseek-flash*) echo "    => OK (built-in model is selectable with no config)" ;;
	*) echo "    => FAIL: --profiles does not list deepseek-flash" >&2; exit 1 ;;
esac
out_skills="$(run_clean --skills 2>&1)"
case "$out_skills" in
	*"agent.md instructions"*) echo "    => OK (built-in agent.md loaded as a global rule)" ;;
	*) echo "    => FAIL: built-in agent.md was not loaded" >&2; printf '%s\n' "$out_skills" | sed 's/^/    /' >&2; exit 1 ;;
esac

echo
echo "PASS: $artifact runs with no node/npm on PATH, no config, and reports v$version"
