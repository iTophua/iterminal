/**
 * 终端输出冻结：冻结期间 shell-output 事件不写入 xterm，先攒在内存缓冲里，
 * 恢复时按顺序补写回终端（同时补跑语义着色、命令追踪等）。纯本端行为，不影响远端。
 */
import { create } from 'zustand'

export interface FreezePending {
  /** 缓冲区里攒了多少块输出 */
  chunks: number
  /** 原始字符数（不含 ANSI 之外的压缩；大约等于字节数） */
  bytes: number
  /** 是否因为超过上限丢弃了较早的输出 */
  truncated: boolean
}

interface FreezeStoreState {
  frozen: Record<string, boolean>
  /** 是否是「输出过快」自动暂停（手动恢复 / 手动冻结时清掉） */
  auto: Record<string, boolean>
  pending: Record<string, FreezePending>
  setFrozen: (key: string, frozen: boolean, auto?: boolean) => void
  setPending: (key: string, pending: FreezePending | null) => void
  clear: (key: string) => void
}

export const useTerminalFreezeStore = create<FreezeStoreState>((set) => ({
  frozen: {},
  auto: {},
  pending: {},

  setFrozen: (key, frozen, auto = false) => {
    set(s => {
      const nextAuto = { ...s.auto }
      if (frozen && auto) nextAuto[key] = true
      else delete nextAuto[key]
      return { frozen: { ...s.frozen, [key]: frozen }, auto: nextAuto }
    })
  },

  setPending: (key, pending) => {
    set(s => {
      const next = { ...s.pending }
      if (pending) next[key] = pending
      else delete next[key]
      return { pending: next }
    })
  },

  clear: (key) => {
    set(s => {
      if (!(key in s.frozen) && !(key in s.pending) && !(key in s.auto)) return s
      const frozen = { ...s.frozen }
      const pending = { ...s.pending }
      const auto = { ...s.auto }
      delete frozen[key]
      delete pending[key]
      delete auto[key]
      return { frozen, pending, auto }
    })
  },
}))

/** 冻结缓冲上限：超过后丢弃最旧的块（保留最新内容），避免后台刷屏吃光内存 */
export const MAX_FROZEN_CHARS = 4 * 1024 * 1024

export interface FrozenBuffer {
  items: Array<string | { eof: true }>
  bytes: number
  truncated: boolean
}

const buffers = new Map<string, FrozenBuffer>()
const resumeHandlers = new Map<string, () => void>()

export function isTerminalFrozen(key: string): boolean {
  return Boolean(useTerminalFreezeStore.getState().frozen[key])
}

/** 注册恢复时要执行的补写回调（由 shellOutput 的处理器登记） */
export function registerFreezeResume(key: string, fn: () => void): void {
  resumeHandlers.set(key, fn)
}

/** 把一块输出追加到冻结缓冲 */
export function appendFrozenPayload(key: string, payload: string | { eof: true }): void {
  if (!isTerminalFrozen(key)) return
  let buf = buffers.get(key)
  if (!buf) {
    buf = { items: [], bytes: 0, truncated: false }
    buffers.set(key, buf)
  }
  buf.items.push(payload)
  if (typeof payload === 'string') buf.bytes += payload.length

  if (buf.bytes > MAX_FROZEN_CHARS && buf.items.length > 1) {
    while (buf.bytes > MAX_FROZEN_CHARS && buf.items.length > 1) {
      const oldest = buf.items.shift()
      if (typeof oldest === 'string') buf.bytes -= oldest.length
      buf.truncated = true
    }
  }

  useTerminalFreezeStore.getState().setPending(key, {
    chunks: buf.items.length,
    bytes: buf.bytes,
    truncated: buf.truncated,
  })
}

/**
 * 切换冻结状态。冻结时开始缓存后续输出；恢复时立即把缓冲交给已登记的处理器按序补写。
 * 返回新的冻结状态（true = 已冻结）。
 */
export function toggleTerminalFreeze(key: string): boolean {
  const store = useTerminalFreezeStore.getState()
  if (!store.frozen[key]) {
    buffers.set(key, { items: [], bytes: 0, truncated: false })
    store.setFrozen(key, true, false)
    store.setPending(key, { chunks: 0, bytes: 0, truncated: false })
    return true
  }

  store.setFrozen(key, false)
  store.setPending(key, null)
  const resume = resumeHandlers.get(key)
  if (resume) {
    resume()
  } else {
    buffers.delete(key)
  }
  return false
}

/**
 * 输出过快时自动暂停（复用冻结机制）：开始缓存后续输出，并标记为自动暂停，
 * 界面提示「输出过快，已自动暂停」。返回是否成功进入自动暂停（已经冻结时返回 false）。
 */
export function autoFreezeTerminal(key: string): boolean {
  const store = useTerminalFreezeStore.getState()
  if (store.frozen[key]) return false
  buffers.set(key, { items: [], bytes: 0, truncated: false })
  store.setFrozen(key, true, true)
  store.setPending(key, { chunks: 0, bytes: 0, truncated: false })
  return true
}

/** 取出并清空某会话的冻结缓冲 */
export function takeFrozenBuffer(key: string): FrozenBuffer | null {
  const buf = buffers.get(key)
  buffers.delete(key)
  return buf ?? null
}

/** 会话关闭 / 终端销毁时清理 */
export function clearTerminalFreeze(key: string): void {
  buffers.delete(key)
  resumeHandlers.delete(key)
  useTerminalFreezeStore.getState().clear(key)
}

export function formatFreezeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
