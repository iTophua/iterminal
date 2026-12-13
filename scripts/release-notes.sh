#!/bin/bash
# 从 CHANGELOG.md 里取出某个版本的更新记录（不含「## [版本] - 日期」这行标题），
# 输出 Markdown，用作 GitHub Release 正文。
# 应用的「关于 → 版本更新记录」读的就是 Release 正文，所以发版前要先在 CHANGELOG.md
# 里写好这个版本的记录。
#
# 用法：bash scripts/release-notes.sh v0.1.0    （带不带 v 都行）
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="${1#v}"
[ -n "$VERSION" ] || { echo "用法: $0 <版本号>" >&2; exit 1; }

# 遇到「## [x.y.z]」标题时切换状态：是目标版本就开始输出，是别的版本就停；
# 标题下面空着的那行不带上
notes=$(awk -v v="$VERSION" '
  /^## \[/ {
    in_section = ($0 ~ "^## \\[" v "\\]")
    next
  }
  in_section { print }
' CHANGELOG.md | sed '/./,$!d')

if [ -z "$notes" ]; then
  echo "CHANGELOG.md 里没有 $VERSION 的更新记录，先补上再发版" >&2
  exit 1
fi

printf '%s\n' "$notes"
