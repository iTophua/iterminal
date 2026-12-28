/* eslint-disable no-control-regex -- 窗口标题来自远端，需要清洗控制字符 */
/**
 * 远端 shell 通过 OSC 0 / OSC 2 上报窗口标题（很多提示符会写成「用户@主机: 当前目录」或正在运行的命令）。
 * 清洗后用作会话标签 / 驾驶舱窗口标题；空标题或纯控制字符返回空串，调用方保留原会话标题。
 */
export function sanitizeTerminalTitle(raw: string): string {
  return [...raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()]
    .slice(0, 120)
    .join('')
}
