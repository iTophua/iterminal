import { describe, expect, it, beforeEach } from 'vitest'
import type { IBuffer, IBufferLine } from '@xterm/xterm'
import {
  collectFilterLines,
  createFilterMatcher,
  isTerminalFilterActive,
  isTerminalFilterViewOpen,
  iterateLogicalLines,
  useTerminalFilterStore,
} from '../terminalFilter'

function makeBuffer(rows: Array<{ text: string; wrapped?: boolean }>): IBuffer {
  const lines: IBufferLine[] = rows.map(row => ({
    isWrapped: Boolean(row.wrapped),
    translateToString: () => row.text,
  } as unknown as IBufferLine))
  return {
    length: lines.length,
    getLine: (y: number) => lines[y],
  } as unknown as IBuffer
}

describe('过滤匹配器', () => {
  it('普通模式：不区分大小写，返回所有不重叠区间', () => {
    const matcher = createFilterMatcher('err', 'normal')
    expect(matcher('Error: err ERR errno')).toEqual([[0, 3], [7, 10], [11, 14], [15, 18]])
  })

  it('全词模式：只匹配完整单词', () => {
    const matcher = createFilterMatcher('err', 'wholeWord')
    expect(matcher('err error errno err')).toEqual([[0, 3], [16, 19]])
  })

  it('正则模式：非法正则在调用时返回 null', () => {
    const matcher = createFilterMatcher('(', 'regex')
    expect(matcher('anything')).toBeNull()
  })

  it('正则模式：正确匹配并忽略零长度匹配', () => {
    const matcher = createFilterMatcher('foo\\d*', 'regex')
    expect(matcher('foo1 foo bar')).toEqual([[0, 4], [5, 8]])
  })
})

describe('过滤行收集', () => {
  const buffer = makeBuffer([
    { text: '2026-12-29 INFO starting server on 8080' },
    { text: '2026-12-29 ERROR connect failed' },
    { text: '2026-12-29 INFO retry' },
    { text: '2026-12-29 ERROR timeout after ' },
    { text: '30s', wrapped: true },
  ])

  it('软换行的多行拼成一条逻辑行后匹配', () => {
    const result = collectFilterLines(buffer, 'timeout after 30s', 'normal')
    expect(result.invalidRegex).toBe(false)
    expect(result.total).toBe(1)
    expect(result.lines[0].text).toBe('2026-12-29 ERROR timeout after 30s')
    expect(result.lines[0].ranges).toEqual([[17, 34]])
  })

  it('只匹配关键字的行，并统计总数', () => {
    const result = collectFilterLines(buffer, 'ERROR', 'normal')
    expect(result.total).toBe(2)
    expect(result.lines.map(l => l.text)).toEqual([
      '2026-12-29 ERROR connect failed',
      '2026-12-29 ERROR timeout after 30s',
    ])
  })

  it('超过 maxLines 时只保留前 maxLines 行，总数仍准确', () => {
    const many = makeBuffer(Array.from({ length: 10 }, (_, i) => ({ text: `line ${i} hit` })))
    const result = collectFilterLines(many, 'hit', 'normal', 3)
    expect(result.total).toBe(10)
    expect(result.lines).toHaveLength(3)
  })

  it('非法正则返回 invalidRegex', () => {
    const result = collectFilterLines(buffer, '[', 'regex')
    expect(result.invalidRegex).toBe(true)
    expect(result.lines).toEqual([])
  })

  it('iterateLogicalLines 按逻辑行 yield', () => {
    expect([...iterateLogicalLines(buffer)]).toEqual([
      '2026-12-29 INFO starting server on 8080',
      '2026-12-29 ERROR connect failed',
      '2026-12-29 INFO retry',
      '2026-12-29 ERROR timeout after 30s',
    ])
  })
})

describe('过滤视图状态', () => {
  beforeEach(() => useTerminalFilterStore.getState().clear())

  it('只有当前会话且有非空关键字时才激活；过滤视图打开（空关键字提示态）另有判定', () => {
    expect(isTerminalFilterActive('c1_s1')).toBe(false)
    expect(isTerminalFilterViewOpen('c1_s1')).toBe(false)
    useTerminalFilterStore.getState().setFilter({ sessionKey: 'c1_s1', query: 'ERROR', mode: 'normal' })
    expect(isTerminalFilterActive('c1_s1')).toBe(true)
    expect(isTerminalFilterViewOpen('c1_s1')).toBe(true)
    expect(isTerminalFilterActive('c2_s1')).toBe(false)
    useTerminalFilterStore.getState().setFilter({ sessionKey: 'c1_s1', query: '   ', mode: 'normal' })
    expect(isTerminalFilterActive('c1_s1')).toBe(false)
    // 空关键字时视图仍处于打开状态（显示输入提示），重复行折叠要让位
    expect(isTerminalFilterViewOpen('c1_s1')).toBe(true)
    useTerminalFilterStore.getState().clear()
    expect(isTerminalFilterActive('c1_s1')).toBe(false)
    expect(isTerminalFilterViewOpen('c1_s1')).toBe(false)
  })
})
