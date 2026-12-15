import React from 'react'
import { CloseOutlined, PlusOutlined } from '@ant-design/icons'
import { ConnectionDot } from '../../../../components/ConnectionDot'
import type { ConnectionColor } from '../../../../types/shared'

export interface DockItem {
  sessionKey: string
  connectionId: string
  sessionId: string
  /** 连接名 */
  title: string
  /** user@host · shell */
  sub: string
  /** 连接的颜色标记 */
  color?: ConnectionColor
  preview: string
  disconnected?: boolean
  focused: boolean
  /** 活动传输进度（0-100，null 无传输） */
  transferProgress?: number | null
  /** 窗口已最小化（会话保留，点击还原） */
  minimized?: boolean
  /** 最小化期间新增的输出行数（显示为未读角标） */
  unread?: number
}

interface SessionDockProps {
  items: DockItem[]
  onFocus: (sessionKey: string) => void
  onClose: (sessionId: string) => void
  onNew: () => void
}

/**
 * 驾驶舱底部停靠栏：每个会话一张缩略卡（标题 + 末行输出预览），
 * 点击聚焦对应浮动窗口，悬停可快速关闭。
 */
export const SessionDock = React.memo(function SessionDock({ items, onFocus, onClose, onNew }: SessionDockProps) {
  return (
    <div className="ck-dock">
      {items.map(item => (
        <div
          key={item.sessionKey}
          className={`ck-dk${item.focused ? ' on' : ''}${item.minimized ? ' mini' : ''}`}
          onClick={() => onFocus(item.sessionKey)}
          title={`${item.minimized ? '[已最小化] ' : ''}${item.title} · ${item.sub}\n${item.preview}`}
        >
          {/* 有未读角标时右上角让给角标，聚焦点不显示 */}
          {item.minimized && item.unread ? (
            <span className="ck-dk-unread" title={`${item.unread} 行新输出`}>{item.unread > 99 ? '99+' : item.unread}</span>
          ) : (
            <span className="fd" />
          )}
          <div className="t" style={{ color: item.disconnected ? '#F4576C' : undefined }}>
            <ConnectionDot color={item.color} size={6} style={{ marginRight: 4, verticalAlign: 1 }} />
            {item.title} · {item.sub}
          </div>
          <div className="p">{item.preview || '…'}</div>
          {item.transferProgress != null && <span className="prog" style={{ width: `${item.transferProgress}%` }} />}
          <button
            className="close"
            onClick={e => {
              e.stopPropagation()
              onClose(item.sessionId)
            }}
            title="关闭会话"
          >
            <CloseOutlined style={{ fontSize: 10 }} />
          </button>
        </div>
      ))}
      <button className="ck-dk-new" onClick={onNew} title="新会话（无焦点连接时打开连接管理选择主机）">
        <PlusOutlined style={{ fontSize: 12 }} /> 新会话
      </button>
    </div>
  )
})

/** 从 xterm 缓冲区取最后一行非空输出作为缩略预览 */
export function readTerminalPreview(term: any): string {
  try {
    if (!term?.buffer?.active) return ''
    const buf = term.buffer.active
    for (let i = buf.length - 1; i >= Math.max(0, buf.length - 6); i--) {
      const line = buf.getLine(i)?.translateToString(true)?.trim()
      if (line) return line.slice(0, 60)
    }
  } catch {
  }
  return ''
}
