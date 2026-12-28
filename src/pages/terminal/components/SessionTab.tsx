import React, { useLayoutEffect } from 'react'
import { CloseOutlined, WarningOutlined } from '@ant-design/icons'
import { useTerminalActivityStore } from '../../../stores/terminalActivityStore'
import { formatUnread } from './TerminalOverlays'

interface DraggableSessionTabProps {
  sessionId: string
  connectionId: string
  title: string
  /** 该会话是不是所在分屏当前显示的标签（内容可见） */
  active: boolean
  onClose: () => void
  onDragStart: (sessionId: string, connectionId: string, title: string) => void
  onContextMenu?: (e: React.MouseEvent) => void
  isDisconnected?: boolean
}

export function DraggableSessionTab({
  sessionId,
  connectionId,
  title,
  active,
  onClose,
  onDragStart,
  onContextMenu,
  isDisconnected = false,
}: DraggableSessionTabProps) {
  const sessionKey = `${connectionId}_${sessionId}`
  // 内容藏在后台时有新输出就累计；切回来（active）即视为看过
  const unread = useTerminalActivityStore(s => (active ? 0 : s.sessions[sessionKey]?.unread ?? 0))
  useLayoutEffect(() => {
    if (active) useTerminalActivityStore.getState().markSeen(sessionKey)
  }, [active, sessionKey])

  return (
    <span
      style={{
        fontSize: 12,
        cursor: 'grab',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0,
        padding: '2px 0',
        userSelect: 'none',
        position: 'relative',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const target = e.target as HTMLElement
        if (target.closest('.session-tab-close')) return
        e.stopPropagation()
        e.preventDefault()
        onDragStart(sessionId, connectionId, title)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onContextMenu?.(e)
      }}
    >
      {isDisconnected && (
        <WarningOutlined
          style={{
            color: 'var(--color-warning)',
            fontSize: 11,
            marginRight: 3,
            animation: 'tabDisconnectPulse 1.5s ease-in-out infinite',
          }}
        />
      )}
      <span
        title={title}
        style={{
          lineHeight: '16px',
          color: isDisconnected ? 'var(--color-warning)' : undefined,
          maxWidth: 180,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {title}
      </span>
      {unread > 0 && <i className="term-unread-badge" title={`${unread} 行新输出`}>{formatUnread(unread)}</i>}
      <button
        type="button"
        className="session-tab-close"
        aria-label={`关闭会话 ${title}`}
        title="关闭会话"
        style={{
          marginLeft: 10,
          fontSize: 10,
          cursor: 'pointer',
          opacity: 0.4,
          transition: 'opacity 0.2s ease',
          color: isDisconnected ? 'var(--color-warning)' : undefined,
          background: 'transparent',
          border: 'none',
          padding: 0,
          display: 'inline-flex',
          alignItems: 'center',
          lineHeight: 1,
        }}
        onPointerDown={e => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
      >
        <CloseOutlined />
      </button>
    </span>
  )
}
