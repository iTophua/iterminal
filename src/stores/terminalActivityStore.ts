import { create } from 'zustand'

/** 一个终端会话的实时状态：跟随终端输出与滚动变化，驱动「回到底部」、未读标记、鼠标接管提示 */
export interface SessionActivity {
  /** 视口底部距输出末尾的行数，0 = 停在底部 */
  bottomGap: number
  /** 终端内容不可见期间（后台标签 / 最小化窗口）新增的输出行数 */
  unread: number
  /** 远程程序（vim / less / tmux…）接管了鼠标 */
  mouseCaptured: boolean
}

/** 最近一条结束的命令（需要远端 shell 发出 OSC 133）。只显示在它所在的那个终端里 */
export interface CommandStatus {
  sessionKey: string
  durationMs: number
  exitCode: number | null
  /** 命令失败了，而且拿到了它的输出 */
  canAskAi: boolean
}

interface TerminalActivityState {
  sessions: Record<string, SessionActivity>
  commandStatus: CommandStatus | null
  /** 角标上「问 AI」要做的事，由终端页注册 */
  askAi: (() => void) | null

  setCommandStatus: (status: CommandStatus | null) => void
  setAskAi: (fn: (() => void) | null) => void

  setBottomGap: (key: string, gap: number) => void
  addUnread: (key: string, lines: number) => void
  /** 内容重新可见 / 用户看过：未读清零 */
  markSeen: (key: string) => void
  setMouseCaptured: (key: string, captured: boolean) => void
  remove: (key: string) => void
}

function activityOf(sessions: Record<string, SessionActivity>, key: string): SessionActivity {
  return sessions[key] ?? { bottomGap: 0, unread: 0, mouseCaptured: false }
}

export const useTerminalActivityStore = create<TerminalActivityState>((set, get) => ({
  sessions: {},
  commandStatus: null,
  askAi: null,

  setCommandStatus: status => set({ commandStatus: status }),

  setAskAi: fn => set({ askAi: fn }),

  setBottomGap: (key, gap) => {
    if (activityOf(get().sessions, key).bottomGap === gap) return
    set(s => ({ sessions: { ...s.sessions, [key]: { ...activityOf(s.sessions, key), bottomGap: gap } } }))
  },

  addUnread: (key, lines) => {
    set(s => ({ sessions: { ...s.sessions, [key]: { ...activityOf(s.sessions, key), unread: activityOf(s.sessions, key).unread + lines } } }))
  },

  markSeen: key => {
    if (activityOf(get().sessions, key).unread === 0) return
    set(s => ({ sessions: { ...s.sessions, [key]: { ...activityOf(s.sessions, key), unread: 0 } } }))
  },

  setMouseCaptured: (key, captured) => {
    if (activityOf(get().sessions, key).mouseCaptured === captured) return
    set(s => ({ sessions: { ...s.sessions, [key]: { ...activityOf(s.sessions, key), mouseCaptured: captured } } }))
  },

  remove: key => {
    if (!get().sessions[key]) return
    set(s => {
      const next = { ...s.sessions }
      delete next[key]
      return { sessions: next }
    })
  },
}))

/** xterm 里我们用得到的那部分缓冲区信息 */
interface BufferLike {
  active: {
    type: 'normal' | 'alternate'
    /** 光标在屏幕上的行（0 起） */
    cursorY: number
    /** 滚到底时视口顶部所在的缓冲区行 */
    baseY: number
    /** 当前视口顶部所在的缓冲区行 */
    viewportY: number
  }
}

/**
 * 一次输出写入终端后同步会话状态：
 * - 刷新「距底部行数」（输出会把内容往下推，停在原地就离底部更远）
 * - 输出新增了行，而终端此刻不可见（后台标签 / 最小化窗口）就累计未读行数；可见则视为已读
 *
 * 新增行数按光标绝对行号的变化算（滚到底时视口顶部行 + 光标在屏幕上的行，见 cursorBufferLine）：
 * 不能看缓冲区总行数，一屏以内的输出不会让它变化；也不能用当前视口顶部行，用户滚上去后它不动。
 * 原地刷新的进度条不换行，不计。
 *
 * @param container 终端挂载容器，用它判断内容此刻是否可见
 * @param cursorLineBefore 写入前光标所在的绝对行；备用屏上传 -1（不计未读）
 */
export function noteSessionOutput(
  key: string,
  term: { buffer: BufferLike },
  container: HTMLElement | null | undefined,
  cursorLineBefore: number,
): void {
  const buf = term.buffer.active
  const store = useTerminalActivityStore.getState()
  store.setBottomGap(key, Math.max(0, buf.baseY - buf.viewportY))
  if (buf.type !== 'normal' || cursorLineBefore < 0) return
  const grown = buf.baseY + buf.cursorY - cursorLineBefore
  if (grown <= 0) return
  const visible = !!container && container.isConnected && container.clientWidth > 0 && container.clientHeight > 0
  if (visible) store.markSeen(key)
  else store.addUnread(key, grown)
}

/** 终端内容是否停在底部 */
export function bottomGapOf(term: { buffer: BufferLike }): number {
  const buf = term.buffer.active
  return Math.max(0, buf.baseY - buf.viewportY)
}
