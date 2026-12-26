/**
 * 平台相关的快捷键文案。
 * 按钮上显示的快捷键必须跟着平台走：macOS 用 ⌘，Windows / Linux 用 Ctrl，
 * 不能在非 macOS 上继续显示用户按不出来的 ⌘。
 */

/** 当前是否为 macOS（与 terminalStore 里的平台判断保持一致） */
export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0
}

/** 命令面板（驾驶舱 ⌘K / Ctrl+K）的展示文案 */
export function paletteShortcutLabel(): string {
  return isMacPlatform() ? '⌘K' : 'Ctrl+K'
}
