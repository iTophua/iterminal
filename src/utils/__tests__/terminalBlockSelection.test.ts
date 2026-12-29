import { describe, expect, it, beforeEach } from 'vitest'
import type { IBuffer, IBufferCell, IBufferLine } from '@xterm/xterm'
import { blockSelectionText, clearBlockSelection, disposeBlockSelection, getBlockSelection, registerBlockSelectionCleanup, setBlockSelection } from '../terminalBlockSelection'
import { buildBlockSelectionHtml, type SelectionPalette } from '../terminalSelectionHtml'

const palette: SelectionPalette = {
  foreground: '#d8e0e8',
  background: '#161b22',
  ansi: Array.from({ length: 256 }, (_, i) => `#0000${i.toString(16).padStart(2, '0')}`),
}

function cell(text: string, opts: { fg?: number; width?: number } = {}): IBufferCell {
  return {
    getWidth: () => opts.width ?? 1,
    getChars: () => text,
    isFgDefault: () => opts.fg === undefined,
    isBgDefault: () => true,
    isFgPalette: () => opts.fg !== undefined,
    isBgPalette: () => false,
    getFgColor: () => opts.fg ?? 0,
    getBgColor: () => 0,
    isInverse: () => 0,
    isBold: () => 0,
    isItalic: () => 0,
    isDim: () => 0,
    isUnderline: () => 0,
    isStrikethrough: () => 0,
    isOverline: () => 0,
  } as unknown as IBufferCell
}

function lineOf(text: string): IBufferLine {
  const cells = [...text].map(ch => cell(ch))
  return {
    isWrapped: false,
    length: cells.length,
    getCell: (x: number) => cells[x],
    translateToString: () => text,
  }
}

function bufferOf(texts: string[]): IBuffer {
  const lines = texts.map(lineOf)
  return { getLine: (y: number) => lines[y] } as unknown as IBuffer
}

describe('矩形（块）选择', () => {
  const buffer = bufferOf([
    'NAME        STATUS    AGE',
    'web-1       Running   5d',
    'db-1        Exited    2d',
  ])

  it('按列取字，行尾空白裁掉', () => {
    const text = blockSelectionText(buffer, { startRow: 0, endRow: 3, startCol: 12, endCol: 19 })
    expect(text).toBe('STATUS\nRunning\nExited')
  })

  it('生成带颜色的 HTML，列边界保留', () => {
    const { html, text } = buildBlockSelectionHtml(buffer, { startRow: 1, endRow: 2, startCol: 12, endCol: 19 }, palette, 80)
    expect(text).toBe('Running')
    expect(html).toContain('<pre')
    expect(html).toContain('Running')
  })

  it('空选区返回空结果', () => {
    expect(buildBlockSelectionHtml(buffer, { startRow: 1, endRow: 1, startCol: 0, endCol: 3 }, palette, 80)).toEqual({ html: '', text: '' })
  })
})

describe('矩形选区状态与清理', () => {
  beforeEach(() => clearBlockSelection('c1_s1'))

  it('按会话保存 / 读取 / 清除', () => {
    setBlockSelection('c1_s1', { startRow: 0, endRow: 2, startCol: 1, endCol: 4 })
    expect(getBlockSelection('c1_s1')).toEqual({ startRow: 0, endRow: 2, startCol: 1, endCol: 4 })
    clearBlockSelection('c1_s1')
    expect(getBlockSelection('c1_s1')).toBeNull()
  })

  it('disposeBlockSelection 会执行登记的清理回调并清空选区', () => {
    let cleaned = 0
    setBlockSelection('c1_s1', { startRow: 0, endRow: 1, startCol: 0, endCol: 1 })
    registerBlockSelectionCleanup('c1_s1', () => { cleaned++ })
    disposeBlockSelection('c1_s1')
    expect(cleaned).toBe(1)
    expect(getBlockSelection('c1_s1')).toBeNull()
  })
})
