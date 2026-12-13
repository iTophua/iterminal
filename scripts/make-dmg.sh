#!/bin/bash
# 生成安装 DMG：直接用 hdiutil 打包 .app + Applications 快捷方式。
# 不经过 Tauri 的 bundle_dmg.sh（那套靠 AppleScript 驱动 Finder 排图标，
# 本地要花约 13 秒，且在无 GUI 的机器上不可用），代价是 DMG 打开后是
# Finder 默认视图，没有背景图和固定图标摆位。
#
# 用法（在仓库根目录）：
#   bash scripts/make-dmg.sh [iTerminal.app 的路径]
# 不传路径时默认取本机 target 的产物；CI 上传目标架构产物时传
# src-tauri/target/<triple>/release/bundle/macos/iTerminal.app。
set -euo pipefail

cd "$(dirname "$0")/.."

APP_PATH="${1:-src-tauri/target/release/bundle/macos/iTerminal.app}"
if [ ! -d "$APP_PATH" ]; then
  echo "找不到 $APP_PATH，先执行 pnpm exec tauri build --bundles app" >&2
  exit 1
fi

VERSION=$(plutil -extract version raw src-tauri/tauri.conf.json)
# 与 Tauri 的 DMG 命名保持一致：aarch64 / x64
case "$APP_PATH" in
  *aarch64-apple-darwin*) ARCH=aarch64 ;;
  *x86_64-apple-darwin*)  ARCH=x64 ;;
  *) case "$(uname -m)" in
       arm64) ARCH=aarch64 ;;
       *)     ARCH=x64 ;;
     esac ;;
esac

DMG_DIR=$(dirname "$APP_PATH" | sed 's|/macos$|/dmg|')
mkdir -p "$DMG_DIR"
DMG_PATH="$DMG_DIR/iTerminal_${VERSION}_${ARCH}.dmg"

STAGING=$(mktemp -d /tmp/iterminal-dmg.XXXXXX)
trap 'rm -rf "$STAGING"' EXIT

ditto "$APP_PATH" "$STAGING/iTerminal.app"
ln -s /Applications "$STAGING/Applications"

# 设置挂载后的磁盘卷图标为应用图标（替代 macOS 默认灰色磁盘图标）
if [ -f "src-tauri/icons/icon.icns" ]; then
  cp "src-tauri/icons/icon.icns" "$STAGING/.VolumeIcon.icns"
  if command -v SetFile >/dev/null 2>&1; then
    SetFile -c icnC "$STAGING/.VolumeIcon.icns"
    SetFile -a C "$STAGING"
  fi
fi

# UDZO + zlib-9 与 Tauri 原先的压缩一致；想再小约 1.5MB 可改 ULMO（需 macOS 10.15+）
hdiutil create -volname iTerminal \
  -srcfolder "$STAGING" \
  -ov -format UDZO -imagekey zlib-level=9 \
  "$DMG_PATH" >/dev/null

echo "$DMG_PATH"
