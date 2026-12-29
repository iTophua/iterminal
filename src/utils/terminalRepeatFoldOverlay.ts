/**
 * 重复日志行折叠的显示层：在终端容器里盖一层普通 DOM，
 * 把连续重复行盖住并标「相同行 ×N · 点击展开」；展开后原文可见，右侧 ×N 徽标点击可再收起。
 * 只影响显示：xterm 缓冲区、复制、搜索、命令历史都是原始内容。
 */
import type { Terminal as XTerm } from '@xterm/xterm'
import { useTerminalStore } from '../stores/terminalStore'
import { isTerminalFilterViewOpen, useTerminalFilterStore } from './terminalFilter'
import { getXtermCellMetrics, isAlternateBuffer } from './xtermMetrics'
import { collectLogicalLines, computeFoldSegments, findRepeatRuns, type RepeatRun } from './terminalRepeatFold'

interface FoldHitBox {
  left: number
  top: number
  width: number
  height: number
  action: 'expand' | 'collapse'
  key: string
}

interface FoldViewInstance {
  key: string
  terminal: XTerm
  container: HTMLElement
  root: HTMLDivElement
  disposables: Array<{ dispose: () => void }>
  unsubscribeStore: () => void
  unsubscribeFilter: () => void
  runs: RepeatRun[]
  runsDirty: boolean
  expanded: Set<string>
  hitBoxes: FoldHitBox[]
  refreshTimer: ReturnType<typeof setTimeout> | null
  onMouseDown: (ev: MouseEvent) => void
  dispose: () => void
}

const views = new Map<string, FoldViewInstance>()
const BADGE_WIDTH = 96

/** 立即刷新（主题/字体变化时由 Terminal 调用） */
export function refreshTerminalRepeatFoldViews(): void {
  for (const view of views.values()) renderFoldView(view)
}

/** 终端容器换了（经典 <-> 驾驶舱切换时终端实例被搬走）：把浮层与点击监听挪到新容器 */
export function reattachTerminalRepeatFoldView(key: string, container: HTMLElement): void {
  const view = views.get(key)
  if (!view) return
  if (view.container !== container) {
    view.container.removeEventListener('mousedown', view.onMouseDown, true)
    view.container = container
    if (view.root.parentElement !== container) container.appendChild(view.root)
    container.addEventListener('mousedown', view.onMouseDown, true)
  }
  view.runsDirty = true
  scheduleRefresh(view, 0)
}

/** 终端销毁时清理（由 Terminal.disposeTerminal 调用） */
export function disposeTerminalRepeatFoldView(key: string): void {
  const view = views.get(key)
  if (!view) return
  view.dispose()
}

function foldEnabled(): boolean {
  return useTerminalStore.getState().terminalSettings.repeatLineFold
}

function scheduleRefresh(view: FoldViewInstance, delay: number): void {
  if (view.refreshTimer !== null) {
    if (delay > 0) return
    clearTimeout(view.refreshTimer)
  }
  view.refreshTimer = setTimeout(() => {
    view.refreshTimer = null
    if (!foldEnabled()) {
      hideFoldView(view)
      return
    }
    if (view.runsDirty) recomputeRuns(view)
    renderFoldView(view)
  }, delay)
}

function recomputeRuns(view: FoldViewInstance): void {
  view.runsDirty = false
  if (isAlternateBuffer(view.terminal)) {
    view.runs = []
    return
  }
  view.runs = findRepeatRuns(collectLogicalLines(view.terminal.buffer.active))
}

function hideFoldView(view: FoldViewInstance): void {
  view.root.style.display = 'none'
  view.root.dataset.active = 'false'
  view.hitBoxes = []
  if (view.root.childNodes.length > 0) view.root.replaceChildren()
}

