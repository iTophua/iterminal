import React, { useState, useCallback, useRef, useEffect } from 'react'
import { XOutlined } from '@ant-design/icons'

export type CockpitDrawerTab = 'files' | 'monitor' | 'docker' | 'ports' | 'ai'

const DRAWER_WIDTH_KEY = 'iterminal_cockpit_drawer_width'
const DEFAULT_DRAWER_WIDTH = 360
const MIN_DRAWER_WIDTH = 320
// 抽屉左侧至少给终端/窗口留出的宽度
const DRAWER_LEFT_RESERVE = 140
// 文件管理切到双栏时自动撑到这个宽度，和经典布局的双栏宽度一致
const DUAL_PANE_DRAWER_WIDTH = 700
// 只有这些工具的内容会随宽度变化，才记忆宽度 / 允许拖动
const RESIZABLE_TABS: CockpitDrawerTab[] = ['docker', 'ports', 'ai']

function isResizableTab(tab: CockpitDrawerTab): boolean {
  return RESIZABLE_TABS.includes(tab)
}

function maxDrawerWidth(): number {
  if (typeof window === 'undefined') return Number.POSITIVE_INFINITY
  return Math.max(MIN_DRAWER_WIDTH, window.innerWidth - DRAWER_LEFT_RESERVE)
}

function loadDrawerWidth(): number {
  try {
    const raw = localStorage.getItem(DRAWER_WIDTH_KEY)
    const n = raw ? Number(raw) : NaN
    // 存下来的宽度可能比当前窗口还宽（换到小屏 / 缩小窗口），读的时候按当前窗口 clamp
    if (Number.isFinite(n) && n >= MIN_DRAWER_WIDTH) return Math.min(n, maxDrawerWidth())
  } catch {
    // ignore storage error
  }
  return DEFAULT_DRAWER_WIDTH
}

export const COCKPIT_DRAWER_TABS: { key: CockpitDrawerTab; label: string }[] = [
  { key: 'files', label: '文件' },
  { key: 'monitor', label: '监控' },
  { key: 'docker', label: 'Docker' },
  { key: 'ports', label: '端口' },
  { key: 'ai', label: 'AI' },
]

interface ToolDrawerProps {
  activeTab: CockpitDrawerTab
  onTabChange: (tab: CockpitDrawerTab) => void
  onClose: () => void
  /** 面板内容（由 Terminal.tsx 注入，复用经典布局的面板组件与 props） */
  children: React.ReactNode
}

/**
 * 驾驶舱右侧工具抽屉：文件 / 监控 / Docker / 端口 / AI。
 * 面板本体复用经典布局的组件，仅更换宿主容器。
 * 宽度策略：文件、监控固定（文件按单/双栏变化）；Docker / 端口 / AI 可拖动并记忆宽度。
 */
