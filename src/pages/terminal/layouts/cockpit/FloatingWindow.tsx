import React, { useCallback, useEffect, useRef } from 'react'
import { CloseOutlined, ExpandOutlined, MinusOutlined, ShrinkOutlined } from '@ant-design/icons'
import { Spin } from 'antd'
import type { Terminal } from '@xterm/xterm'
import type { CockpitWindowGeometry, TerminalFontWeight, TerminalSpacing } from '../../../../stores/terminalStore'
import { useTerminalActivityStore } from '../../../../stores/terminalActivityStore'
import { GhostTextOverlay } from '../../../../components/GhostTextOverlay'
import { ScrollToBottomPill, MouseCaptureHint, OutputFreezeBanner } from '../../components/TerminalOverlays'
import { CommandStatusBadge } from '../../components/CommandStatusBadge'
import { ConnectionDot } from '../../../../components/ConnectionDot'
import type { ConnectionColor } from '../../../../types/shared'
import type { TerminalThemeColors } from '../../../../types/theme'

export interface FloatingWindowProps {
  sessionKey: string
  /** 窗口标题：连接名 */
  title: string
  /** 连接的颜色标记 */
  color?: ConnectionColor
  /** 副标题：user@host · cwd */
  sub: string
  focused: boolean
  zIndex: number
  geometry: CockpitWindowGeometry
  disconnected?: boolean
  reconnecting?: boolean
  reconnectAttempt?: number
  initializing?: boolean
  broadcastEnabled?: boolean
  fontFamily: string
  fontWeight?: TerminalFontWeight
  letterSpacing?: TerminalSpacing
  fontSize: number
  terminalRefs: React.MutableRefObject<Record<string, HTMLDivElement | null>>
  ghostTextElementsRef: React.MutableRefObject<Record<string, HTMLDivElement | null>>
  themeColors: TerminalThemeColors
  terminalInstances: React.MutableRefObject<Record<string, Terminal>>
  /** 画布可视区域（用于拖拽边界钳制与最大化矩形） */
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** 拖到画布左/右/上边缘时的吸附预览（null 表示取消预览） */
  onSnapPreview?: (rect: { x: number; y: number; w: number; h: number } | null) => void
  onFocus: () => void
  onGeometryCommit: (geo: CockpitWindowGeometry) => void
  onMinimize: () => void
  onClose: () => void
  onReconnect: () => void
  onContextMenu: (e: React.MouseEvent, sessionKey: string) => void
}

/**
 * 驾驶舱浮动终端窗口。
 * 拖拽/缩放期间直接改 DOM 样式（不触发 React 渲染），松手时一次性提交几何到 store。
 */
