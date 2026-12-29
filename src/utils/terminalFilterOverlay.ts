/**
 * 终端过滤视图的 DOM 浮层：挂在终端容器里，显示搜索关键字匹配的行（只读列表）。
 * 不修改 xterm 缓冲区；随输出、搜索词/模式、过滤开关实时更新。
 */
import type { Terminal as XTerm } from '@xterm/xterm'
import { collectFilterLines, MAX_FILTER_RENDER_LINES, useTerminalFilterStore } from './terminalFilter'
import { isAlternateBuffer } from './xtermMetrics'

interface FilterViewOptions {
  /** 点浮层里的「退出过滤」时通知 Terminal 把过滤开关关掉 */
  onExit: () => void
}

interface FilterViewInstance {
  key: string
  terminal: XTerm
  container: HTMLElement
  root: HTMLDivElement
  countEl: HTMLSpanElement
  queryEl: HTMLElement
  hintEl: HTMLSpanElement
  footerEl: HTMLDivElement
  listEl: HTMLDivElement
  opts: FilterViewOptions
  disposables: Array<{ dispose: () => void }>
  unsubscribe: () => void
  renderTimer: ReturnType<typeof setTimeout> | null
  lastQueryKey: string
  dispose: () => void
}

const views = new Map<string, FilterViewInstance>()

/** 立即刷新（主题/字体变化时由 Terminal 调用，避免等下一次输出） */
export function refreshTerminalFilterViews(): void {
  for (const view of views.values()) renderFilterView(view)
}

/** 终端容器换了（经典 <-> 驾驶舱切换时终端实例被搬走）：把浮层重新挂到新容器 */
export function reattachTerminalFilterView(key: string, container: HTMLElement): void {
  const view = views.get(key)
  if (!view) return
  if (view.container !== container) {
    view.container = container
    if (view.root.parentElement !== container) container.appendChild(view.root)
  }
  renderFilterView(view)
}

/** 终端销毁时清理（由 Terminal.disposeTerminal 调用） */
export function disposeTerminalFilterView(key: string): void {
  const view = views.get(key)
  if (!view) return
  view.dispose()
}

function renderFilterView(view: FilterViewInstance): void {
  const { root, terminal, key, listEl, countEl, queryEl, hintEl, footerEl } = view
  const state = useTerminalFilterStore.getState().filter
  if (!state || state.sessionKey !== key || isAlternateBuffer(terminal)) {
    root.style.display = 'none'
    root.dataset.active = 'false'
    view.lastQueryKey = ''
    return
  }

  const { query, mode } = state
  const emptyQuery = query.trim().length === 0
  const queryKey = `${query}\u0000${mode}`
  const keyChanged = view.lastQueryKey !== queryKey
  view.lastQueryKey = queryKey

  const opts = terminal.options
  root.style.fontFamily = opts.fontFamily || 'Menlo, Monaco, Consolas, monospace'
  root.style.fontSize = `${opts.fontSize ?? 13}px`
  const theme = opts.theme
  root.style.backgroundColor = theme?.background ?? ''
  root.style.color = theme?.foreground ?? ''

  const wasAtBottom = listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 2
  const prevScrollTop = listEl.scrollTop

  // 刚打开过滤但搜索框还没输字：显示明确的提示，而不是让人以为点了没反应
  if (emptyQuery) {
    countEl.style.color = ''
    countEl.textContent = ''
    queryEl.style.display = 'none'
    queryEl.textContent = ''
    hintEl.textContent = '在搜索框输入关键字，只显示匹配行'
    footerEl.style.display = 'none'
    listEl.replaceChildren()
    const empty = document.createElement('div')
    empty.className = 'term-filter-empty'
    empty.textContent = '输入关键字后，这里只显示匹配的行（原始终端内容不会被改动）'
    listEl.appendChild(empty)
    root.style.display = 'flex'
    root.dataset.active = 'true'
    listEl.scrollTop = 0
    return
  }

  queryEl.style.display = ''
  const result = collectFilterLines(terminal.buffer.active, query, mode, MAX_FILTER_RENDER_LINES)
  queryEl.textContent = query

  if (result.invalidRegex) {
    countEl.textContent = '正则表达式无效'
    countEl.style.color = 'var(--color-error)'
    hintEl.textContent = '请检查搜索框里的正则'
    footerEl.style.display = 'none'
    listEl.replaceChildren()
    const empty = document.createElement('div')
    empty.className = 'term-filter-empty'
    empty.textContent = '正则表达式无效，无法过滤'
    listEl.appendChild(empty)
  } else {
    countEl.style.color = ''
    countEl.textContent = `${result.total} 行匹配`
    hintEl.textContent = result.total > 0 ? '仅显示匹配行（原始终端内容未改动）' : '没有匹配的行'
    const fragment = document.createDocumentFragment()
    for (const line of result.lines) {
      const row = document.createElement('div')
      row.className = 'term-filter-line'
      let pos = 0
      for (const [start, end] of line.ranges) {
        if (start > pos) row.appendChild(document.createTextNode(line.text.slice(pos, start)))
        const mark = document.createElement('mark')
        mark.textContent = line.text.slice(start, end)
        row.appendChild(mark)
        pos = end
      }
      if (pos < line.text.length) row.appendChild(document.createTextNode(line.text.slice(pos)))
      fragment.appendChild(row)
    }
    if (result.lines.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'term-filter-empty'
      empty.textContent = '没有匹配的行'
      fragment.appendChild(empty)
    }
    listEl.replaceChildren(fragment)
    if (result.total > result.lines.length) {
      footerEl.style.display = 'block'
      footerEl.textContent = `匹配 ${result.total} 行，仅显示前 ${result.lines.length} 行`
    } else {
      footerEl.style.display = 'none'
      footerEl.textContent = ''
    }
  }

  root.style.display = 'flex'
  root.dataset.active = 'true'
  // 保持阅读位置：过滤词变了回到顶部；原来贴底则继续跟随新内容；否则维持原滚动位置
  if (keyChanged) listEl.scrollTop = 0
  else if (wasAtBottom) listEl.scrollTop = listEl.scrollHeight
  else listEl.scrollTop = prevScrollTop
}

