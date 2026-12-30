/**
 * 终端页用到的纯函数与类型（不依赖 React 运行时，从 Terminal.tsx 抽出便于复用与单测）。
 * 需要 hook 或组件上下文的逻辑请留在 Terminal.tsx / hooks 里。
 */
import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { SplitPane, ConnectedConnection } from '../../stores/terminalStore'
import { getVisibleSessions } from '../../utils/paneUtils'
import { getXtermCellMetrics } from '../../utils/xtermMetrics'
import { renderSnippet, type RenderedSnippet } from '../../utils/snippetVariables'
import type { TerminalContext } from '../../services/ai'
import type { Connection } from '../../types/shared'

/** readTerminalContext 只需要 xterm 缓冲区的这几个成员 */
export interface TerminalBufferView {
  length: number
  getLine(line: number): { translateToString(trimRight?: boolean): string } | undefined
}

/** 片段里的 {{host}} 之类按这条连接展开 */
export const snippetContextOf = (connection: Pick<Connection, 'host' | 'port' | 'username' | 'name'>) =>
  (command: string): RenderedSnippet =>
    renderSnippet(command, { host: connection.host, port: connection.port, user: connection.username, name: connection.name })

/** 所有分屏当前显示的会话 id。切换会话标签后它会变，用来驱动给新显示出来的会话补建终端 */
export function activeSessionsKey(pane: SplitPane): string {
  if (pane.children && pane.children.length > 0) return pane.children.map(activeSessionsKey).join('|')
  return pane.activeSessionId ?? ''
}

/** 终端缓冲区某一行的文本 */
export function readBufferLine(term: { buffer: { active: { getLine(line: number): { translateToString(trimRight?: boolean): string } | undefined } } }, line: number): string {
  try {
    return term.buffer.active.getLine(line)?.translateToString(true).trim() ?? ''
  } catch {
    return ''
  }
}

/** 交给 AI 的命令输出上限：行数与字符数 */
export const AI_OUTPUT_MAX_LINES = 150
export const AI_OUTPUT_MAX_CHARS = 12000

/** 交给 AI 的选中文本上限：行数与字符数（与命令输出同一量级） */
export const AI_SELECTION_MAX_LINES = 150
export const AI_SELECTION_MAX_CHARS = 12000

/**
 * 按字符数截断，不把代理对（emoji 等）从中间劈开：半截的代理项经 IPC 传给后端，会让整次请求在反序列化时失败
 */
