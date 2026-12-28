import { describe, expect, it } from 'vitest'
import type { IBuffer, IBufferCell, IBufferLine } from '@xterm/xterm'
import { buildSelectionHtml, paletteFromTheme, type SelectionPalette } from '../terminalSelectionHtml'

const palette: SelectionPalette = {
  foreground: '#d8e0e8',
  background: '#161b22',
  ansi: Array.from({ length: 256 }, (_, i) => `#0000${i.toString(16).padStart(2, '0')}`),
}

function cell(opts: { chars: string; fg?: number; bg?: number; fgDefault?: boolean; bold?: number; underline?: number; inverse?: number; width?: number }): IBufferCell {
  const c = {
    getWidth: () => opts.width ?? 1,
    getChars: () => opts.chars,
    isFgDefault: () => opts.fgDefault ?? opts.fg === undefined,
    isBgDefault: () => opts.bg === undefined,
    isFgPalette: () => opts.fg !== undefined,
    isBgPalette: () => opts.bg !== undefined,
    getFgColor: () => opts.fg ?? 0,
    getBgColor: () => opts.bg ?? 0,
    isInverse: () => opts.inverse ?? 0,
    isBold: () => opts.bold ?? 0,
    isItalic: () => 0,
    isDim: () => 0,
    isUnderline: () => opts.underline ?? 0,
    isStrikethrough: () => 0,
    isOverline: () => 0,
  }
  return c as unknown as IBufferCell
}

function line(cells: IBufferCell[], wrapped = false): IBufferLine {
  return {
    isWrapped: wrapped,
    length: cells.length,
    getCell: (x: number) => cells[x],
    translateToString: () => cells.map(c => c.getChars()).join(''),
  }
}

function bufferOf(lines: IBufferLine[]): IBuffer {
  return {
    getLine: (y: number) => lines[y],
  } as unknown as IBuffer
}

describe('paletteFromTheme', () => {
  it('16 色取主题、16-255 取 extendedAnsi，缺省时回退', () => {
    const p = paletteFromTheme({
      foreground: '#eeeeee',
      background: '#111111',
      red: '#ff0000',
      brightRed: '#ff5555',
      extendedAnsi: Array.from({ length: 240 }, (_, i) => `#ff00${i.toString(16).padStart(2, '0')}`),
    })
    expect(p.foreground).toBe('#eeeeee')
    expect(p.ansi[1]).toBe('#ff0000')
    expect(p.ansi[9]).toBe('#ff5555')
    expect(p.ansi[16]).toBe('#ff0000')
    expect(p.ansi[17]).toBe('#ff0001')
    expect(p.ansi.length).toBe(256)
    // 没给的白色 / 扩展色用默认值兜底
    expect(p.ansi[7]).toBeTruthy()
    const fallback = paletteFromTheme(undefined)
    expect(fallback.ansi.length).toBe(256)
  })
})

describe('buildSelectionHtml', () => {
  it('按单元格前景/背景/粗体/下划线生成 span，默认色不写内联样式', () => {
    const lines = [
      line([cell({ chars: 'O' }), cell({ chars: 'K', fg: 2, bold: 1 }), cell({ chars: '!', bg: 1, underline: 1 })]),
    ]
    const range = { start: { x: 0, y: 0 }, end: { x: 3, y: 0 } }
    const { html, text } = buildSelectionHtml(bufferOf(lines), range, palette, 80)
    expect(text).toBe('OK!')
    expect(html).toContain('O')
    expect(html).toContain(`<span style="color:#000002;font-weight:bold">K</span>`)
    expect(html).toContain('<span style="background-color:#000001;text-decoration:underline">!</span>')
    // <pre style="..."> 的属性值里不能再有双引号（字体名用单引号），否则 HTML 解析会把属性截断
    const preOpen = html.slice(0, html.indexOf('>'))
    expect(preOpen.match(/"/g)?.length).toBe(2)
    expect(preOpen).toContain("font-family:Menlo,Monaco,Consolas,'Liberation Mono',monospace")
  })

  it('跨行选区带换行、行尾空白裁掉、HTML 特殊字符转义', () => {
    const lines = [
      line([cell({ chars: '<' }), cell({ chars: 'a' }), cell({ chars: ' ' }), cell({ chars: ' ' })]),
      line([cell({ chars: '&' }), cell({ chars: 'b' })]),
    ]
    const range = { start: { x: 0, y: 0 }, end: { x: 2, y: 1 } }
    const { html, text } = buildSelectionHtml(bufferOf(lines), range, palette, 80)
    expect(text).toBe('<a\n&b')
    expect(html).toContain('&lt;a\n&amp;b')
  })

  it('软换行接回同一逻辑行，反色交换前景背景', () => {
    const lines = [
      line([cell({ chars: 'h' }), cell({ chars: 'i' })]),
      line([cell({ chars: 'x', fg: 4, inverse: 1 })], true),
    ]
    const range = { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } }
    const { text, html } = buildSelectionHtml(bufferOf(lines), range, palette, 80)
    expect(text).toBe('hix')
    expect(html).toContain('color:#161b22;background-color:#000004')
  })

  it('空选区返回空结果', () => {
    const r = buildSelectionHtml(bufferOf([]), { start: { x: 2, y: 0 }, end: { x: 2, y: 0 } }, palette, 80)
    expect(r).toEqual({ html: '', text: '' })
  })
})