export function mountTerminalFilterView(
  terminal: XTerm,
  container: HTMLElement,
  key: string,
  opts: FilterViewOptions,
): void {
  disposeTerminalFilterView(key)

  const root = document.createElement('div')
  root.className = 'term-filter-view'
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', '过滤视图')
  root.dataset.active = 'false'
  root.style.display = 'none'

  const header = document.createElement('div')
  header.className = 'term-filter-head'

  const title = document.createElement('span')
  title.className = 'term-filter-title'
  title.textContent = '过滤视图'

  const countEl = document.createElement('span')
  countEl.className = 'term-filter-count'

  const queryEl = document.createElement('code')
  queryEl.className = 'term-filter-query'

  const hintEl = document.createElement('span')
  hintEl.className = 'term-filter-hint'

  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'term-filter-exit'
  exitBtn.textContent = '退出过滤'
  exitBtn.setAttribute('aria-label', '退出过滤视图')
  exitBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    opts.onExit()
    // 退出过滤就是回到终端：把键盘焦点还给它（搜索框仍开着，可随时点回去）
    terminal.focus()
  })

  header.append(title, countEl, queryEl, hintEl, exitBtn)

  const listEl = document.createElement('div')
  listEl.className = 'term-filter-list'

  const footerEl = document.createElement('div')
  footerEl.className = 'term-filter-foot'
  footerEl.style.display = 'none'

  root.append(header, listEl, footerEl)
  container.appendChild(root)

  const disposables: Array<{ dispose: () => void }> = []
  let renderTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleRender = (delay: number) => {
    if (renderTimer !== null) return
    renderTimer = setTimeout(() => {
      renderTimer = null
      renderFilterView(view)
    }, delay)
  }
  const filterActiveForKey = () => {
    const f = useTerminalFilterStore.getState().filter
    return Boolean(f && f.sessionKey === key && f.query.trim().length > 0)
  }
  const filterViewOpenForKey = () => {
    const f = useTerminalFilterStore.getState().filter
    return Boolean(f && f.sessionKey === key)
  }

  const view: FilterViewInstance = {
    key,
    terminal,
    container,
    root,
    countEl,
    queryEl,
    hintEl,
    footerEl,
    listEl,
    opts,
    disposables,
    unsubscribe: () => {},
    renderTimer: null,
    lastQueryKey: '',
    dispose: () => {
      if (renderTimer !== null) clearTimeout(renderTimer)
      view.unsubscribe()
      for (const d of disposables) {
        try { d.dispose() } catch { /* 终端已销毁时忽略 */ }
      }
      root.remove()
      views.delete(key)
    },
  }
  view.unsubscribe = useTerminalFilterStore.subscribe((state, prev) => {
    if (state.filter !== prev.filter) renderFilterView(view)
  })
  disposables.push(terminal.onWriteParsed(() => {
    // 过滤视图没开时不为每个输出块起定时器
    if (filterActiveForKey()) scheduleRender(120)
  }))
  disposables.push(terminal.onResize(() => {
    if (filterViewOpenForKey()) scheduleRender(0)
  }))
  disposables.push(terminal.buffer.onBufferChange(() => {
    // 空关键字提示态也要在进入/退出备用屏时跟着显示/隐藏
    if (filterViewOpenForKey()) scheduleRender(0)
  }))

  views.set(key, view)
  renderFilterView(view)
}
