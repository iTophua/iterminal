import { useCallback, useEffect, useState } from 'react'
import { Button, Spin, Tooltip, Typography, App } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ArrowUpOutlined,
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

interface DualPaneViewProps {
  connectionId: string
  remotePath: string
  remoteNodes: TreeNode[]
  remoteLoading: boolean
  showHidden: boolean
  onRemoteNavigate: (path: string) => void
  onRemoteRefresh: () => void
  onUploadFile: (localPath: string, remotePath: string, fileName: string, targetDir?: string) => void
  onUploadFolder: (localPath: string, remotePath: string, folderName: string, targetDir?: string) => void
}

function joinRemote(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`
}

function joinLocal(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`
}

export function DualPaneView({
  connectionId,
  remotePath,
  remoteNodes,
  remoteLoading,
  showHidden,
  onRemoteNavigate,
  onRemoteRefresh,
  onUploadFile,
  onUploadFolder,
}: DualPaneViewProps) {
  const { message } = App.useApp()
  const [localPath, setLocalPath] = useState<string>('')
  const [localParent, setLocalParent] = useState<string | null>(null)
  const [localEntries, setLocalEntries] = useState<LocalFileEntry[]>([])
  const [localLoading, setLocalLoading] = useState(false)

  const loadLocal = useCallback(async (targetPath?: string) => {
    setLocalLoading(true)
    try {
      const res = await invoke<LocalDirListing>('list_local_directory', {
        path: targetPath || null,
        showHidden,
      })
      setLocalPath(res.current_path)
      setLocalParent(res.parent_path)
      setLocalEntries(res.entries)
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

  const handleDownloadToLocal = async (node: TreeNode) => {
    if (!localPath || node.isDirectory) return
    const dest = joinLocal(localPath, node.title)
    const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    try {
      await invoke('download_file', {
        connectionId,
        remotePath: node.path,
        localPath: dest,
        taskId,
      })
      message.success(`开始下载 ${node.title} 到当前本地目录`)
      setTimeout(() => void loadLocal(localPath), 1200)
    } catch (err) {
      message.error(`下载失败: ${err}`)
    }
  }

  const remoteParent =
    remotePath && remotePath !== '/'
      ? remotePath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
      : null

  return (
    <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
      {/* 左栏：本地目录 */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          borderRight: '1px solid var(--hairline-border)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '6px 8px',
            borderBottom: '1px solid var(--hairline-border)',
            background: 'var(--color-bg-elevated)',
          }}
        >
          <Text strong style={{ fontSize: 12, flexShrink: 0 }}>本地</Text>
          <Text
            type="secondary"
            ellipsis={{ tooltip: localPath }}
            style={{ fontSize: 11, flex: 1, minWidth: 0, fontFamily: 'monospace' }}
          >
            {localPath || '~'}
          </Text>
          <Tooltip title="主目录">
            <Button type="text" size="small" icon={<HomeOutlined style={{ fontSize: 11 }} />} onClick={() => void loadLocal()} />
          </Tooltip>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!localParent}
              icon={<ArrowUpOutlined style={{ fontSize: 11 }} />}
              onClick={() => localParent && void loadLocal(localParent)}
            />
          </Tooltip>
          <Tooltip title="刷新">
            <Button type="text" size="small" icon={<ReloadOutlined style={{ fontSize: 11 }} />} onClick={() => void loadLocal(localPath)} />
          </Tooltip>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
          {localLoading ? (
            <div style={{ textAlign: 'center', padding: 24 }}><Spin size="small" /></div>
          ) : (
            localEntries.map(entry => (
              <div
                key={entry.path}
                onDoubleClick={() => entry.is_directory && void loadLocal(entry.path)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 8px',
                  fontSize: 12,
                  cursor: entry.is_directory ? 'pointer' : 'default',
                }}
              >
                {entry.is_directory
                  ? <FolderOutlined style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                  : <FileOutlined style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />}
                <Text ellipsis style={{ flex: 1, minWidth: 0, fontSize: 12 }}>{entry.name}</Text>
                {!entry.is_directory && (
                  <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>{formatSize(entry.size)}</Text>
                )}
                <Tooltip title={`上传到 ${remotePath}`}>
                  <Button
                    type="text"
                    size="small"
                    icon={<ArrowRightOutlined style={{ fontSize: 11 }} />}
                    style={{ width: 22, height: 22, padding: 0, flexShrink: 0 }}
                    onClick={() => {
                      const targetRemote = joinRemote(remotePath, entry.name)
                      if (entry.is_directory) {
                        onUploadFolder(entry.path, targetRemote, entry.name, remotePath)
                      } else {
                        onUploadFile(entry.path, targetRemote, entry.name, remotePath)
                      }
                    }}
                  />
                </Tooltip>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 右栏：远程目录 */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '6px 8px',
            borderBottom: '1px solid var(--hairline-border)',
            background: 'var(--color-bg-elevated)',
          }}
        >
          <Text strong style={{ fontSize: 12, flexShrink: 0 }}>远程</Text>
          <Text
            type="secondary"
            ellipsis={{ tooltip: remotePath }}
            style={{ fontSize: 11, flex: 1, minWidth: 0, fontFamily: 'monospace' }}
          >
            {remotePath}
          </Text>
          <Tooltip title="上级目录">
            <Button
              type="text"
              size="small"
              disabled={!remoteParent}
              icon={<ArrowUpOutlined style={{ fontSize: 11 }} />}
              onClick={() => remoteParent && onRemoteNavigate(remoteParent)}
            />
          </Tooltip>
          <Tooltip title="刷新">
            <Button type="text" size="small" icon={<ReloadOutlined style={{ fontSize: 11 }} />} onClick={onRemoteRefresh} />
          </Tooltip>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
          {remoteLoading ? (
            <div style={{ textAlign: 'center', padding: 24 }}><Spin size="small" /></div>
          ) : (
            remoteNodes.map(node => (
              <div
                key={node.path}
                onDoubleClick={() => node.isDirectory && onRemoteNavigate(node.path)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 8px',
                  fontSize: 12,
                  cursor: node.isDirectory ? 'pointer' : 'default',
                }}
              >
                {!node.isDirectory && (
                  <Tooltip title={`下载到 ${localPath || '本地目录'}`}>
                    <Button
                      type="text"
                      size="small"
                      icon={<ArrowLeftOutlined style={{ fontSize: 11 }} />}
                      style={{ width: 22, height: 22, padding: 0, flexShrink: 0 }}
                      onClick={() => void handleDownloadToLocal(node)}
                    />
                  </Tooltip>
                )}
                {node.isDirectory
                  ? <FolderOutlined style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                  : <FileOutlined style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />}
                <Text ellipsis style={{ flex: 1, minWidth: 0, fontSize: 12 }}>{node.title}</Text>
                {!node.isDirectory && (
                  <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>{formatSize(node.size || 0)}</Text>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
