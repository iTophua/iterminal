/** 远程通过 OSC 52 写入剪贴板的内容上限（解码后的字节数），防止恶意输出灌爆剪贴板 */
export const OSC52_MAX_BYTES = 128 * 1024

/**
 * 解码 OSC 52 的负载（分号后面那段）。
 * 返回 null 表示忽略：读取请求（"?"）、超长、空内容或非法 base64。
 */
export function decodeOsc52Payload(payload: string, maxBytes = OSC52_MAX_BYTES): string | null {
  if (!payload || payload === '?') return null
  // base64 每 3 字节编成 4 字符（不足补位）；先按字符数挡掉超长负载，避免 atob 处理巨大字符串
  if (payload.length > Math.ceil(maxBytes / 3) * 4) return null
  try {
    const binary = atob(payload)
    if (binary.length > maxBytes) return null
    const text = new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
    return text || null
  } catch {
    return null
  }
}

/**
 * 是否接受这条 OSC 52 写入：只在本应用窗口处于前台、且这个终端正在接收键盘输入时接受。
 * 后台标签、最小化窗口或别的分屏里跑的程序，不该覆盖用户正在用的剪贴板。
 */
export function shouldAcceptOsc52(
  terminalElement: Element | null | undefined,
  doc: Document = document,
): boolean {
  if (!terminalElement || !doc.hasFocus()) return false
  const active = doc.activeElement
  return !!active && terminalElement.contains(active)
}