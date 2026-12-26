import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ReloadOutlined,
  FileAddOutlined,
  FolderAddOutlined,
  EyeOutlined,
  EditOutlined,
  FontColorsOutlined,
  LockOutlined,
  DownloadOutlined,
  UploadOutlined,
  CopyOutlined,
  ScissorOutlined,
  FileZipOutlined,
  UnorderedListOutlined,
  DeleteOutlined,
  DragOutlined,
  SnippetsOutlined,
  ExportOutlined,
} from '@ant-design/icons'
import { TreeNode } from './types'
import { isCompressedFile } from './utils'

interface ContextMenuItem {
  key: string
  label: string
  icon: React.ReactNode
  onClick: () => void
  disabled?: boolean
  danger?: boolean
  type?: 'item'
}

interface ContextMenuDivider {
  type: 'divider'
}

type ContextMenuItemType = ContextMenuItem | ContextMenuDivider

/** 菜单与视口边缘保留的最小距离（px），保证贴近右侧抽屉/屏幕边缘时不被裁掉 */
const VIEWPORT_MARGIN = 8

interface ContextMenuProps {
  visible: boolean
  position: { x: number; y: number }
  selectedNode: TreeNode | null
  onClose: () => void
  onRefresh: () => void
  onNewFile: () => void
  onNewFolder: () => void
  onPreview: () => void
  onEdit: () => void
  onEditExternal?: () => void
  onRename: () => void
  onChmod: () => void
  onCopyTo: () => void
  onMoveTo: () => void
  onDownload: () => void
  onUpload: () => void
  onUploadFolder: () => void
  onCopyName: () => void
  onCopyPath: () => void
  onCompress: () => void
  onExtract: () => void
  onDelete: () => void
}

