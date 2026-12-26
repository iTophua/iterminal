/**
 * FileManager 子组件类型定义
 */

import type { Key, MouseEvent as ReactMouseEvent } from 'react'
import type { DataNode, TreeProps } from 'antd/es/tree'

export interface TreeNode extends DataNode {
  key: string
  title: string
  isDirectory: boolean
  path: string
  size?: number
  modified?: string
  /** 后端取不到权限位时为 null（对应 sftp.rs 里 FileEntry.permissions 的 Option<String>） */
  permissions?: string | null
  children?: TreeNode[]
}

/** Tauri `list_directory` 返回的目录项（对应 sftp.rs 的 FileEntry） */
export interface RemoteFileEntry {
  name: string
  path: string
  is_directory: boolean
  size: number
  modified: string
  permissions: string | null
}

/** antd Tree `onExpand` 回调的第二个参数：FileList 原样转发，useFileManager 消费 */
export type TreeExpandInfo = Parameters<NonNullable<TreeProps['onExpand']>>[1]

/**
 * 文件列表右键事件：树形视图里由 antd 传入 EventDataNode，列表视图直接传入 TreeNode，
 * 处理方只读 key / isLeaf，所以节点只声明这两个字段
 */
export interface RightClickInfo {
  event: ReactMouseEvent
  node: {
    key: Key
    isLeaf?: boolean
  }
}

export interface ConflictFile {
  localPath: string
  remotePath: string
  fileName: string
  targetDir: string
}

export interface FileManagerContextValue {
  connectionId: string
  currentPath: string
  selectedNode: TreeNode | null
  showHidden: boolean
  viewMode: 'tree' | 'list'
  refreshCurrent: () => void
  refreshDirectory: (path: string) => void
  message: { success: (msg: string) => void; error: (msg: string) => void; warning: (msg: string) => void; info: (msg: string) => void }
}

export interface ToolbarProps {
  currentPath: string
  onPathChange: (path: string) => void
  onNavigate: (path: string) => void
  showHidden: boolean
  onToggleHidden: () => void
  viewMode: 'tree' | 'list'
  onViewModeChange: (mode: 'tree' | 'list') => void
  onRefresh: () => void
  onNewFile: () => void
  onNewFolder: () => void
  onUpload: () => void
  onUploadFolder: () => void
  loading: boolean
  onGoBack: () => void
  canGoBack: boolean
  onGoForward: () => void
  canGoForward: boolean
}

export interface FileItemActionsProps {
  selectedNode: TreeNode | null
  onDownload: () => void
  onUploadHere: () => void
  onDelete: () => void
  onRename: () => void
  onChmod: () => void
  onCompress: () => void
  onCopyPath: () => void
}

export interface FileOperationState {
  newFileVisible: boolean
  newFileName: string
  newFolderVisible: boolean
  newFolderName: string
  renameVisible: boolean
  renameValue: string
  deleteVisible: boolean
  chmodVisible: boolean
  chmodValue: string
  compressVisible: boolean
  compressName: string
  previewVisible: boolean
  previewContent: string
  previewFile: { name: string; path: string } | null
  previewLoading: boolean
  previewTruncated: boolean
  previewSize: number
  editVisible: boolean
  editContent: string
  editOriginalContent: string
  editFile: { name: string; path: string } | null
  editLoading: boolean
  editSaving: boolean
  editTruncated: boolean
  searchVisible: boolean
  searchQuery: string
  searchResults: TreeNode[]
  searchSubmittedQuery: string
  searchLoading: boolean
  extractVisible: boolean
  extractLoading: boolean
}
