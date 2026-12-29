/**
 * shell-output 事件的监听与处理：会话初始化与断线重连后重新监听共用同一份逻辑。
 *
 * 此前两处各写一份，重连后注册的那份漏了「写入完成后的回调」——断线重连之后命令提示不再刷新、
 * 未读角标不再累计，直到会话被重新初始化。合并后两条路径行为一致。
 *
 * 输出冻结：冻结期间只把原始载荷攒进 terminalFreeze 的缓冲（会话日志照常记录），不写 xterm；
 * 恢复时按顺序补写并补跑语义着色与命令追踪。纯本端行为，不影响远端。
 */
import type { UnlistenFn } from '@tauri-apps/api/event'
import { listen } from '@tauri-apps/api/event'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { CommandTracker } from '../../utils/shellOutputParser'
import { highlightTerminalChunk, isHighlightEnabled, takeHeldTableText } from '../../utils/terminalHighlight'
import { noteSessionOutput } from '../../stores/terminalActivityStore'
import { cursorBufferLine, type ShellOutputPayload } from './terminalHelpers'
import {
  appendFrozenPayload,
  autoFreezeTerminal,
  isTerminalFrozen,
  registerFreezeResume,
  takeFrozenBuffer,
} from '../../utils/terminalFreeze'

/** 自动暂停阈值：1.5 秒内收到超过 1MB 输出就自动冻结，避免狂刷输出把界面卡死 */
export const AUTO_FREEZE_WINDOW_MS = 1500
export const AUTO_FREEZE_BYTES = 1024 * 1024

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

  const handleTracker = (payload: string, term: XTerm) => {
    const tracker = commandTrackersRef.current[key]
    if (!tracker) return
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

  /** 把一块文本载荷写进终端并更新命令追踪（实时输出与解冻补写共用写入逻辑） */
  const writeTextPayload = (
    payload: string,
    term: XTerm,
    opts: { trackInCallback?: boolean; onWritten?: () => void } = {},
  ) => {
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
      if (opts.trackInCallback) handleTracker(payload, term)
      opts.onWritten?.()
    })
  }

  // 恢复补写进行中：期间新到达的输出先排队，等缓冲补写完后按顺序接着写，避免新旧输出交叉乱序
  let replaying = false
  let replayPending: Array<string | { eof: true }> = []

  /** 冻结期间攒下的输出按原顺序补写：等上一块解析完再写下一块，命令追踪读到的缓冲区状态与真实输出顺序一致 */
  const flushFrozen = () => {
    const term = terminalInstances.current[key]
    const buffer = takeFrozenBuffer(key)
    if (!buffer || !term) return
    const queue: Array<string | { eof: true }> = [...buffer.items]
    let index = 0
    replaying = true
    replayPending = []

    const replayNext = () => {
      if (index >= queue.length) {
        // 补写期间新到的输出排在队尾继续补写
        if (replayPending.length > 0) {
          queue.push(...replayPending)
          replayPending = []
        } else {
          replaying = false
          return
        }
      }
      const payload = queue[index++]
      if (typeof payload === 'object') {
        // 对象载荷只有流结束的 { eof: true }：表格里被切开的半行还扣在着色器里，原样补发
        const held = takeHeldTableText(term)
        if (held) term.write(held, replayNext)
        else replayNext()
        return
      }
      writeTextPayload(payload, term, { trackInCallback: true, onWritten: replayNext })
    }

    if (buffer.truncated) {
      term.write('\r\n\x1b[33m[输出冻结期间累计过多，较早的缓冲已丢弃]\x1b[0m\r\n', replayNext)
    } else {
      replayNext()
    }
  }

  // 解冻时由 toggleTerminalFreeze 触发补写；重连后新处理器会覆盖同一会话的旧回调
  registerFreezeResume(key, flushFrozen)

  // 输出速率窗口：短时间内输出过多时自动冻结（手动冻结优先，已冻结时不会重复触发）
  let burstWindowStart = 0
  let burstBytes = 0
  const shouldAutoFreeze = (payload: string): boolean => {
    const now = Date.now()
    if (now - burstWindowStart > AUTO_FREEZE_WINDOW_MS) {
      burstWindowStart = now
      burstBytes = 0
    }
    burstBytes += payload.length
    if (burstBytes < AUTO_FREEZE_BYTES) return false
    burstBytes = 0
    burstWindowStart = now
    return autoFreezeTerminal(key)
  }

  return (event) => {
    const term = terminalInstances.current[key]
    const payload = event.payload
    if (!term || !payload) return

    // 解冻补写还没结束：新输出照常记日志，但排在补写队列末尾，等旧缓冲写完再写，保证顺序
    if (replaying) {
      if (typeof payload === 'string') logSessionOutput(key, payload)
      replayPending.push(typeof payload === 'object' ? { eof: true } : payload)
      return
    }

    if (isTerminalFrozen(key)) {
      // 冻结：日志照常完整记录；终端写入、着色与命令追踪都等解冻后按序补上
      if (typeof payload === 'string') logSessionOutput(key, payload)
      appendFrozenPayload(key, typeof payload === 'object' ? { eof: true } : payload)
      return
    }

    // 对象载荷只有流结束的 { eof: true }：表格里被切开的半行还扣在着色器里，等不到下一块了，原样补发
    if (typeof payload === 'object') {
      const held = takeHeldTableText(term)
      if (held) term.write(held)
      return
    }

    // 狂刷输出：本块触发自动暂停时先冻结，再把这块放进缓冲等恢复时补写
    if (shouldAutoFreeze(payload)) {
      logSessionOutput(key, payload)
      appendFrozenPayload(key, payload)
      return
    }

    writeTextPayload(payload, term)
    logSessionOutput(key, payload)
    // 实时路径保持命令追踪同步调用（与改动前行为一致，测试也按同步断言）
    handleTracker(payload, term)
  }
}

/** 监听某个 shell 的输出，返回取消函数 */
export function listenShellOutput(shellId: string, deps: ShellOutputDeps): Promise<UnlistenFn> {
  return listen<ShellOutputPayload>(`shell-output-${shellId}`, createShellOutputHandler(deps))
}