export const FloatingWindow = React.memo(function FloatingWindow({
  sessionKey,
  title,
  color,
  sub,
  focused,
  zIndex,
  geometry,
  disconnected,
  reconnecting,
  reconnectAttempt,
  initializing,
  broadcastEnabled,
  fontFamily,
  fontWeight,
  letterSpacing,
  fontSize,
  terminalRefs,
  ghostTextElementsRef,
  themeColors,
  terminalInstances,
  bounds,
  onSnapPreview,
  onFocus,
  onGeometryCommit,
  onMinimize,
  onClose,
  onReconnect,
  onContextMenu,
}: FloatingWindowProps) {
  const winRef = useRef<HTMLDivElement>(null)

  // 窗口从最小化恢复（重新挂载）：内容又可见了，未读清零
  useEffect(() => {
    useTerminalActivityStore.getState().markSeen(sessionKey)
  }, [sessionKey])

  const clamp = useCallback((x: number, y: number, w: number, h: number) => {
    const cx = Math.max(bounds.minX, Math.min(x, Math.max(bounds.minX, bounds.maxX - w)))
    const cy = Math.max(bounds.minY, Math.min(y, Math.max(bounds.minY, bounds.maxY - h)))
    return { x: cx, y: cy }
  }, [bounds])

  const beginDrag = useCallback((mode: 'move' | 'resize') => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    // 不 stopPropagation：让事件冒泡到窗口根节点的 onPointerDown={onFocus}，
    // 否则点标题栏/缩放角只拖得动窗口、终端拿不到键盘焦点
    const el = winRef.current
    if (!el) return

    const start = {
      sx: e.clientX,
      sy: e.clientY,
      ox: geometry.x,
      oy: geometry.y,
      ow: geometry.w,
      oh: geometry.h,
    }
    // 最新几何；拖拽过程中只更新它和 DOM，不触发 React 渲染
    let latest = { x: start.ox, y: start.oy, w: start.ow, h: start.oh }
    const canvasRect = el.parentElement?.getBoundingClientRect() ?? null
    type Snap = { x: number; y: number; w: number; h: number; zoomed?: boolean; prev?: { x: number; y: number; w: number; h: number } }
    let snap: Snap | null = null
    let lastSnapKey = ''

    const onMove = (ev: PointerEvent) => {
      if (mode === 'move') {
        const c = clamp(start.ox + ev.clientX - start.sx, start.oy + ev.clientY - start.sy, start.ow, start.oh)
        latest = { x: c.x, y: c.y, w: start.ow, h: start.oh }

        // 拖到画布左/右/上边缘：显示吸附预览（左半屏 / 右半屏 / 最大化）
        let nextSnap: Snap | null = null
        if (canvasRect) {
          const EDGE = 16
          const gap = 10
          const lx = ev.clientX - canvasRect.left
          const ly = ev.clientY - canvasRect.top
          const availW = Math.max(0, bounds.maxX - bounds.minX)
          const availH = Math.max(0, bounds.maxY - bounds.minY)
          if (ly <= bounds.minY + EDGE) {
            nextSnap = {
              x: bounds.minX, y: bounds.minY, w: availW, h: availH,
              zoomed: true,
              prev: { x: start.ox, y: start.oy, w: start.ow, h: start.oh },
            }
          } else if (lx <= bounds.minX + EDGE) {
            nextSnap = { x: bounds.minX, y: bounds.minY, w: Math.floor((availW - gap) / 2), h: availH, zoomed: false }
          } else if (lx >= bounds.maxX - EDGE) {
            const halfW = Math.floor((availW - gap) / 2)
            nextSnap = { x: bounds.maxX - halfW, y: bounds.minY, w: halfW, h: availH, zoomed: false }
          }
        }
        snap = nextSnap
        const snapKey = snap ? `${snap.x},${snap.y},${snap.w},${snap.h}` : ''
        if (snapKey !== lastSnapKey) {
          lastSnapKey = snapKey
          onSnapPreview?.(snap ? { x: snap.x, y: snap.y, w: snap.w, h: snap.h } : null)
        }
      } else {
        latest = {
          x: start.ox,
          y: start.oy,
          w: Math.max(320, start.ow + ev.clientX - start.sx),
          h: Math.max(180, start.oh + ev.clientY - start.sy),
        }
      }
      el.style.left = `${latest.x}px`
      el.style.top = `${latest.y}px`
      el.style.width = `${latest.w}px`
      el.style.height = `${latest.h}px`
    }
    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      if (mode === 'move') onSnapPreview?.(null)
      // 未发生移动（如双击最大化触发的 down/up 序列）不提交，避免覆盖 zoomed/prev
      const moved = latest.x !== start.ox || latest.y !== start.oy || latest.w !== start.ow || latest.h !== start.oh
      if (!moved) return
      if (mode === 'move' && snap) {
        onGeometryCommit({
          x: snap.x, y: snap.y, w: snap.w, h: snap.h,
          zoomed: snap.zoomed ?? false,
          prev: snap.prev,
        })
        return
      }
      // 手动拖拽/缩放后取消最大化状态
      onGeometryCommit({ x: latest.x, y: latest.y, w: latest.w, h: latest.h, zoomed: false, prev: undefined })
    }
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
  }, [geometry, clamp, bounds, onGeometryCommit, onSnapPreview])

  const handleToggleZoom = useCallback(() => {
    if (geometry.zoomed) {
      onGeometryCommit({
        ...(geometry.prev || { x: geometry.x, y: geometry.y, w: geometry.w, h: geometry.h }),
        zoomed: false,
        prev: undefined,
      })
    } else {
      onGeometryCommit({
        x: bounds.minX,
        y: bounds.minY,
        w: bounds.maxX - bounds.minX,
        h: bounds.maxY - bounds.minY,
        zoomed: true,
        prev: { x: geometry.x, y: geometry.y, w: geometry.w, h: geometry.h },
      })
    }
    onFocus()
  }, [geometry, bounds, onGeometryCommit, onFocus])

  return (
    <div
      ref={winRef}
      className={`ck-win${focused ? ' focus' : ''}`}
      style={{ left: geometry.x, top: geometry.y, width: geometry.w, height: geometry.h, zIndex }}
      onPointerDown={onFocus}
    >
      <div className="ck-win-h" onPointerDown={beginDrag('move')} onDoubleClick={handleToggleZoom}>
        {color
          ? <ConnectionDot color={color} size={8} className="ck-ldot" />
          : <span className="ck-fdot" />}
        <span className="t">{title}</span>
        <span className="meta">{sub}</span>
        {broadcastEnabled && (
          <span className="ck-bcast" title="输入广播已开启：此窗口输入会同步到其它终端">⚡</span>
        )}
        <span className="ops">
          <button type="button" title="最小化到停靠栏" aria-label="最小化到停靠栏" onClick={onMinimize}><MinusOutlined style={{ fontSize: 11 }} /></button>
          <button type="button" title={geometry.zoomed ? '还原（双击标题栏）' : '最大化（双击标题栏）'} aria-label={geometry.zoomed ? '还原窗口' : '最大化窗口'} onClick={handleToggleZoom}>
            {geometry.zoomed ? <ShrinkOutlined style={{ fontSize: 11 }} /> : <ExpandOutlined style={{ fontSize: 11 }} />}
          </button>
          <button type="button" title="关闭会话" aria-label="关闭会话" onClick={onClose}><CloseOutlined style={{ fontSize: 11 }} /></button>
        </span>
      </div>
      <div className="ck-win-body">
        <div
          className="ck-term"
          data-terminal-session-key={sessionKey}
          onContextMenu={e => onContextMenu(e, sessionKey)}
        >
          <div ref={el => { terminalRefs.current[sessionKey] = el }} className="ck-term-inner" />
        </div>
        <GhostTextOverlay
          sessionKey={sessionKey}
          fontFamily={fontFamily}
          fontWeight={fontWeight}
          letterSpacing={letterSpacing}
          fontSize={fontSize}
          themeColors={themeColors}
          ref={el => { ghostTextElementsRef.current[sessionKey] = el }}
        />
        {/* 终端内浮层：回到底部 / 鼠标被程序接管提示。
            必须排在 GhostTextOverlay 之后（原因见 LeafPane） */}
        <ScrollToBottomPill sessionKey={sessionKey} terminalInstances={terminalInstances} />
        <MouseCaptureHint sessionKey={sessionKey} />
        <CommandStatusBadge sessionKey={sessionKey} />
        <OutputFreezeBanner sessionKey={sessionKey} />
        {disconnected && (
          <div className="ck-win-banner">
            <span>
              ⚠️ 连接已断开 {reconnecting ? `(重连中... 尝试 ${reconnectAttempt || 1})` : '— 按回车重连'}
            </span>
            {!reconnecting && <button type="button" onClick={onReconnect}>立即重连</button>}
          </div>
        )}
        {initializing && (
          <div className="ck-win-init">
            <Spin size="small" />
            <span>正在初始化终端...</span>
          </div>
        )}
      </div>
      <div className="ck-rsz" role="separator" aria-label="调整窗口大小" onPointerDown={beginDrag('resize')} />
    </div>
  )
})