function renderFoldView(view: FoldViewInstance): void {
  const { terminal, container, root } = view
  const active = foldEnabled() && !isAlternateBuffer(terminal) && !isTerminalFilterViewOpen(view.key)
  if (!active) {
    hideFoldView(view)
    return
  }
  if (view.runsDirty) recomputeRuns(view)
  const screenEl = terminal.element?.querySelector('.xterm-screen') as HTMLElement | null
  if (!screenEl || view.runs.length === 0) {
    hideFoldView(view)
    return
  }

  const buf = terminal.buffer.active
  const vp = buf.viewportY
  const rows = terminal.rows
  const cursorRow = buf.baseY + buf.cursorY
  const segments = computeFoldSegments(view.runs, vp, rows, cursorRow)
  if (segments.length === 0) {
    hideFoldView(view)
    return
  }

  const screenRect = screenEl.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  const metrics = getXtermCellMetrics(terminal, screenEl)
  const cellH = metrics?.cellHeight ?? (rows > 0 ? screenRect.height / rows : 0)
  if (cellH <= 0 || screenRect.width <= 0) {
    hideFoldView(view)
    return
  }

  const opts = terminal.options
  const theme = opts.theme
  let bg = theme?.background
  let fg = theme?.foreground
  if (!bg || !fg) {
    const computed = getComputedStyle(terminal.element ?? container)
    bg = bg || computed.backgroundColor
    fg = fg || computed.color
  }
  const fontFamily = opts.fontFamily || 'Menlo, Monaco, Consolas, monospace'
  const fontSize = `${Math.max(10, (opts.fontSize ?? 13) - 1)}px`
  const left = screenRect.left - containerRect.left
  const topBase = screenRect.top - containerRect.top

  const fragment = document.createDocumentFragment()
  const hitBoxes: FoldHitBox[] = []

  for (const seg of segments) {
    const expanded = view.expanded.has(seg.run.key)
    if (expanded) {
      // 展开状态：原文可见，在首行右侧留一个 ×N 徽标，点它收起
      const badge = document.createElement('div')
      badge.className = 'term-repeat-fold-badge'
      badge.textContent = `↻ ×${seg.run.count} 收起`
      badge.style.left = `${left + screenRect.width - BADGE_WIDTH - 2}px`
      badge.style.top = `${topBase + (seg.badgeRow - vp) * cellH}px`
      badge.style.width = `${BADGE_WIDTH}px`
      badge.style.height = `${cellH}px`
      badge.style.background = bg
      badge.style.color = fg
      badge.style.fontFamily = fontFamily
      badge.style.fontSize = fontSize
      fragment.appendChild(badge)
      hitBoxes.push({
        left: screenRect.left + screenRect.width - BADGE_WIDTH - 2,
        top: screenRect.top + (seg.badgeRow - vp) * cellH,
        width: BADGE_WIDTH,
        height: cellH,
        action: 'collapse',
        key: seg.run.key,
      })
    } else {
      const coverHeight = (seg.coverEndRow - seg.coverStartRow + 1) * cellH
      const cover = document.createElement('div')
      cover.className = 'term-repeat-fold-cover'
      cover.style.left = `${left}px`
      cover.style.top = `${topBase + (seg.coverStartRow - vp) * cellH}px`
      cover.style.width = `${screenRect.width}px`
      cover.style.height = `${coverHeight}px`
      cover.style.background = bg
      cover.style.color = fg
      cover.style.fontFamily = fontFamily
      cover.style.fontSize = fontSize
      const label = document.createElement('span')
      label.className = 'term-repeat-fold-label'
      label.textContent = `↻ 相同行 ×${seg.run.count} · 点击展开`
      cover.appendChild(label)
      fragment.appendChild(cover)
      hitBoxes.push({
        left: screenRect.left,
        top: screenRect.top + (seg.coverStartRow - vp) * cellH,
        width: screenRect.width,
        height: coverHeight,
        action: 'expand',
        key: seg.run.key,
      })
    }
  }

  root.replaceChildren(fragment)
  root.style.display = 'block'
  root.dataset.active = 'true'
  view.hitBoxes = hitBoxes
}

export function mountTerminalRepeatFoldView(
  terminal: XTerm,
  container: HTMLElement,
  key: string,
): void {
  disposeTerminalRepeatFoldView(key)

  const root = document.createElement('div')
  root.className = 'term-repeat-fold-layer'
  root.setAttribute('aria-hidden', 'true')
  root.dataset.active = 'false'
  root.style.display = 'none'
  container.appendChild(root)

  const disposables: Array<{ dispose: () => void }> = []
  const expanded = new Set<string>()

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 0) return
    if (!foldEnabled() || isTerminalFilterViewOpen(key)) return
    if (terminal.buffer.active.type === 'alternate') return
    const hit = view.hitBoxes.find(b =>
      ev.clientX >= b.left && ev.clientX < b.left + b.width
      && ev.clientY >= b.top && ev.clientY < b.top + b.height,
    )
    if (!hit) return
    ev.preventDefault()
    ev.stopPropagation()
    if (hit.action === 'expand') expanded.add(hit.key)
    else expanded.delete(hit.key)
    renderFoldView(view)
  }

  const view: FoldViewInstance = {
    key,
    terminal,
    container,
    root,
    disposables,
    unsubscribeStore: () => {},
    unsubscribeFilter: () => {},
    runs: [],
    runsDirty: true,
    expanded,
    hitBoxes: [],
    refreshTimer: null,
    onMouseDown,
    dispose: () => {
      if (view.refreshTimer !== null) clearTimeout(view.refreshTimer)
      view.unsubscribeStore()
      view.unsubscribeFilter()
      for (const d of disposables) {
        try { d.dispose() } catch { /* 终端已销毁时忽略 */ }
      }
      view.container.removeEventListener('mousedown', onMouseDown, true)
      root.remove()
      views.delete(key)
    },
  }

  view.unsubscribeStore = useTerminalStore.subscribe((state, prev) => {
    if (state.terminalSettings.repeatLineFold !== prev.terminalSettings.repeatLineFold) {
      if (!state.terminalSettings.repeatLineFold) {
        expanded.clear()
        hideFoldView(view)
      } else {
        view.runsDirty = true
        scheduleRefresh(view, 0)
      }
    }
  })
  view.unsubscribeFilter = useTerminalFilterStore.subscribe((state, prev) => {
    if (state.filter !== prev.filter && foldEnabled()) scheduleRefresh(view, 0)
  })
  disposables.push(terminal.onWriteParsed(() => {
    // 功能关着时不跑折叠扫描，零开销
    if (!foldEnabled()) return
    view.runsDirty = true
    scheduleRefresh(view, 120)
  }))
  disposables.push(terminal.onScroll(() => renderFoldView(view)))
  disposables.push(terminal.onResize(() => {
    if (!foldEnabled()) return
    view.runsDirty = true
    scheduleRefresh(view, 0)
  }))
  disposables.push(terminal.buffer.onBufferChange(() => {
    expanded.clear()
    if (!foldEnabled()) return
    view.runsDirty = true
    scheduleRefresh(view, 0)
  }))
  container.addEventListener('mousedown', onMouseDown, true)

  views.set(key, view)
  if (foldEnabled()) {
    recomputeRuns(view)
    renderFoldView(view)
  }
}
