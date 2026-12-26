import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

const MIN_PANE_WIDTH = 140
const DEFAULT_SPLIT_PERCENT = 50
const KEYBOARD_STEP_PERCENT = 5
const SPLIT_STORAGE_KEY = 'iterminal_dual_pane_split_percent'

/**
 * 读取上次拖动的分栏比例；非法值回落到均分。
 * 按 (0, 100) 宽松校验而不是固定 10–90：窗口很宽时拖动/键盘允许保存到 90 以外
 * （例如 2000px 宽只有每栏 140px 的下限，最大可到 93%），恢复后由容器宽度 effect 再夹紧。
 */
function readSavedSplitPercent(): number {
  try {
    const raw = localStorage.getItem(SPLIT_STORAGE_KEY)
    if (raw === null) return DEFAULT_SPLIT_PERCENT
    const value = Number(raw)
    if (Number.isFinite(value) && value > 0 && value < 100) return value
  } catch {
    // localStorage 不可用时用默认值
  }
  return DEFAULT_SPLIT_PERCENT
}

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
  // 两栏宽度按左栏百分比分配，中间分隔线拖动调整；每栏至少留 MIN_PANE_WIDTH
  const [splitPercent, setSplitPercent] = useState<number>(readSavedSplitPercent)
  const [dragging, setDragging] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])

  const minPercent = containerWidth > 0 ? Math.min(50, (MIN_PANE_WIDTH / containerWidth) * 100) : 0
  const maxPercent = 100 - minPercent

  /** 设置分栏比例并持久化（键盘调整 / 双击复位用；拖动过程另在松手时写入） */
  const applySplitPercent = useCallback((next: number) => {
    const clamped = Math.max(minPercent, Math.min(maxPercent, next))
    setSplitPercent(clamped)
    try {
      localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(clamped * 10) / 10))
    } catch {
      // 存储不可用时只影响下次恢复，不打断拖动
    }
  }, [minPercent, maxPercent])

  // 记录容器宽度：窗口/抽屉变窄时保证两栏最小宽度，同时用于分隔线的 aria-valuemin/max
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const update = () => setContainerWidth(el.getBoundingClientRect().width)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // 容器宽度变化（或恢复上次保存的较宽比例）时，把比例夹回两栏最小宽度允许的范围
  useEffect(() => {
    if (containerWidth <= 0) return
    const min = Math.min(50, (MIN_PANE_WIDTH / containerWidth) * 100)
    const max = 100 - min
    setSplitPercent(prev => Math.max(min, Math.min(max, prev)))
  }, [containerWidth])

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const root = rootRef.current
    if (!root) return
    const width = root.getBoundingClientRect().width
    if (width <= 0) return
    const startX = e.clientX
    const startPercent = splitPercent
    // 拖动过程中最新的比例：松手时写进 localStorage。闭包里的 splitPercent 是按下那一刻的值，不能用
    let latestPercent = startPercent
    const minPercent = Math.min(50, (MIN_PANE_WIDTH / width) * 100)
    const maxPercent = 100 - minPercent
    const prevCursor = document.body.style.cursor
    document.body.style.cursor = 'col-resize'
    setDragging(true)

    const onMove = (ev: MouseEvent) => {
      const next = startPercent + ((ev.clientX - startX) / width) * 100
      latestPercent = Math.max(minPercent, Math.min(maxPercent, next))
      setSplitPercent(latestPercent)
    }
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = prevCursor
      dragCleanupRef.current = null
    }
    const onUp = () => {
      cleanup()
      setDragging(false)
      try {
        localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(latestPercent * 10) / 10))
      } catch {
        // 存储不可用时忽略
      }
    }
    dragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [splitPercent])

  const handleResizerKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      const step = e.shiftKey ? 1 : KEYBOARD_STEP_PERCENT
      applySplitPercent(splitPercent + (e.key === 'ArrowRight' ? step : -step))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      applySplitPercent(DEFAULT_SPLIT_PERCENT)
    } else if (e.key === 'Home') {
      e.preventDefault()
      e.stopPropagation()
      applySplitPercent(minPercent)
    } else if (e.key === 'End') {
      e.preventDefault()
      e.stopPropagation()
      applySplitPercent(maxPercent)
    }
  }, [applySplitPercent, maxPercent, minPercent, splitPercent])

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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在「显示隐藏文件」切换时重新加载本地目录；localPath 刻意不进依赖（loadLocal 自己会写入它，补进去每次导航都会多发一次请求），这里要读的是它的最新值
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
    <div className={`dual-pane-root${dragging ? ' is-resizing' : ''}`} ref={rootRef}>
      {/* 左栏：本地目录 */}
      <div className="dual-pane-col" style={{ width: `${splitPercent}%`, flex: '0 0 auto' }}>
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
            <Button
              type="text"
              size="small"
              icon={<HomeOutlined style={{ fontSize: 12 }} />}
              aria-label="本地主目录"
              title="本地主目录"
              onClick={() => void loadLocal()}
            />
          </Tooltip>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!localParent}
              icon={<ArrowUpOutlined style={{ fontSize: 12 }} />}
              aria-label="本地上级目录"
              title="本地上级目录"
              onClick={() => localParent && void loadLocal(localParent)}
            />
          </Tooltip>
          <Tooltip title="刷新本地目录">
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined style={{ fontSize: 12 }} />}
              aria-label="刷新本地目录"
              title="刷新本地目录"
              onClick={() => void loadLocal(localPath)}
            />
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
                        aria-label={`上传 ${entry.name} 到远程`}
                        title={`上传到 ${remotePath}`}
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
          <Text type="secondary" style={{ fontSize: 12 }}>{sortedLocal.length} 项</Text>
          {selectedLocalEntry && (
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 12 }}
              onClick={() => handleUploadEntry(selectedLocalEntry)}
            >
              上传到远程 →
            </Button>
          )}
        </div>
      </div>

      {/* 中间分隔线：左右拖动调整两栏宽度，双击/Enter 恢复均分，左右方向键微调（Shift 每次 1%） */}
      <div
        className="dual-pane-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整本地与远程两栏宽度"
        aria-valuemin={Math.round(minPercent)}
        aria-valuemax={Math.round(maxPercent)}
        aria-valuenow={Math.round(splitPercent)}
        aria-valuetext={`左栏 ${Math.round(splitPercent)}%，右栏 ${100 - Math.round(splitPercent)}%`}
        title="拖动调整两栏宽度（双击或按 Enter 恢复均分，左右方向键微调）"
        tabIndex={0}
        onKeyDown={handleResizerKeyDown}
        onMouseDown={startResize}
        onDoubleClick={() => applySplitPercent(DEFAULT_SPLIT_PERCENT)}
        onClick={e => e.stopPropagation()}
      />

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
            <Button
              type="text"
              size="small"
              icon={<HomeOutlined style={{ fontSize: 12 }} />}
              aria-label="远程主目录"
              title="远程主目录"
              onClick={onRemoteHome}
            />
          </Tooltip>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!remoteParent}
              icon={<ArrowUpOutlined style={{ fontSize: 12 }} />}
              aria-label="远程上级目录"
              title="远程上级目录"
              onClick={() => remoteParent && onRemoteNavigate(remoteParent)}
            />
          </Tooltip>
          <Tooltip title="刷新远程目录">
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined style={{ fontSize: 12 }} />}
              aria-label="刷新远程目录"
              title="刷新远程目录"
              onClick={onRemoteRefresh}
            />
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
                        aria-label={`下载 ${node.title} 到本地`}
                        title={`下载到 ${localPath || '当前本地目录'}`}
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
          <Text type="secondary" style={{ fontSize: 12 }}>{sortedRemote.length} 项</Text>
          {selectedRemoteNode && (
            <Button
              type="link"
              size="small"
              style={{ padding: 0, height: 'auto', fontSize: 12 }}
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
