import type { IBuffer, IBufferCell, IBufferRange, ITheme } from '@xterm/xterm'
import type { BlockSelection } from './terminalBlockSelection'

/**
 * 终端选中内容 → 带颜色的 HTML（写进剪贴板的 text/html）。
 * 普通「复制」仍是纯文本（xterm 的 getSelection 已经会去掉 ANSI、把软换行接回一行）；
 * 这里额外读缓冲区的单元格样式，生成带前景/背景/粗体/斜体/下划线/删除线的 <pre>，
 * 粘贴到聊天、文档、笔记里时保留终端里的配色。
 */

export interface SelectionPalette {
  foreground: string
  background: string
  /** 256 色（0-15 基本色 + 16-255 扩展色） */
  ansi: string[]
}

const DEFAULT_ANSI_16 = [
  '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
]

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255]

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`
}

/** xterm 默认的 216 色立方 + 24 级灰阶（主题没带 extendedAnsi 时的兜底） */
function defaultExtendedAnsi(): string[] {
  const out: string[] = []
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        out.push(toHex(CUBE_LEVELS[r], CUBE_LEVELS[g], CUBE_LEVELS[b]))
      }
    }
  }
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10
    out.push(toHex(v, v, v))
  }
  return out
}

const DEFAULT_EXTENDED_ANSI = defaultExtendedAnsi()

/** 从 xterm 当前主题整理出 256 色调色板 */
export function paletteFromTheme(theme: ITheme | undefined): SelectionPalette {
  const fg = theme?.foreground ?? '#d4d4d4'
  const bg = theme?.background ?? '#1e1e1e'
  const keys = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
  ] as const
  const base16 = keys.map((key, i) => theme?.[key] ?? DEFAULT_ANSI_16[i])
  const extended = theme?.extendedAnsi && theme.extendedAnsi.length > 0
    ? DEFAULT_EXTENDED_ANSI.map((fallback, i) => theme.extendedAnsi?.[i] ?? fallback)
    : DEFAULT_EXTENDED_ANSI
  return { foreground: fg, background: bg, ansi: [...base16, ...extended] }
}

function colorFromCell(cell: IBufferCell, channel: 'fg' | 'bg', palette: SelectionPalette): string {
  const isDefault = channel === 'fg' ? cell.isFgDefault() : cell.isBgDefault()
  if (isDefault) return channel === 'fg' ? palette.foreground : palette.background
  const isPalette = channel === 'fg' ? cell.isFgPalette() : cell.isBgPalette()
  const value = channel === 'fg' ? cell.getFgColor() : cell.getBgColor()
  if (isPalette) {
    if (value >= 0 && value < palette.ansi.length) return palette.ansi[value]
  } else {
    // 真彩色：xterm 把 0xRRGGBB 放进同一个整数
    const rgb = value & 0xffffff
    return toHex((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)
  }
  return channel === 'fg' ? palette.foreground : palette.background
}

interface StyleSpec {
  color: string
  background: string
  bold: boolean
  italic: boolean
  underline: boolean
  strikethrough: boolean
  overline: boolean
  dim: boolean
}

function styleKeyOf(s: StyleSpec): string {
  return [s.color, s.background, s.bold ? 1 : 0, s.italic ? 1 : 0, s.underline ? 1 : 0, s.strikethrough ? 1 : 0, s.overline ? 1 : 0, s.dim ? 1 : 0].join('|')
}

function cssOf(s: StyleSpec, defaults: SelectionPalette): string {
  const css: string[] = []
  if (s.color.toLowerCase() !== defaults.foreground.toLowerCase()) css.push(`color:${s.color}`)
  if (s.background.toLowerCase() !== defaults.background.toLowerCase()) css.push(`background-color:${s.background}`)
  if (s.bold) css.push('font-weight:bold')
  if (s.italic) css.push('font-style:italic')
  if (s.dim) css.push('opacity:.7')
  const deco: string[] = []
  if (s.underline) deco.push('underline')
  if (s.strikethrough) deco.push('line-through')
  if (s.overline) deco.push('overline')
  if (deco.length > 0) css.push(`text-decoration:${deco.join(' ')}`)
  return css.join(';')
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

interface Segment {
  text: string
  styleKey: string
  style: StyleSpec
}

function appendCell(segments: Segment[], ch: string, style: StyleSpec): void {
  const key = styleKeyOf(style)
  const last = segments[segments.length - 1]
  if (last && last.styleKey === key) {
    last.text += ch
  } else {
    segments.push({ text: ch, styleKey: key, style })
  }
}

function trimTrailingSpaces(segments: Segment[]): void {
  while (segments.length > 0) {
    const last = segments[segments.length - 1]
    last.text = last.text.replace(/[ \t]+$/, '')
    if (last.text.length > 0) break
    segments.pop()
  }
}

export interface SelectionHtmlResult {
  html: string
  text: string
}

/**
 * 把缓冲区 range 内的选区导出成带格式的 HTML 与纯文本。
 * 坐标与 xterm 的 getSelectionPosition() 一致：x 为 0 基列、end.x 为排他列，y 为缓冲区行号（含回滚）。
 */
export function buildSelectionHtml(
  buffer: IBuffer,
  range: IBufferRange,
  palette: SelectionPalette,
  cols: number,
): SelectionHtmlResult {
  const { start, end } = range
  if (end.y < start.y || (end.y === start.y && end.x <= start.x)) return { html: '', text: '' }

  const lines: Segment[][] = []
  for (let y = start.y; y <= end.y; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    const from = y === start.y ? start.x : 0
    const to = y === end.y ? end.x : Math.min(line.length, cols)
    if (to <= from) continue

    const segments: Segment[] = []
    for (let x = from; x < to; x++) {
      const cell = line.getCell(x)
      if (!cell) continue
      if (cell.getWidth() === 0) continue
      const chars = cell.getChars() || ' '
      let fg = colorFromCell(cell, 'fg', palette)
      let bg = colorFromCell(cell, 'bg', palette)
      if (cell.isInverse()) {
        const tmp = fg
        fg = bg
        bg = tmp
      }
      appendCell(segments, chars, {
        color: fg,
        background: bg,
        bold: cell.isBold() > 0,
        italic: cell.isItalic() > 0,
        underline: cell.isUnderline() > 0,
        strikethrough: cell.isStrikethrough() > 0,
        overline: cell.isOverline() > 0,
        dim: cell.isDim() > 0,
      })
      // 宽字符占两列，跳过占位格
      if (cell.getWidth() === 2) x++
    }
    trimTrailingSpaces(segments)
    if (line.isWrapped && lines.length > 0 && y !== start.y) {
      // 软换行：续行接到上一逻辑行（与 xterm 复制纯文本的行为一致）
      const prev = lines[lines.length - 1]
      for (const seg of segments) {
        const last = prev[prev.length - 1]
        if (last && last.styleKey === seg.styleKey) last.text += seg.text
        else prev.push(seg)
      }
    } else {
      lines.push(segments)
    }
  }

  const text = lines.map(line => line.map(s => s.text).join('')).join('\n')
  if (!text) return { html: '', text: '' }

  const body = lines.map((line) => {
    if (line.length === 0) return ''
    return line.map((seg) => {
      const css = cssOf(seg.style, palette)
      return css ? `<span style="${css}">${escapeHtml(seg.text)}</span>` : escapeHtml(seg.text)
    }).join('')
  }).join('\n')

  const preStyle = [
    'margin:0',
    'padding:8px 10px',
    `background:${palette.background}`,
    `color:${palette.foreground}`,
    'font-family:Menlo,Monaco,Consolas,\'Liberation Mono\',monospace',
    'font-size:12px',
    'line-height:1.5',
    'white-space:pre-wrap',
    'word-break:break-all',
    'border-radius:6px',
  ].join(';')

  return { html: `<pre style="${preStyle}">${body}</pre>`, text }
}

/**
 * 矩形（块）选区 → 带格式的 HTML 与纯文本：按列取 [startCol, endCol)、逐行裁掉行尾空白，
 * 不做软换行合并（保持表格列对齐）。与 buildSelectionHtml 共用单元格样式生成逻辑。
 */
export function buildBlockSelectionHtml(
  buffer: IBuffer,
  sel: BlockSelection,
  palette: SelectionPalette,
  cols: number,
): SelectionHtmlResult {
  if (sel.endRow <= sel.startRow || sel.endCol <= sel.startCol) return { html: '', text: '' }

  const lines: Segment[][] = []
  for (let y = sel.startRow; y < sel.endRow; y++) {
    const line = buffer.getLine(y)
    if (!line) {
      lines.push([])
      continue
    }
    const to = Math.min(sel.endCol, line.length, cols)
    const segments: Segment[] = []
    for (let x = sel.startCol; x < to; x++) {
      const cell = line.getCell(x)
      if (!cell) continue
      if (cell.getWidth() === 0) continue
      const chars = cell.getChars() || ' '
      let fg = colorFromCell(cell, 'fg', palette)
      let bg = colorFromCell(cell, 'bg', palette)
      if (cell.isInverse()) {
        const tmp = fg
        fg = bg
        bg = tmp
      }
      appendCell(segments, chars, {
        color: fg,
        background: bg,
        bold: cell.isBold() > 0,
        italic: cell.isItalic() > 0,
        underline: cell.isUnderline() > 0,
        strikethrough: cell.isStrikethrough() > 0,
        overline: cell.isOverline() > 0,
        dim: cell.isDim() > 0,
      })
      if (cell.getWidth() === 2) x++
    }
    trimTrailingSpaces(segments)
    lines.push(segments)
  }

  const text = lines.map(line => line.map(s => s.text).join('')).join('\n')
  if (!text) return { html: '', text: '' }

  const body = lines.map((line) => {
    if (line.length === 0) return ''
    return line.map((seg) => {
      const css = cssOf(seg.style, palette)
      return css ? `<span style="${css}">${escapeHtml(seg.text)}</span>` : escapeHtml(seg.text)
    }).join('')
  }).join('\n')

  const preStyle = [
    'margin:0',
    'padding:8px 10px',
    `background:${palette.background}`,
    `color:${palette.foreground}`,
    'font-family:Menlo,Monaco,Consolas,\'Liberation Mono\',monospace',
    'font-size:12px',
    'line-height:1.5',
    'white-space:pre-wrap',
    'word-break:break-all',
    'border-radius:6px',
  ].join(';')

  return { html: `<pre style="${preStyle}">${body}</pre>`, text }
}
