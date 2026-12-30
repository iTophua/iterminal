import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTerminalStore } from '../stores/terminalStore'
import { Button, Tooltip } from 'antd'
import {
  DashboardOutlined,
  FolderOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
  ThunderboltOutlined,
  LinkOutlined,
  RobotOutlined,
  DockerOutlined,
} from '@ant-design/icons'
import '../pages/terminal/components/right-sidebar.css'

interface RightSidebarProps {
  connectionId: string | null
  monitorVisible: boolean
  fileManagerVisible: boolean
  snippetsVisible: boolean
  snippetsEnabled: boolean
  portForwardVisible: boolean
  portForwardEnabled: boolean
  aiChatVisible: boolean
  aiChatEnabled: boolean
  dockerVisible: boolean
  isFullscreen?: boolean
  showFullscreen?: boolean
  onMonitorToggle: () => void
  onFileManagerToggle: () => void
  onSnippetsToggle: () => void
  onPortForwardToggle: () => void
  onAiChatToggle: () => void
  onDockerToggle: () => void
  /** 悬停 Docker 图标时预取容器列表，首次打开更快 */
  onDockerPrefetch?: () => void
  onFullscreenToggle?: () => void
  /** 右侧有面板打开时保持滑出（浮层右侧留的 34px 正好被图标栏占住） */
  pinned?: boolean
}

/** 右侧工具栏的图标按钮：统一 aria-label / aria-pressed，深色下静止也清晰可辨 */
function SidebarButton({
  label,
  active,
  icon,
  onClick,
  onMouseEnter,
}: {
  label: string
  active: boolean
  icon: ReactNode
  onClick: () => void
  onMouseEnter?: () => void
}) {
  return (
    <Tooltip title={label} placement="left">
      <Button
        type="text"
        size="small"
        className={`right-sidebar-btn${active ? ' is-active' : ''}`}
        icon={icon}
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        onMouseEnter={onMouseEnter}
      />
    </Tooltip>
  )
}

export function RightSidebar({
  connectionId,
  monitorVisible,
  fileManagerVisible,
  snippetsVisible,
  snippetsEnabled,
  portForwardVisible,
  portForwardEnabled,
  aiChatVisible,
  aiChatEnabled,
  dockerVisible,
  isFullscreen,
  showFullscreen,
  onMonitorToggle,
  onFileManagerToggle,
  onSnippetsToggle,
  onPortForwardToggle,
  onAiChatToggle,
  onDockerToggle,
  onDockerPrefetch,
  onFullscreenToggle,
  pinned = false,
}: RightSidebarProps) {
  // 靠边滑出（默认开）：平时收在右边缘外，鼠标移到窗口右边缘 8px 内或移到已滑出的图标栏上时滑出；
  // 有面板打开时 pinned 保持滑出。关闭则始终作为普通列显示。
  const autoHide = useTerminalStore(s => s.rightSidebarAutoHide)
  const rootRef = useRef<HTMLDivElement>(null)
  const hintRef = useRef<HTMLDivElement>(null)
  const hoverRef = useRef(false)
  const [hovered, setHovered] = useState(false)

  useEffect(() => {
    if (!autoHide) {
      hoverRef.current = false
      setHovered(false)
      return
    }
    const NEAR_EDGE_PX = 8
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return
      // 拖拽中（例如拖终端滚动条）不触发
      let show = e.clientX >= window.innerWidth - NEAR_EDGE_PX && e.buttons === 0
      if (!show) {
        const el = rootRef.current
        if (el) {
          const r = el.getBoundingClientRect()
          show = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
        }
      }
      // 收起时贴在右缘的小把手也算触发区：鼠标移到把手上就滑出，不用再往最边上挤
      if (!show) {
        const el = hintRef.current
        if (el) {
          const r = el.getBoundingClientRect()
          show = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
        }
      }
      if (show !== hoverRef.current) {
        hoverRef.current = show
        setHovered(show)
      }
    }
    const hide = () => {
      hoverRef.current = false
      setHovered(false)
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('blur', hide)
    }
  }, [autoHide])

  const visible = !autoHide || pinned || hovered

  return (
    <>
      {/* 收起时在窗口右缘留一个小把手，提示这里能滑出工具栏；不拦截鼠标事件，靠边自动滑出照旧 */}
      {autoHide && (
        <div
          ref={hintRef}
          className="right-sidebar-hint"
          data-hidden={visible ? 'true' : undefined}
          aria-hidden="true"
        >
          <span className="right-sidebar-hint-arrow" />
        </div>
      )}
      <div
        ref={rootRef}
        className="right-sidebar"
        data-auto-hide={autoHide ? 'true' : undefined}
      style={{
        width: 34,
        height: '100%',
        background: 'color-mix(in srgb, var(--color-bg-elevated) 55%, var(--color-bg-container))',
        borderLeft: '1px solid var(--hairline-border)',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        ...(autoHide ? {
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          zIndex: 45,
          boxShadow: visible ? '-8px 0 24px rgba(0, 0, 0, 0.12)' : 'none',
          transform: visible ? 'translateX(0)' : 'translateX(100%)',
          opacity: visible ? 1 : 0,
          pointerEvents: visible ? 'auto' : 'none',
          transition: 'transform 0.18s ease, opacity 0.18s ease, box-shadow 0.18s ease',
        } : {}),
      }}
    >
      {showFullscreen && onFullscreenToggle && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '8px 0',
          }}
        >
          <SidebarButton
            label={isFullscreen ? '退出全屏' : '全屏'}
            active={Boolean(isFullscreen)}
            icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
            onClick={onFullscreenToggle}
          />
        </div>
      )}
      {showFullscreen && (
        <div
          style={{
            height: 1,
            background: 'var(--hairline-border)',
            margin: '0 6px',
          }}
        />
      )}
      <div
        className="right-sidebar-actions"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          padding: showFullscreen ? '8px 0' : '36px 0 8px 0',
          gap: 8,
          background: 'transparent',
        }}
      >
        {connectionId && (
          <>
            <SidebarButton
              label="系统监控"
              active={monitorVisible}
              icon={<DashboardOutlined />}
              onClick={onMonitorToggle}
            />
            <SidebarButton
              label="文件管理"
              active={fileManagerVisible}
              icon={<FolderOutlined />}
              onClick={onFileManagerToggle}
            />
            <SidebarButton
              label="Docker 管理"
              active={dockerVisible}
              icon={<DockerOutlined />}
              onClick={onDockerToggle}
              onMouseEnter={onDockerPrefetch}
            />
            {snippetsEnabled && (
              <SidebarButton
                label="命令片段库"
                active={snippetsVisible}
                icon={<ThunderboltOutlined />}
                onClick={onSnippetsToggle}
              />
            )}
            {portForwardEnabled && (
              <SidebarButton
                label="端口转发"
                active={portForwardVisible}
                icon={<LinkOutlined />}
                onClick={onPortForwardToggle}
              />
            )}
            {aiChatEnabled && (
              <SidebarButton
                label="AI 对话"
                active={aiChatVisible}
                icon={<RobotOutlined />}
                onClick={onAiChatToggle}
              />
            )}
          </>
        )}
      </div>
      </div>
    </>
  )
}
