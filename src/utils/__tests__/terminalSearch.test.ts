import { describe, expect, it, vi } from 'vitest'
import type { SearchAddon } from '@xterm/addon-search'
import { ERROR_SEARCH_PATTERN, formatSearchResult, isDarkColor, runTerminalSearch } from '../terminalSearch'

function fakeAddon() {
  return {
    findNext: vi.fn(() => true),
    findPrevious: vi.fn(() => false),
    clearDecorations: vi.fn(),
  } as unknown as SearchAddon
}

describe('terminalSearch', () => {
  it('isDarkColor：按亮度判断背景明暗；认不出的颜色当深色', () => {
    expect(isDarkColor('#0B0D12')).toBe(true)
    expect(isDarkColor('#1E1E1E')).toBe(true)
    expect(isDarkColor('#FFFFFF')).toBe(false)
    expect(isDarkColor('#FDF6E3')).toBe(false)
    expect(isDarkColor(undefined)).toBe(true)
    expect(isDarkColor('var(--bg)')).toBe(true)
  })

  it('formatSearchResult：显示第几个 / 共几个；没有结果或不是这个终端的显示 0 / 0', () => {
    const result = { sessionKey: 'a', index: 2, total: 17 }
    expect(formatSearchResult(result)).toBe('3 / 17')
    expect(formatSearchResult(null)).toBe('0 / 0')
    expect(formatSearchResult(result, 'b')).toBe('0 / 0')
    expect(formatSearchResult(result, 'a')).toBe('3 / 17')
  })

  it('搜索时带上高亮配色，深浅背景各用一套', () => {
    const addon = fakeAddon()
    runTerminalSearch(addon, 'ERROR', 'normal', 'next', '#0B0D12')
    expect(addon.findNext).toHaveBeenCalledWith('ERROR', expect.objectContaining({
      regex: false, wholeWord: false, caseSensitive: false,
      decorations: expect.objectContaining({ matchOverviewRuler: '#f5b950' }),
    }))

    runTerminalSearch(addon, 'ERROR', 'regex', 'prev', '#FFFFFF')
    expect(addon.findPrevious).toHaveBeenCalledWith('ERROR', expect.objectContaining({
      regex: true, incremental: false,
      decorations: expect.objectContaining({ matchOverviewRuler: '#d97706' }),
    }))
  })

  it('搜索词为空时只清掉高亮，不发起搜索', () => {
    const addon = fakeAddon()
    runTerminalSearch(addon, '', 'normal', 'next', '#0B0D12')
    expect(addon.findNext).not.toHaveBeenCalled()
    expect(addon.clearDecorations).toHaveBeenCalledTimes(1)
  })

  it('没有搜索插件（终端还没建好）时什么都不做', () => {
    expect(() => runTerminalSearch(undefined, 'x', 'normal', 'next', '#000000')).not.toThrow()
  })

  it('一键报错的正则能匹配常见报错词，匹配时不区分大小写由搜索选项保证', () => {
    const re = new RegExp(ERROR_SEARCH_PATTERN, 'i')
    for (const word of ['ERROR', 'error', 'FATAL', 'Exception', 'failed', 'PANIC', 'crash']) {
      expect(re.test(word)).toBe(true)
    }
    expect(re.test('WARNING')).toBe(false)
  })
})