export const ToolDrawer = React.memo(function ToolDrawer({
  activeTab,
  onTabChange,
  onClose,
  children,
}: ToolDrawerProps) {
  const resizableWidthRef = useRef(loadDrawerWidth())
  const [width, setWidth] = useState<number>(() => isResizableTab(activeTab) ? resizableWidthRef.current : DEFAULT_DRAWER_WIDTH)
  const [resizing, setResizing] = useState(false)
  const widthRef = useRef(width)
  useEffect(() => { widthRef.current = width }, [width])
  // 双栏自动撑宽前的宽度；切回单栏时还原
  const widthBeforeDualPaneRef = useRef<number | null>(null)
  // 「全宽展开双栏」前的宽度；点「还原分屏宽度」时回去
  const widthBeforeExpandRef = useRef<number | null>(null)
  const expandedRef = useRef(false)
  // 拖拽期间挂在 window 上的监听，松手或组件卸载时都要摘掉
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => { resizeCleanupRef.current?.() }, [])

  const restoreDualWidth = useCallback(() => {
    widthBeforeExpandRef.current = null
    expandedRef.current = false
    const prev = widthBeforeDualPaneRef.current
    if (prev == null) return
    widthBeforeDualPaneRef.current = null
    widthRef.current = prev
    setWidth(prev)
  }, [])

  // 切换工具页时按策略给宽度：
  // - 文件：单栏 360，双栏事件随后把它撑到 700 / 全宽
  // - 监控：内容固定宽度，始终 360
  // - Docker / 端口 / AI：恢复用户上次拖动保存的宽度
  useEffect(() => {
    widthBeforeDualPaneRef.current = null
    widthBeforeExpandRef.current = null
    expandedRef.current = false
    const target = isResizableTab(activeTab) ? resizableWidthRef.current : DEFAULT_DRAWER_WIDTH
    widthRef.current = target
    setWidth(target)
  }, [activeTab])

  // 文件管理切到双栏时自动撑宽（默认不进全宽，终端还在）；
  // 点「全宽展开双栏」时抽屉撑到可用最大宽度，再点「还原分屏宽度」回到双栏宽度
  useEffect(() => {
    const onDualPane = (e: Event) => {
      if (activeTab !== 'files') return
      const detail = (e as CustomEvent<{ dualPane: boolean; expanded?: boolean }>).detail
      if (detail?.dualPane) {
        if (detail.expanded) {
          if (!expandedRef.current) {
            expandedRef.current = true
            widthBeforeExpandRef.current = widthRef.current
          }
          const target = maxDrawerWidth()
          widthRef.current = target
          setWidth(target)
          return
        }
        if (expandedRef.current) {
          expandedRef.current = false
          const prev = widthBeforeExpandRef.current
          widthBeforeExpandRef.current = null
          if (prev != null) {
            widthRef.current = prev
            setWidth(prev)
            return
          }
        }
        const target = Math.min(DUAL_PANE_DRAWER_WIDTH, maxDrawerWidth())
        const current = widthRef.current
        if (current >= target) return
        widthBeforeDualPaneRef.current = current
        widthRef.current = target
        setWidth(target)
      } else {
        restoreDualWidth()
      }
    }
    window.addEventListener('iterminal:file-manager-dual-pane', onDualPane)
    return () => window.removeEventListener('iterminal:file-manager-dual-pane', onDualPane)
  }, [activeTab, restoreDualWidth])

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    widthBeforeDualPaneRef.current = null
    resizeCleanupRef.current?.()
    const startX = e.clientX
    const startW = widthRef.current
    setResizing(true)
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(maxDrawerWidth(), Math.max(MIN_DRAWER_WIDTH, startW + (startX - ev.clientX)))
      widthRef.current = next
      resizableWidthRef.current = next
      setWidth(next)
    }
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      resizeCleanupRef.current = null
    }
    const onUp = () => {
      cleanup()
      setResizing(false)
      try {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(Math.round(widthRef.current)))
      } catch {
        // ignore storage error
      }
    }
    resizeCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  const resizable = isResizableTab(activeTab)

  return (
    <aside className={`ck-drawer${resizing ? ' ck-drawer--resizing' : ''}`} style={{ width }}>
      {resizable && (
        <div
          className="ck-dr-resizer"
          onMouseDown={startResize}
          title="左右拖动调整面板宽度"
        />
      )}
      <div className="ck-dr-h">
        工具
        <button onClick={onClose} title="收起抽屉" aria-label="收起抽屉" style={{ color: 'var(--ck-t2)', display: 'flex', padding: 2 }}>
          <XOutlined style={{ fontSize: 13 }} />
        </button>
      </div>
      <div className="ck-dr-tabs">
        {COCKPIT_DRAWER_TABS.map(t => (
          <button
            key={t.key}
            className={t.key === activeTab ? 'on' : ''}
            aria-pressed={t.key === activeTab}
            onClick={() => onTabChange(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="ck-dr-body">{children}</div>
    </aside>
  )
})
