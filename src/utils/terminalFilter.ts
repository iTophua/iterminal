/**
 * 终端「过滤视图」（只看匹配行）的状态与纯函数。
 * 这是纯查看模式：按搜索框里的关键字/模式从缓冲区里挑出匹配行，
 * 在终端上方盖一层只读列表；不修改 xterm 缓冲区，关闭过滤/搜索就回到原始终端。
 */
import { create } from 'zustand'
import type { IBuffer } from '@xterm/xterm'
import type { TerminalSearchMode } from './terminalSearch'

export interface TerminalFilterState {
  sessionKey: string
  query: string
  mode: TerminalSearchMode
}

interface TerminalFilterStoreState {
  filter: TerminalFilterState | null
  setFilter: (filter: TerminalFilterState) => void
  clear: () => void
}

export const useTerminalFilterStore = create<TerminalFilterStoreState>((set) => ({
  filter: null,
  setFilter: (filter) => set({ filter }),
  clear: () => set({ filter: null }),
}))

/** 某个会话当前是否有有效关键字的过滤结果 */
export function isTerminalFilterActive(key: string): boolean {
  const f = useTerminalFilterStore.getState().filter
  return Boolean(f && f.sessionKey === key && f.query.trim().length > 0)
}

/** 某个会话的过滤视图是否打开（包括还没输入关键字的提示状态） */
export function isTerminalFilterViewOpen(key: string): boolean {
  const f = useTerminalFilterStore.getState().filter
  return Boolean(f && f.sessionKey === key)
}

/** 过滤视图最多渲染多少行匹配（再多只计数不渲染，避免大日志把 DOM 撑爆） */
export const MAX_FILTER_RENDER_LINES = 1000

export type MatchRange = [number, number]

function isWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 按搜索模式生成一行文本里的匹配区间（按出现顺序、互不重叠、[start, end)）。
 * 返回 null 表示正则表达式非法（用户还没输完）。
 */
export function createFilterMatcher(
  query: string,
  mode: TerminalSearchMode,
): (text: string) => MatchRange[] | null {
  if (!query) return () => []

  if (mode === 'regex') {
    let re: RegExp
    try {
      re = new RegExp(query, 'gi')
    } catch {
      return () => null
    }
    return (text) => {
      const ranges: MatchRange[] = []
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++
          if (re.lastIndex > text.length) break
          continue
        }
        ranges.push([m.index, m.index + m[0].length])
        if (ranges.length >= 500) break
      }
      return ranges
    }
  }

  const needle = query.toLowerCase()
  const len = needle.length
  return (text) => {
    const hay = text.toLowerCase()
    const ranges: MatchRange[] = []
    let from = 0
    while (from <= hay.length - len) {
      const idx = hay.indexOf(needle, from)
      if (idx < 0) break
      const end = idx + len
      if (mode !== 'wholeWord' || (!isWordChar(text[idx - 1]) && !isWordChar(text[end]))) {
        ranges.push([idx, end])
      }
      from = end
    }
    return ranges
  }
}

/**
 * 把终端缓冲区按「逻辑行」拆分：软换行的多行拼回一条（日志/JSON 被终端折行时仍按一整行过滤）。
 * 行尾空白已裁掉。
 */
export function* iterateLogicalLines(buffer: IBuffer): Generator<string> {
  let current = ''
  let started = false
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && started) {
      current += text
      continue
    }
    if (started) yield current
    current = text
    started = true
  }
  if (started) yield current
}

export interface FilterLine {
  text: string
  ranges: MatchRange[]
}

export interface FilterResult {
  /** 最多 maxLines 条，带匹配区间 */
  lines: FilterLine[]
  /** 匹配到的总行数（可能大于 lines.length） */
  total: number
  /** 正则非法时为 true（此时 lines 为空） */
  invalidRegex: boolean
}

/** 从终端缓冲区收集匹配行（纯函数，供过滤浮层与单测使用） */
export function collectFilterLines(
  buffer: IBuffer,
  query: string,
  mode: TerminalSearchMode,
  maxLines: number = MAX_FILTER_RENDER_LINES,
): FilterResult {
  const matcher = createFilterMatcher(query, mode)
  const lines: FilterLine[] = []
  let total = 0
  for (const text of iterateLogicalLines(buffer)) {
    const ranges = matcher(text)
    if (ranges === null) return { lines: [], total: 0, invalidRegex: true }
    if (ranges.length === 0) continue
    total++
    if (lines.length < maxLines) lines.push({ text, ranges })
  }
  return { lines, total, invalidRegex: false }
}

/** 正则输入是否合法（空串视为合法） */
export function isValidFilterRegex(query: string): boolean {
  if (!query) return true
  try {
    new RegExp(query)
    return true
  } catch {
    return false
  }
}

// 供单测/工具复用的正则转义（避免重复实现）
export { escapeRegExp }
