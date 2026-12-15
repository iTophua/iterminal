import React, { useState, useCallback, useRef, useEffect } from 'react'
import { XOutlined } from '@ant-design/icons'

export type CockpitDrawerTab = 'files' | 'monitor' | 'docker' | 'ports' | 'ai'

const DRAWER_WIDTH_KEY = 'iterminal_cockpit_drawer_width'
const DEFAULT_DRAWER_WIDTH = 360
const MIN_DRAWER_WIDTH = 320
// 抽屉左侧至少给终端/窗口留出的宽度
const DRAWER_LEFT_RESERVE = 140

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
    // ignore storage errors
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
 * 面板本体复用经典布局的组件，仅更换宿主容器；支持拖拉左边缘调整宽度。
 */
export const ToolDrawer = React.memo(function ToolDrawer({
  activeTab,
  onTabChange,
  onClose,
  children,
}: ToolDrawerProps) {
  const [width, setWidth] = useState<number>(loadDrawerWidth)
  const [resizing, setResizing] = useState(false)
  const widthRef = useRef(width)
  useEffect(() => { widthRef.current = width }, [width])
  // 拖拽期间挂在 window 上的监听，松手或组件卸载时都要摘掉
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => { resizeCleanupRef.current?.() }, [])

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    resizeCleanupRef.current?.()
    const startX = e.clientX
    const startW = widthRef.current
    setResizing(true)
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(maxDrawerWidth(), Math.max(MIN_DRAWER_WIDTH, startW + (startX - ev.clientX)))
      widthRef.current = next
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
        // ignore storage errors
      }
    }
    resizeCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  return (
    <aside className={`ck-drawer${resizing ? ' ck-drawer--resizing' : ''}`} style={{ width }}>
      <div
        className="ck-dr-resizer"
        onMouseDown={startResize}
        title="左右拖动调整面板宽度"
      />
      <div className="ck-dr-h">
        工具
        <button onClick={onClose} title="收起抽屉" style={{ color: 'var(--ck-t3)', display: 'flex', padding: 2 }}>
          <XOutlined style={{ fontSize: 13 }} />
        </button>
      </div>
      <div className="ck-dr-tabs">
        {COCKPIT_DRAWER_TABS.map(t => (
          <button
            key={t.key}
            className={t.key === activeTab ? 'on' : ''}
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
