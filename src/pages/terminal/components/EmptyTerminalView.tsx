/** 终端页的空状态：没有活动会话时列出最近连接，并提供连接管理入口 */
import { Button } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import type { Connection } from '../../../types/shared'
import { getGroupClass } from '../terminalHelpers'

export interface EmptyTerminalViewProps {
  recentConnections: Connection[]
  onQuickConnect: (conn: Connection) => void
  onOpenConnections: () => void
}

export function EmptyTerminalView({ recentConnections, onQuickConnect, onOpenConnections }: EmptyTerminalViewProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', background: 'var(--color-bg-container)', gap: 16 }}>
      <p style={{ color: 'var(--color-text-tertiary)', fontSize: 16 }}>没有活动的会话</p>
      {recentConnections.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 400, width: '100%' }}>
          <p style={{ color: 'var(--color-text-quaternary)', fontSize: 12, marginBottom: 4 }}>最近连接</p>
          {recentConnections.map(conn => (
            <Button
              key={conn.id}
              type="text"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                background: 'var(--color-bg-elevated)',
                padding: '8px 12px',
                borderRadius: 6,
                width: '100%',
              }}
              onClick={() => onQuickConnect(conn)}
            >
              <span className={getGroupClass(conn.group)} style={{ color: 'var(--group-accent-color, var(--color-text))' }}>
                {conn.name}
              </span>
              <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                {conn.username}@{conn.host}
              </span>
            </Button>
          ))}
        </div>
      )}
      <Button
        type="primary"
        icon={<PlusOutlined />}
        onClick={onOpenConnections}
        style={{ marginTop: 8 }}
      >
        连接管理
      </Button>
    </div>
  )
}
