#!/bin/bash
# 公开仓库里的 src-tauri/src/commands/license.rs 必须是 Free stub。
# 商业版打包（iterminal-pro/scripts/build-pro.sh）会把这个文件临时换成带签名密钥的实现再还原，
# 构建期间、或构建被中断之后提交，就会把密钥提交进公开仓库（2026-07-30 的 a4e8f88 这么漏过一次）。
# 提交前钩子（.githooks/pre-commit）、CI 和 build-pro.sh 都跑这个脚本。
#
# 用法（任意目录）：
#   bash scripts/check-license-stub.sh           # 检查工作区里的文件
#   bash scripts/check-license-stub.sh --staged   # 检查暂存区里的版本
# 确实要改 stub 时：改完把下面的 STUB_SHA 换成 git hash-object 算出的新值，再提交。
set -euo pipefail

cd "$(dirname "$0")/.."

LICENSE=src-tauri/src/commands/license.rs
# Free stub 的 blob 哈希
STUB_SHA=6d30b8cf1bb4fdfc2bbc291bbd744cf47d299908

WORK_SHA=$(git hash-object "$LICENSE")
if [ "${1:-}" = "--staged" ]; then
  ACTUAL=$(git rev-parse ":$LICENSE" 2>/dev/null || echo none)
else
  ACTUAL=$WORK_SHA
fi

[ "$ACTUAL" = "$STUB_SHA" ] && exit 0

echo "❌ $LICENSE 不是 Free stub" >&2
echo "   商业版打包期间这里会是带签名密钥的实现，不能进公开仓库。" >&2
if [ "$WORK_SHA" = "$STUB_SHA" ]; then
  # 只有 --staged 会走到这里：工作区已经是 stub，只是没暂存
  echo "   工作区里的已经是 stub，只是没暂存：git add $LICENSE" >&2
else
  echo "   没有构建在跑的话，用 git checkout -- $LICENSE 还原后重试。" >&2
  echo "   确实是改了 stub，就把 scripts/check-license-stub.sh 里的 STUB_SHA 换成 git hash-object 的结果。" >&2
fi
exit 1
