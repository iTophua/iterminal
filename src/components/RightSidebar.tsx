import type { ReactNode } from 'react'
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
}: RightSidebarProps) {
  return (
    <div
      className="right-sidebar"
      style={{
        width: 34,
        height: '100%',
        background: 'color-mix(in srgb, var(--color-bg-elevated) 55%, var(--color-bg-container))',
        borderLeft: '1px solid var(--hairline-border)',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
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
  )
}
