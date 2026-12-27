/**
 * shell-output 事件的监听与处理：会话初始化与断线重连后重新监听共用同一份逻辑。
 *
 * 此前两处各写一份，重连后注册的那份漏了「写入完成后的回调」——断线重连之后命令提示不再刷新、
 * 未读角标不再累计，直到会话被重新初始化。合并后两条路径行为一致。
 */
import type { UnlistenFn } from '@tauri-apps/api/event'
import { listen } from '@tauri-apps/api/event'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { CommandTracker } from '../../utils/shellOutputParser'
import { highlightTerminalChunk, isHighlightEnabled, takeHeldTableText } from '../../utils/terminalHighlight'
import { noteSessionOutput } from '../../stores/terminalActivityStore'
import { cursorBufferLine, type ShellOutputPayload } from './terminalHelpers'

export interface ShellOutputDeps {
  /** 会话 key（连接_会话） */
  key: string
  /** 终端输出 → 会话日志 */
  logSessionOutput: (key: string, chunk: string) => void
  /** 命令提示按帧合并重绘 */
  scheduleGhostRender: (key: string) => void
  terminalInstances: { current: Record<string, XTerm> }
  terminalRefs: { current: { [key: string]: HTMLDivElement | null } }
  commandTrackersRef: { current: { [key: string]: CommandTracker } }
  /** 命令追踪识别出一条已执行的命令时记入历史 */
  addCommand: (connectionId: string, command: string) => unknown
  /** shell 经 OSC 7 上报了当前目录时更新 store（文件管理面板跟随） */
  setCurrentPath: (connectionId: string, path: string) => void
}

/** 处理一条 shell-output 事件：载荷是输出文本，流结束时是 { eof: true } */
export function createShellOutputHandler(deps: ShellOutputDeps): (event: { payload: ShellOutputPayload }) => void {
  const { key, logSessionOutput, scheduleGhostRender, terminalInstances, terminalRefs, commandTrackersRef, addCommand, setCurrentPath } = deps
  return (event) => {
    const term = terminalInstances.current[key]
    const payload = event.payload
    if (!term || !payload) return

    // 对象载荷只有流结束的 { eof: true }：表格里被切开的半行还扣在着色器里，等不到下一块了，原样补发
    if (typeof payload === 'object') {
      const held = takeHeldTableText(term)
      if (held) term.write(held)
      return
    }

    // 回调在数据解析完成时触发，此时缓冲区已更新，可以读屏；按帧合并，见 scheduleGhostRender
    const renderPayload =
      isHighlightEnabled() && term.buffer.active.type !== 'alternate'
        ? highlightTerminalChunk(payload, undefined, term)
        : payload
    // 写入前光标所在的绝对行；备用屏上不记未读
    const buf = term.buffer.active
    const cursorLineBefore = buf.type === 'normal' ? cursorBufferLine(buf) : -1
    term.write(renderPayload, () => {
      scheduleGhostRender(key)
      // 输出会把内容往下推：同步「距底部行数」，终端不可见时累计未读
      noteSessionOutput(key, term, terminalRefs.current[key], cursorLineBefore)
    })

    logSessionOutput(key, payload)

    const tracker = commandTrackersRef.current[key]
    if (tracker) {
      const result = tracker.processOutput(payload, term)
      if (result.command) {
        const [connId] = key.split('_')
        void addCommand(connId, result.command)
      }
      // OSC 7 上报了终端当前目录 → 更新 store，文件管理面板会跟随
      if (result.cwd) {
        const [connId] = key.split('_')
        setCurrentPath(connId, result.cwd)
      }
    }
  }
}

/** 监听某个 shell 的输出，返回取消函数 */
export function listenShellOutput(shellId: string, deps: ShellOutputDeps): Promise<UnlistenFn> {
  return listen<ShellOutputPayload>(`shell-output-${shellId}`, createShellOutputHandler(deps))
}
