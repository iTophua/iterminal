import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Input, Spin, Tooltip, Typography, App } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ArrowUpOutlined,
  CaretDownOutlined,
  CaretUpOutlined,
  FileOutlined,
  FolderOutlined,
  HomeOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { invoke } from '@tauri-apps/api/core'
import { TreeNode } from './types'
import { formatSize } from './utils'

const { Text } = Typography

interface LocalFileEntry {
  name: string
  path: string
  is_directory: boolean
  size: number
  modified: string
}

interface LocalDirListing {
  current_path: string
  parent_path: string | null
  entries: LocalFileEntry[]
}

type SortField = 'name' | 'size'
type SortOrder = 'asc' | 'desc'

interface DualPaneViewProps {
  remotePath: string
  remoteNodes: TreeNode[]
  remoteLoading: boolean
  showHidden: boolean
  onRemoteNavigate: (path: string) => void
  onRemoteHome: () => void
  onRemoteRefresh: () => void
  onUploadFile: (localPath: string, remotePath: string, fileName: string, targetDir?: string) => void
  onUploadFolder: (localPath: string, remotePath: string, folderName: string, targetDir?: string) => void
  onDownloadFile: (remotePath: string, localPath: string, fileName: string, onComplete?: () => void) => void
  onDownloadFolder: (remotePath: string, localPath: string, folderName: string, onComplete?: () => void) => void
}

function joinRemote(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`
}

function joinLocal(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`
}

function SortIcon({ active, order }: { active: boolean; order: SortOrder }) {
  if (!active) return null
  return order === 'asc'
    ? <CaretUpOutlined style={{ fontSize: 10, marginLeft: 2, color: 'var(--color-primary)' }} />
    : <CaretDownOutlined style={{ fontSize: 10, marginLeft: 2, color: 'var(--color-primary)' }} />
}