export function truncateChars(text: string, maxChars: number): string {
  const head = text.slice(0, maxChars)
  const last = head.charCodeAt(head.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head
}

/** 选区被截断时的两条说明。长度计入上限，截断后的总长不会超过 AI_SELECTION_MAX_CHARS */
const SELECTION_LINES_NOTE = (total: number, omitted: number) => `…（选区共 ${total} 行，已省略后面的 ${omitted} 行）\n`
const SELECTION_CHARS_NOTE = '\n…（选区过长，已截断）'

/**
 * 选中文本过长时只保留开头一段，并注明省略了多少。
 * 选区是用户在终端里划出来的，可能是全选（几万行），不设上限的话会原样进入请求；开头最可能是用户有意选中的重点。
 * 所有把终端选区交给 AI 的入口都要经过这里（终端上下文、右键「发送到 AI 对话」「AI 分析」「格式化查看 → 交给 AI」）
 */
export function clipSelection(selection: string): string {
  if (!selection.trim()) return ''
  // Windows 上 xterm 的选区用 \r\n 换行，统一成 \n（后端也是按 \n 处理的）
  const lines = selection.replace(/\r\n/g, '\n').split('\n')
  let text = lines.slice(0, AI_SELECTION_MAX_LINES).join('\n')
  if (lines.length > AI_SELECTION_MAX_LINES) {
    text = SELECTION_LINES_NOTE(lines.length, lines.length - AI_SELECTION_MAX_LINES) + text
  }
  if (text.length > AI_SELECTION_MAX_CHARS) {
    text = truncateChars(text, AI_SELECTION_MAX_CHARS - SELECTION_CHARS_NOTE.length) + SELECTION_CHARS_NOTE
  }
  return text
}

export type BufferReader = { buffer: { active: { length: number; baseY: number; cursorY: number; getLine(line: number): { translateToString(trimRight?: boolean): string } | undefined } } }

/**
 * 光标在缓冲区里的绝对行号。按「滚到底时视口顶部所在的行」算，而不是当前视口顶部：
 * 用户把视口滚上去以后，当前视口顶部不再对应光标所在的屏幕行
 */
export function cursorBufferLine(buf: { baseY: number; cursorY: number }): number {
  return buf.baseY + buf.cursorY
}

/**
 * 命令开始（OSC 133;C）时光标所在的位置因 shell 集成的实现而异：
 * 多数是回车之后、输出之前，光标已停在命令行下一行的行首（那一行还是空的）；
 * 也有还在命令行行尾的。两种都归一成「命令行文本」和「输出从哪一行开始」。
 */
export function noteCommandStart(term: BufferReader, cursorLine: number): { command: string; outputStart: number } {
  if (readBufferLine(term, cursorLine)) {
    return { command: readBufferLine(term, cursorLine), outputStart: cursorLine + 1 }
  }
  return { command: readBufferLine(term, cursorLine - 1), outputStart: cursorLine }
}

/**
 * 读取一条命令的输出（输出起始行到光标当前位置的缓冲区内容）。
 * 输出很长时只保留最后一段，前面注明省略了多少行。
 */
export function captureCommandOutput(term: BufferReader, outputStart: number): string {
  const buf = term.buffer.active
  const end = Math.min(cursorBufferLine(buf), buf.length - 1)
  const lines: string[] = []
  for (let i = outputStart; i <= end; i++) {
    lines.push(readBufferLine(term, i))
  }
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  if (lines.length === 0) return ''
  let text = lines.slice(-AI_OUTPUT_MAX_LINES).join('\n')
  if (lines.length > AI_OUTPUT_MAX_LINES) text = `…（前面省略 ${lines.length - AI_OUTPUT_MAX_LINES} 行）\n${text}`
  if (text.length > AI_OUTPUT_MAX_CHARS) text = `${truncateChars(text, AI_OUTPUT_MAX_CHARS)}\n…（已截断）`
  return text
}

// 获取分组 CSS 类名（用于环境标签主题适配）
export function getGroupClass(group: string): string {
  const map: Record<string, string> = {
    '生产环境': 'group-accent-production',
    '开发环境': 'group-accent-development',
    '测试环境': 'group-accent-test',
  }
  return map[group] || 'group-accent-default'
}

/** shell-output 事件载荷：正常是输出文本；输出流结束时后端发 { eof: true } */
export type ShellOutputPayload = string | { eof: true }

/**
 * 适配终端尺寸。FitAddon.fit() 在终端未挂载到 DOM 或尺寸为 0 时会抛错；批量适配时单个失败不应影响其余终端。
 *
 * 适配之后还要再核对一次。DOM 渲染器里的字符格宽度不是字体度量值，而是按「当前列数」反推出来的
 * （round(格宽 × 列数) / 列数）：列数多时误差可以忽略，列数很少时偏差明显——14px 的 Maple Mono 实测 2 列时 8.5px
 * （实际 8.4px）、6 列时 8.33px。终端刚从很小的尺寸放大时（窗口缩窄再放大、极窄的分屏拖宽、页面刚挂载时容器
 * 还没布局），fit() 按旧列数下的格宽算列数，会少算（140 列而不是 142 列，右边空出一截）或多算（143 列，最后一列
 * 溢出被裁掉）；之后容器尺寸不再变化，不会再自动修正。
 *
 * fit() 之后格宽已按新列数重新取整，这时再提议一次尺寸，不一致就再适配，直到连续两次提议一致（最多 3 轮）。
 * 少数宽度上这个取整映射本身没有不动点（两个列数之间来回，例如可用宽度 832px 时 98 ↔ 99）：提议回到出现过的
 * 尺寸就停在那里，与准确值至多相差一列。
 * 尺寸已经正确时，中间那次 fit() 不会 resize。
 *
 * 前提：终端留白（上下与左侧 8px）放在 .xterm 元素上（.term-inner .xterm / .ck-term-inner .xterm），不要放在它的父容器上。
 * FitAddon 读父容器的 computed height（box-sizing: border-box 下含 padding），却只减 .xterm 自己的 padding；
 * 留白放在容器上时它会多算行数，填满后最后一行被容器的 overflow: hidden 裁掉一部分。
 *
 * 行数方面会按 terminalRowPlan 多做一行、把整数行余量从顶部裁掉（见那里注释），所以 fit 完再套一次
 * applyRowPlan；裁切用 CSS 变量 --xterm-top-clip 控制。
 */
export function fitQuietly(addon: FitAddon | undefined): void {
  if (!addon) return
  try {
    const term = terminalOf(addon)
    const element = term?.element
    // 先清零上次的顶部裁切，按完整高度重新算行数（FitAddon 读父容器高度与 .xterm padding，不受裁切影响）
    element?.style.setProperty('--xterm-top-clip', '0px')
    addon.fit()
    const seen = new Set<string>()
    for (let round = 0; round < 3; round++) {
      const proposed = addon.proposeDimensions()
      if (!proposed) break
      const size = `${proposed.cols}x${proposed.rows}`
      if (seen.has(size)) break
      seen.add(size)
      addon.fit()
      const settled = addon.proposeDimensions()
      if (!settled || (settled.cols === proposed.cols && settled.rows === proposed.rows)) break
    }
    if (term && element) applyRowPlan(term, element)
  } catch {
    // 终端尚未挂载或容器尺寸为 0：没有可适配的尺寸，跳过
  }
}

export interface TerminalRowPlan {
  /** 目标行数（向上多算了一行时为原行数 + 1） */
  rows: number
  /** 需要从顶部裁掉（整体上移）的整数像素；0 表示刚好整除、不需要裁 */
  clip: number
}

/**
 * 整数行余量处理：FitAddon 只能放整数行，最后一行和容器底部之间会剩下 0～(行高-1)px 的余量，
 * 加上底部留白就是底部工具栏上方那一大截空白。这里把行数向上多算一行，超出的部分从顶部裁掉
 * （配合 CSS 的 height / translateY 与父容器 overflow: hidden）：底部紧贴固定留白、工具栏不变，
 * 顶部被裁掉的是最老的一行——终端本来就能滚动，少掉这点也比底部悬一大块空白好。
 * 真正是否裁切由 syncTerminalTopClip 按屏上内容决定：空屏或内容没铺满时留在下方空行里，不会切到第一行。
 *
 * @param availableHeight 父容器高度减掉上下 padding 后的可用高度
 * @param rows            FitAddon 算出的整数行数
 * @param cellHeight      xterm 单元格高度（CSS 像素）
 */
export function terminalRowPlan(availableHeight: number, rows: number, cellHeight: number): TerminalRowPlan {
  if (![availableHeight, rows, cellHeight].every(Number.isFinite) || rows <= 0 || cellHeight <= 0) {
    return { rows, clip: 0 }
  }
  const leftover = availableHeight - rows * cellHeight
  // 不到半个像素当刚好整除；负值或超出一行说明尺寸还没稳定（刚改字号还没重新量），不处理
  if (leftover <= 0.5 || leftover >= cellHeight) return { rows, clip: 0 }
  const target = rows + 1
  const clip = Math.round(target * cellHeight - availableHeight)
  return { rows: target, clip: Math.max(0, clip) }
}

/** 按当前屏幕内容决定要不要启用顶部裁切：正常屏最底下一行有内容时裁（余量藏到顶部），否则不裁 */
export function syncTerminalTopClip(term: XTerm): void {
  const element = term.element
  if (!element) return
  const maxClip = Number(element.dataset.topClip || '0')
  let clip = 0
  if (maxClip > 0) {
    const buf = term.buffer.active
    if (buf.type === 'normal') {
      const bottom = buf.getLine(buf.viewportY + term.rows - 1)
      if (bottom && bottom.translateToString(true).trim().length > 0) clip = maxClip
    }
  }
  const value = `${clip}px`
  if (element.style.getPropertyValue('--xterm-top-clip') !== value) {
    element.style.setProperty('--xterm-top-clip', value)
  }
}

/** FitAddon 没把终端实例暴露在类型里；对齐行位置时读内部字段，取不到就跳过 */
function terminalOf(addon: FitAddon): XTerm | undefined {
  const term = (addon as unknown as { _terminal?: XTerm })._terminal
  return term?.element ? term : undefined
}

function applyRowPlan(term: XTerm, element: HTMLElement): void {
  const parent = element.parentElement
  const metrics = getXtermCellMetrics(term)
  if (!parent || !metrics) return
  // 与 FitAddon 的取值方式一致：父容器 computed height 与 .xterm 自己的 padding 都用 parseInt
  const parentHeight = parseInt(window.getComputedStyle(parent).height)
  const style = window.getComputedStyle(element)
  const available = parentHeight - parseInt(style.paddingTop) - parseInt(style.paddingBottom)
  // 备用屏（vim / less / tmux 等全屏程序）不裁顶部：保持 FitAddon 的整行数，避免切掉程序自己的顶栏
  const plan = term.buffer.active.type === 'normal'
    ? terminalRowPlan(available, term.rows, metrics.cellHeight)
    : { rows: term.rows, clip: 0 }
  if (plan.rows !== term.rows) term.resize(term.cols, plan.rows)
  element.dataset.topClip = String(plan.clip)
  syncTerminalTopClip(term)
}

/** 分屏树的结构键：只由 pane id 与嵌套关系决定（不含会话数），用作 Group 的 React key */
export function paneTreeKey(pane: SplitPane): string {
  if (pane.children && pane.children.length > 0) {
    return `${pane.id}-[${pane.children.map(paneTreeKey).join(',')}]`
  }
  return pane.id
}

/** 活动连接的分屏结构键：叶子 pane 带上会话数，会话增减时也会变化 */
export function paneLayoutKey(pane: SplitPane): string {
  if (pane.children && pane.children.length > 0) {
    return `${pane.id}-[${pane.children.map(paneLayoutKey).join(',')}]`
  }
  return `${pane.id}-${pane.sessions.length}`
}

/** 当前实际渲染的连接里，所有可见会话的签名（连接_会话_shellId）。可见会话集合一变它就变 */
export function visibleSessionsKeyOf(connections: ConnectedConnection[]): string {
  return connections
    .flatMap(c => getVisibleSessions(c.rootPane).map(s => `${s.connectionId}_${s.id}_${s.shellId ?? ''}`))
    .join('|')
}

/**
 * 交给 AI 的终端上下文：选区、最近输出（有上限）、当前目录。
 * 只在事件回调里调用（读的是终端缓冲区的当下内容），不参与渲染
 */
export function readTerminalContext(
  term: { buffer: { active: TerminalBufferView }; getSelection(): string | undefined },
  cwd: string | undefined,
): TerminalContext {
  const N = 200
  const buf = term.buffer.active
  const start = Math.max(0, buf.length - N)
  const lines: string[] = []
  for (let i = start; i < buf.length; i++) {
    lines.push(buf.getLine(i)?.translateToString(true) || '')
  }
  const recentOutput = lines.join('\n')
  const selection = clipSelection(term.getSelection() || '')
  const ctx: TerminalContext = {}
  if (selection.trim()) ctx.selection = selection
  const totalSize = recentOutput.length + selection.length
  if (totalSize < 8000 && recentOutput.trim()) ctx.recentOutput = recentOutput
  if (cwd) ctx.cwd = cwd
  return ctx
}