export function ContextMenu({
  visible,
  position,
  selectedNode,
  onClose,
  onRefresh,
  onNewFile,
  onNewFolder,
  onPreview,
  onEdit,
  onEditExternal,
  onRename,
  onChmod,
  onCopyTo,
  onMoveTo,
  onDownload,
  onUpload,
  onUploadFolder,
  onCopyName,
  onCopyPath,
  onCompress,
  onExtract,
  onDelete,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  // 打开前焦点所在的元素（树节点 / 列表容器等），关闭后还回去；没有可还的就回退到文件列表容器
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [coords, setCoords] = useState({ left: position.x, top: position.y })
  const [activeIndex, setActiveIndex] = useState(-1)

  const items: ContextMenuItemType[] = [
    { key: 'refresh', label: '刷新', icon: <ReloadOutlined />, onClick: onRefresh, type: 'item' },
    { key: 'newFile', label: '新建文件', icon: <FileAddOutlined />, onClick: onNewFile, type: 'item' },
    { key: 'newFolder', label: '新建文件夹', icon: <FolderAddOutlined />, onClick: onNewFolder, type: 'item' },
    { type: 'divider' },
    {
      key: 'preview',
      label: '预览',
      icon: <EyeOutlined />,
      onClick: onPreview,
      disabled: selectedNode?.isDirectory,
      type: 'item',
    },
    {
      key: 'edit',
      label: '编辑',
      icon: <EditOutlined />,
      onClick: onEdit,
      disabled: selectedNode?.isDirectory,
      type: 'item',
    },
    ...(onEditExternal
      ? [{
          key: 'editExternal',
          label: '用本机编辑器打开',
          icon: <ExportOutlined />,
          onClick: onEditExternal,
          disabled: selectedNode?.isDirectory,
          type: 'item' as const,
        }]
      : []),
    { key: 'rename', label: '重命名', icon: <FontColorsOutlined />, onClick: onRename, type: 'item' },
    { key: 'copyTo', label: '复制到...', icon: <SnippetsOutlined />, onClick: onCopyTo, type: 'item' },
    { key: 'moveTo', label: '移动到...', icon: <DragOutlined />, onClick: onMoveTo, type: 'item' },
    { key: 'chmod', label: '修改权限', icon: <LockOutlined />, onClick: onChmod, type: 'item' },
    { type: 'divider' },
    {
      key: 'download',
      label: '下载',
      icon: <DownloadOutlined />,
      onClick: onDownload,
      type: 'item',
    },
    { key: 'upload', label: '上传文件', icon: <UploadOutlined />, onClick: onUpload, type: 'item' },
    { key: 'uploadFolder', label: '上传文件夹', icon: <FolderAddOutlined />, onClick: onUploadFolder, type: 'item' },
    { type: 'divider' },
    { key: 'copyName', label: '复制文件名', icon: <CopyOutlined />, onClick: onCopyName, type: 'item' },
    { key: 'copyPath', label: '复制绝对路径', icon: <ScissorOutlined />, onClick: onCopyPath, type: 'item' },
    { type: 'divider' },
    { key: 'compress', label: '压缩', icon: <FileZipOutlined />, onClick: onCompress, type: 'item' },
    {
      key: 'extract',
      label: '解压',
      icon: <UnorderedListOutlined />,
      onClick: onExtract,
      disabled: !selectedNode || selectedNode.isDirectory || !isCompressedFile(selectedNode.title || ''),
      type: 'item',
    },
    { key: 'delete', label: '删除', icon: <DeleteOutlined />, onClick: onDelete, danger: true, type: 'item' },
  ]

  // 可用项（跳过分隔线与 disabled）的下标，键盘上下移动只落在这些项上
  const enabledIndexes: number[] = []
  items.forEach((item, index) => {
    if (item.type !== 'divider' && !item.disabled) enabledIndexes.push(index)
  })

  const restoreFocus = useCallback(() => {
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (prev && prev.isConnected) {
      prev.focus({ preventScroll: true })
      if (document.activeElement === prev) return
    }
    // 鼠标右键不会聚焦节点（焦点可能还在 body）：回退到文件列表容器，关闭菜单后快捷键仍可用
    document.querySelector<HTMLElement>('.file-list-container')?.focus({ preventScroll: true })
  }, [])

  // 键盘/点击菜单项关闭时：先通知父级关闭，再把焦点还回列表区域（不能在 visible=false 的 effect 里做，
  // 否则点面板别处关闭菜单也会被抢焦点）
  const closeAndRestoreFocus = useCallback(() => {
    onClose()
    restoreFocus()
  }, [onClose, restoreFocus])

  // 每次打开/换位置：按菜单实际尺寸把左右、上下都夹回视口内（原来只夹了 top，贴右边会被裁掉）
  useLayoutEffect(() => {
    if (!visible) return
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const width = rect.width || el.offsetWidth || 180
    const height = rect.height || el.offsetHeight || 0
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN)
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN)
    const left = Math.max(VIEWPORT_MARGIN, Math.min(position.x, maxLeft))
    const top = Math.max(VIEWPORT_MARGIN, Math.min(position.y, maxTop))
    setCoords((prev) => (prev.left === left && prev.top === top ? prev : { left, top }))
    // 记录打开前的焦点（跳过 body / documentElement，它们没有可恢复的意义）
    if (document.activeElement !== el) {
      const active = document.activeElement
      previousFocusRef.current =
        active instanceof HTMLElement && active !== document.body && active !== document.documentElement
          ? active
          : null
    }
    // 打开时把焦点放到菜单上，方向键 / Enter / Esc 不用先点一下就能用
    el.focus({ preventScroll: true })
  }, [visible, position.x, position.y])

  // 重新打开时清空键盘高亮
  useEffect(() => {
    setActiveIndex(-1)
  }, [visible, position.x, position.y])

  if (!visible) return null

  const activeDescendantId =
    activeIndex >= 0 && items[activeIndex] && items[activeIndex].type !== 'divider'
      ? `${menuId}-item-${activeIndex}`
      : undefined

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeAndRestoreFocus()
      return
    }
    if (enabledIndexes.length === 0) return

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      e.stopPropagation()
      const currentPos = enabledIndexes.indexOf(activeIndex)
      let nextPos: number
      if (e.key === 'Home') {
        nextPos = 0
      } else if (e.key === 'End') {
        nextPos = enabledIndexes.length - 1
      } else if (e.key === 'ArrowDown') {
        nextPos = currentPos < 0 ? 0 : (currentPos + 1) % enabledIndexes.length
      } else {
        nextPos = currentPos < 0 ? enabledIndexes.length - 1 : (currentPos - 1 + enabledIndexes.length) % enabledIndexes.length
      }
      setActiveIndex(enabledIndexes[nextPos])
      return
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      const item = items[activeIndex]
      if (item && item.type !== 'divider' && !item.disabled) {
        item.onClick()
        closeAndRestoreFocus()
      }
    }
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="文件操作菜单"
      aria-activedescendant={activeDescendantId}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      onMouseLeave={() => setActiveIndex(-1)}
      style={{
        position: 'fixed',
        left: coords.left,
        top: coords.top,
        zIndex: 9999,
        background: 'var(--color-bg-elevated)',
        color: 'var(--color-text)',
        borderRadius: 4,
        boxShadow: 'var(--shadow-lg)',
        minWidth: 176,
        maxHeight: `calc(100vh - ${VIEWPORT_MARGIN * 2}px)`,
        overflowY: 'auto',
        outline: 'none',
      }}
    >
      {items.map((item, index) =>
        item.type === 'divider' ? (
          <div
            key={`divider-${index}`}
            role="separator"
            style={{ height: 1, background: 'var(--color-border)', margin: '4px 0' }}
          />
        ) : (
          <div
            key={item.key}
            id={`${menuId}-item-${index}`}
            role="menuitem"
            aria-disabled={item.disabled || undefined}
            title={item.label}
            onMouseEnter={() => {
              if (!item.disabled) setActiveIndex(index)
            }}
            onClick={item.disabled ? undefined : (e) => {
              e.stopPropagation()
              item.onClick()
              closeAndRestoreFocus()
            }}
            style={{
              padding: '8px 12px',
              cursor: item.disabled ? 'not-allowed' : 'pointer',
              color: item.disabled
                ? 'var(--color-text-quaternary)'
                : item.danger
                  ? 'var(--color-error)'
                  : 'var(--color-text)',
              background: activeIndex === index && !item.disabled
                ? 'color-mix(in srgb, var(--color-primary) 15%, transparent)'
                : 'transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 13,
              opacity: item.disabled ? 0.5 : 1,
              transition: 'background 0.15s',
            }}
          >
            {/* 图标仅装饰：aria-hidden 避免屏幕阅读器把图标名拼进菜单项名称 */}
            <span aria-hidden="true" style={{ display: 'inline-flex' }}>{item.icon}</span>
            {item.label}
          </div>
        )
      )}
    </div>,
    document.body
  )
}