export function DualPaneView({
  remotePath,
  remoteNodes,
  remoteLoading,
  showHidden,
  onRemoteNavigate,
  onRemoteHome,
  onRemoteRefresh,
  onUploadFile,
  onUploadFolder,
  onDownloadFile,
  onDownloadFolder,
}: DualPaneViewProps) {
  const { message } = App.useApp()
  const [localPath, setLocalPath] = useState<string>('')
  const [localPathInput, setLocalPathInput] = useState<string>('')
  const [localParent, setLocalParent] = useState<string | null>(null)
  const [localEntries, setLocalEntries] = useState<LocalFileEntry[]>([])
  const [localLoading, setLocalLoading] = useState(false)
  const [selectedLocalPath, setSelectedLocalPath] = useState<string | null>(null)

  const [remotePathInput, setRemotePathInput] = useState<string>(remotePath)
  const [selectedRemotePath, setSelectedRemotePath] = useState<string | null>(null)

  const [localSort, setLocalSort] = useState<{ field: SortField; order: SortOrder }>({ field: 'name', order: 'asc' })
  const [remoteSort, setRemoteSort] = useState<{ field: SortField; order: SortOrder }>({ field: 'name', order: 'asc' })

  useEffect(() => {
    setRemotePathInput(remotePath)
    setSelectedRemotePath(null)
  }, [remotePath])

  const loadLocal = useCallback(async (targetPath?: string) => {
    setLocalLoading(true)
    try {
      const res = await invoke<LocalDirListing>('list_local_directory', {
        path: targetPath || null,
        showHidden,
      })
      setLocalPath(res.current_path)
      setLocalPathInput(res.current_path)
      setLocalParent(res.parent_path)
      setLocalEntries(res.entries)
      setSelectedLocalPath(null)
    } catch (err) {
      message.error(String(err))
    } finally {
      setLocalLoading(false)
    }
  }, [showHidden, message])

  useEffect(() => {
    void loadLocal(localPath || undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHidden])

  const sortedLocal = useMemo(() => {
    const arr = [...localEntries]
    arr.sort((a, b) => {
      if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1
      const cmp = localSort.field === 'size'
        ? a.size - b.size
        : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      return localSort.order === 'asc' ? cmp : -cmp
    })
    return arr
  }, [localEntries, localSort])

  const sortedRemote = useMemo(() => {
    const arr = [...remoteNodes]
    arr.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      const cmp = remoteSort.field === 'size'
        ? (a.size || 0) - (b.size || 0)
        : a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
      return remoteSort.order === 'asc' ? cmp : -cmp
    })
    return arr
  }, [remoteNodes, remoteSort])

  const toggleSort = (
    setter: React.Dispatch<React.SetStateAction<{ field: SortField; order: SortOrder }>>,
    field: SortField,
  ) => {
    setter(prev =>
      prev.field === field
        ? { field, order: prev.order === 'asc' ? 'desc' : 'asc' }
        : { field, order: 'asc' },
    )
  }

  const handleUploadEntry = (entry: LocalFileEntry) => {
    const targetRemote = joinRemote(remotePath, entry.name)
    if (entry.is_directory) {
      onUploadFolder(entry.path, targetRemote, entry.name, remotePath)
    } else {
      onUploadFile(entry.path, targetRemote, entry.name, remotePath)
    }
  }

  const handleDownloadNode = (node: TreeNode) => {
    if (!localPath) return
    const dest = joinLocal(localPath, node.title)
    const refreshAfter = () => void loadLocal(localPath)
    if (node.isDirectory) {
      onDownloadFolder(node.path, dest, node.title, refreshAfter)
    } else {
      onDownloadFile(node.path, dest, node.title, refreshAfter)
    }
  }

  const remoteParent =
    remotePath && remotePath !== '/'
      ? remotePath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
      : null

  const selectedLocalEntry = sortedLocal.find(e => e.path === selectedLocalPath) || null
  const selectedRemoteNode = sortedRemote.find(n => n.path === selectedRemotePath) || null

  return (
    <div className="dual-pane-root">
      {/* 左栏：本地目录 */}
      <div className="dual-pane-col" style={{ borderRight: '1px solid var(--hairline-border)' }}>
        <div className="dual-pane-toolbar">
          <span className="dual-pane-badge">本地</span>
          <Input
            size="small"
            value={localPathInput}
            onChange={(e) => setLocalPathInput(e.target.value)}
            onPressEnter={() => {
              const trimmed = localPathInput.trim()
              if (trimmed) void loadLocal(trimmed)
            }}
            placeholder="本地路径..."
            style={{ flex: 1, minWidth: 0, fontSize: 12, fontFamily: 'monospace' }}
          />
          <Tooltip title="本地主目录">
            <Button type="text" size="small" icon={<HomeOutlined style={{ fontSize: 12 }} />} onClick={() => void loadLocal()} />
          </Tooltip>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!localParent}
              icon={<ArrowUpOutlined style={{ fontSize: 12 }} />}
              onClick={() => localParent && void loadLocal(localParent)}
            />
          </Tooltip>
          <Tooltip title="刷新本地目录">
            <Button type="text" size="small" icon={<ReloadOutlined style={{ fontSize: 12 }} />} onClick={() => void loadLocal(localPath)} />
          </Tooltip>
        </div>

        <div className="dual-pane-header">
          <span className="dual-pane-col-name" onClick={() => toggleSort(setLocalSort, 'name')}>
            名称
            <SortIcon active={localSort.field === 'name'} order={localSort.order} />
          </span>
          <span className="dual-pane-col-size" onClick={() => toggleSort(setLocalSort, 'size')}>
            大小
            <SortIcon active={localSort.field === 'size'} order={localSort.order} />
          </span>
          <span className="dual-pane-col-act" />
        </div>

        <div className="dual-pane-list">
          {localLoading ? (
            <div style={{ textAlign: 'center', padding: 32 }}><Spin size="small" /></div>
          ) : sortedLocal.length === 0 ? (
            <div className="dual-pane-empty">空目录</div>
          ) : (
            sortedLocal.map(entry => {
              const isSelected = selectedLocalPath === entry.path
              return (
                <div
                  key={entry.path}
                  className={`dual-pane-row${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedLocalPath(entry.path)}
                  onDoubleClick={() => entry.is_directory && void loadLocal(entry.path)}
                >
                  <span className="dual-pane-icon">
                    {entry.is_directory
                      ? <FolderOutlined style={{ color: 'var(--color-primary)' }} />
                      : <FileOutlined style={{ color: 'var(--color-text-tertiary)' }} />}
                  </span>
                  <Text ellipsis={{ tooltip: entry.name }} className="dual-pane-name">
                    {entry.name}
                  </Text>
                  <span className="dual-pane-size">
                    {entry.is_directory ? '—' : formatSize(entry.size)}
                  </span>
                  <span className="dual-pane-act">
                    <Tooltip title={`上传到 ${remotePath}`}>
                      <Button
                        type="text"
                        size="small"
                        className="dual-pane-action-btn"
                        icon={<ArrowRightOutlined style={{ fontSize: 11 }} />}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleUploadEntry(entry)
                        }}
                      />
                    </Tooltip>
                  </span>
                </div>
              )
            })
          )}
        </div>

        <div className="dual-pane-footer">
          <Text type="secondary" style={{ fontSize: 11 }}>{sortedLocal.length} 项</Text>
          {selectedLocalEntry && (
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 11 }}
              onClick={() => handleUploadEntry(selectedLocalEntry)}
            >
              上传到远程 →
            </Button>
          )}
        </div>
      </div>

      {/* 右栏：远程目录 */}
      <div className="dual-pane-col">
        <div className="dual-pane-toolbar">
          <span className="dual-pane-badge dual-pane-badge-remote">远程</span>
          <Input
            size="small"
            value={remotePathInput}
            onChange={(e) => setRemotePathInput(e.target.value)}
            onPressEnter={() => {
              const trimmed = remotePathInput.trim()
              if (trimmed) onRemoteNavigate(trimmed)
            }}
            placeholder="远程路径..."
            style={{ flex: 1, minWidth: 0, fontSize: 12, fontFamily: 'monospace' }}
          />
          <Tooltip title="远程主目录">
            <Button type="text" size="small" icon={<HomeOutlined style={{ fontSize: 12 }} />} onClick={onRemoteHome} />
          </Tooltip>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!remoteParent}
              icon={<ArrowUpOutlined style={{ fontSize: 12 }} />}
              onClick={() => remoteParent && onRemoteNavigate(remoteParent)}
            />
          </Tooltip>
          <Tooltip title="刷新远程目录">
            <Button type="text" size="small" icon={<ReloadOutlined style={{ fontSize: 12 }} />} onClick={onRemoteRefresh} />
          </Tooltip>
        </div>

        <div className="dual-pane-header">
          <span className="dual-pane-col-name" onClick={() => toggleSort(setRemoteSort, 'name')}>
            名称
            <SortIcon active={remoteSort.field === 'name'} order={remoteSort.order} />
          </span>
          <span className="dual-pane-col-size" onClick={() => toggleSort(setRemoteSort, 'size')}>
            大小
            <SortIcon active={remoteSort.field === 'size'} order={remoteSort.order} />
          </span>
          <span className="dual-pane-col-act" />
        </div>

        <div className="dual-pane-list">
          {remoteLoading ? (
            <div style={{ textAlign: 'center', padding: 32 }}><Spin size="small" /></div>
          ) : sortedRemote.length === 0 ? (
            <div className="dual-pane-empty">空目录</div>
          ) : (
            sortedRemote.map(node => {
              const isSelected = selectedRemotePath === node.path
              return (
                <div
                  key={node.path}
                  className={`dual-pane-row${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedRemotePath(node.path)}
                  onDoubleClick={() => node.isDirectory && onRemoteNavigate(node.path)}
                >
                  <span className="dual-pane-icon">
                    {node.isDirectory
                      ? <FolderOutlined style={{ color: 'var(--color-primary)' }} />
                      : <FileOutlined style={{ color: 'var(--color-text-tertiary)' }} />}
                  </span>
                  <Text ellipsis={{ tooltip: node.title }} className="dual-pane-name">
                    {node.title}
                  </Text>
                  <span className="dual-pane-size">
                    {node.isDirectory ? '—' : formatSize(node.size || 0)}
                  </span>
                  <span className="dual-pane-act">
                    <Tooltip title={`下载到 ${localPath || '当前本地目录'}`}>
                      <Button
                        type="text"
                        size="small"
                        className="dual-pane-action-btn"
                        icon={<ArrowLeftOutlined style={{ fontSize: 11 }} />}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDownloadNode(node)
                        }}
                      />
                    </Tooltip>
                  </span>
                </div>
              )
            })
          )}
        </div>

        <div className="dual-pane-footer">
          <Text type="secondary" style={{ fontSize: 11 }}>{sortedRemote.length} 项</Text>
          {selectedRemoteNode && (
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 11 }}
              onClick={() => handleDownloadNode(selectedRemoteNode)}
            >
              ← 下载到本地
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
