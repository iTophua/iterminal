import { describe, expect, it } from 'vitest'
import type { IBuffer, IBufferLine } from '@xterm/xterm'
import { collectLogicalLines, computeFoldSegments, findRepeatRuns } from '../terminalRepeatFold'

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

describe('重复日志行折叠 · 逻辑行与分组', () => {
  it('软换行的多行并成一条逻辑行并记录行范围', () => {
    const buffer = makeBuffer([
      { text: 'hello ' },
      { text: 'world', wrapped: true },
      { text: 'single' },
    ])
    expect(collectLogicalLines(buffer)).toEqual([
      { startRow: 0, endRow: 1, text: 'hello world' },
      { startRow: 2, endRow: 2, text: 'single' },
    ])
  })

  it('连续完全相同的非空行才成组，空行不参与', () => {
    const lines = collectLogicalLines(makeBuffer([
      { text: 'same' },
      { text: 'same' },
      { text: 'same' },
      { text: 'other' },
      { text: '' },
      { text: '' },
      { text: 'same' },
    ]))
    const runs = findRepeatRuns(lines)
    expect(runs).toHaveLength(1)
    expect(runs[0].text).toBe('same')
    expect(runs[0].count).toBe(3)
    expect(runs[0].lines.map(l => l.startRow)).toEqual([0, 1, 2])
  })

  it('只有两行重复也会成组（2 次）', () => {
    const lines = collectLogicalLines(makeBuffer([{ text: 'dup' }, { text: 'dup' }]))
    const runs = findRepeatRuns(lines)
    expect(runs[0].count).toBe(2)
  })
})

describe('重复日志行折叠 · 视口折叠段', () => {
  const makeRuns = (texts: string[]) => findRepeatRuns(collectLogicalLines(
    makeBuffer(texts.map(text => ({ text }))),
  ))

  it('保留首行，覆盖后面的重复行', () => {
    const runs = makeRuns(['a', 'a', 'a', 'b'])
    const segments = computeFoldSegments(runs, 0, 10, 4)
    expect(segments).toHaveLength(1)
    expect(segments[0].coverStartRow).toBe(1)
    expect(segments[0].coverEndRow).toBe(2)
    expect(segments[0].badgeRow).toBe(0)
  })

  it('不盖住光标所在行', () => {
    const runs = makeRuns(['a', 'a', 'a'])
    // 光标在最后一行（第 2 行）：只覆盖第 1 行
    const segments = computeFoldSegments(runs, 0, 10, 2)
    expect(segments[0].coverStartRow).toBe(1)
    expect(segments[0].coverEndRow).toBe(1)
    // 光标在重复组中间（第 1 行）：没有可覆盖的行
    expect(computeFoldSegments(runs, 0, 10, 1)).toEqual([])
  })

  it('重复组从视口上方开始时，从视口顶部开始覆盖并保留原计数', () => {
    const runs = makeRuns(['a', 'a', 'a', 'a', 'a'])
    const segments = computeFoldSegments(runs, 2, 2, 10)
    expect(segments).toHaveLength(1)
    expect(segments[0].coverStartRow).toBe(2)
    expect(segments[0].coverEndRow).toBe(3)
    expect(segments[0].run.count).toBe(5)
    expect(segments[0].badgeRow).toBe(2)
  })

  it('重复组完全在视口外时不产生折叠段', () => {
    const runs = makeRuns(['a', 'a', 'a', 'b', 'b', 'b'])
    expect(computeFoldSegments(runs, 6, 2, 10)).toEqual([])
  })
})
