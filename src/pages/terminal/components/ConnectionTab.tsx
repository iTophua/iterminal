import React from 'react'
import { CloseOutlined, HolderOutlined } from '@ant-design/icons'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { Connection } from '../../../stores/terminalStore'
import { EllipsisText } from '../../../components/EllipsisText'

interface SortableTabProps {
  id: string
  label: React.ReactNode
  connectionName?: string
  /** 悬停提示（完整连接信息）；不传时退回 connectionName */
  tooltip?: string
  onContextMenu?: (e: React.MouseEvent, connectionId: string) => void
}

/**
 * 可拖拽排序的标签组件
 * 用于连接标签的拖拽排序
 */
export function SortableTab({ id, label, connectionName, tooltip, onContextMenu }: SortableTabProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    // 拖拽时取消 transition，避免与 dnd-kit 内部动画冲突导致内容空白
    transition: isDragging ? 'none' : transition,
    opacity: isDragging ? 0.6 : 1,
    cursor: isDragging ? 'grabbing' : 'grab',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0,
    lineHeight: 1,
    position: 'relative',
    // 拖拽时提升层级，避免被其他 tab 遮挡导致内容空白
    zIndex: isDragging ? 1 : undefined,
    // 确保 transform 基准正确，避免文字被裁剪
    transformOrigin: 'center center',
    // 强制创建 GPU 合成层，避免被父元素 overflow:hidden 裁剪
    willChange: isDragging ? 'transform' : undefined,
  }

  return (
    <span
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      title={tooltip ?? connectionName ?? undefined}
      data-connection-tab-id={id}
      data-connection-name={connectionName}
      className="sortable-tab-wrapper"
      onContextMenu={(e) => {
        // 右键不参与拖拽，弹出自定义菜单
        e.preventDefault()
        e.stopPropagation()
        onContextMenu?.(e, id)
      }}
    >
      <HolderOutlined className="sortable-tab-handle" style={{ fontSize: 10, color: 'var(--color-text-quaternary)', marginRight: 2, opacity: 0.6, transition: 'opacity 0.2s' }} />
      {label}
    </span>
  )
}

interface ConnectionTabProps {
  connectionId: string
  connection: Connection
  onClose: (connectionId: string) => void
  onDragStart?: () => void
  onDragEnd?: () => void
}

export function ConnectionTab({
  connectionId,
  connection,
  onClose,
  onDragStart,
  onDragEnd,
}: ConnectionTabProps) {
  const connectionName = connection.name?.trim()
  const label = connectionName || `${connection.username}@${connection.host}`
  const fullTitle = `${connectionName ? `${connectionName} · ` : ''}${connection.username}@${connection.host}:${connection.port}`

  const handlePointerDown: React.PointerEventHandler = (e) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('.connection-tab-close')) return

    onDragStart?.()
  }

  const handlePointerUp: React.PointerEventHandler = () => {
    onDragEnd?.()
  }

  return (
    <span
      style={{
        color: connection.group === '生产环境' ? 'var(--color-error)' : 'var(--color-text)',
        fontWeight: 500,
        display: 'inline-flex',
        alignItems: 'center',
        cursor: 'grab',
      }}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
    >
      {/* 用户名或主机名很长时省略，别把标签栏挤爆；截断了才给完整地址的悬停提示 */}
      <EllipsisText
        title={fullTitle}
        style={{ maxWidth: 220 }}
      >
        {label}
      </EllipsisText>
      <CloseOutlined
        className="connection-tab-close"
        style={{ marginLeft: 4, fontSize: 9 }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onClose(connectionId)
        }}
      />
    </span>
  )
}
