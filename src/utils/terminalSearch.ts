import type { ISearchOptions, SearchAddon } from '@xterm/addon-search'

export type TerminalSearchMode = 'normal' | 'regex' | 'wholeWord'

/** 搜索栏「报错」按钮用的正则：一键跳到下一条报错 */
export const ERROR_SEARCH_PATTERN = 'ERROR|FATAL|EXCEPTION|FAILED|PANIC|CRASH'

type SearchDecorations = NonNullable<ISearchOptions['decorations']>

/** 一轮搜索的结果：当前是第几个匹配、一共多少个 */
export interface TerminalSearchResult {
  sessionKey: string
  /** 从 0 开始 */
  index: number
  total: number
}

/** 终端背景色（#RRGGBB）是不是偏暗，用来选搜索高亮的配色 */
export function isDarkColor(hex: string | undefined): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex ?? '').trim())
  if (!m) return true
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return 0.299 * r + 0.587 * g + 0.114 * b < 128
}

// 搜索插件的颜色只认 #RRGGBB：其它匹配用琥珀色，当前匹配更亮；右侧标尺上同理，当前匹配用红色
const DARK_DECORATIONS: SearchDecorations = {
  matchBackground: '#3d3418',
  matchBorder: '#8a6d1f',
  matchOverviewRuler: '#f5b950',
  activeMatchBackground: '#b45309',
  activeMatchBorder: '#fbbf24',
  activeMatchColorOverviewRuler: '#ff7b86',
}

const LIGHT_DECORATIONS: SearchDecorations = {
  matchBackground: '#fde68a',
  matchBorder: '#f59e0b',
  matchOverviewRuler: '#d97706',
  activeMatchBackground: '#fbbf24',
  activeMatchBorder: '#b45309',
  activeMatchColorOverviewRuler: '#dc2626',
}

/** 搜索框里的「第几个 / 共几个」 */
export function formatSearchResult(result: TerminalSearchResult | null | undefined, sessionKey?: string): string {
  if (!result || (sessionKey && result.sessionKey !== sessionKey)) return '0 / 0'
  return `${result.index + 1} / ${result.total}`
}

/**
 * 在终端里搜索：高亮全部匹配（含右侧标尺上的位置），并跳到下一个 / 上一个。
 * 搜索词为空时只清掉高亮。非法正则等输入错误直接忽略。
 */
export function runTerminalSearch(
  addon: SearchAddon | undefined | null,
  text: string,
  mode: TerminalSearchMode,
  direction: 'next' | 'prev',
  themeBackground: string | undefined,
): void {
  if (!addon) return
  if (!text) {
    addon.clearDecorations()
    return
  }
  const options: ISearchOptions = {
    regex: mode === 'regex',
    wholeWord: mode === 'wholeWord',
    caseSensitive: false,
    incremental: direction === 'next',
    decorations: isDarkColor(themeBackground) ? DARK_DECORATIONS : LIGHT_DECORATIONS,
  }
  try {
    if (direction === 'next') addon.findNext(text, options)
    else addon.findPrevious(text, options)
  } catch (err) {
    // 输了还没写完的正则（如 "("）会抛 SyntaxError，属于正常输入过程
    if (!(err instanceof SyntaxError)) console.warn('[terminal] 搜索失败:', err)
  }
}
