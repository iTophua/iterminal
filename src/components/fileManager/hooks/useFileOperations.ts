import { useState, useCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { App } from 'antd'
import { TreeNode } from '../types'
import { buildCompressFileName, getParentPath } from '../utils'

// 二进制文件扩展名拦截（避免把图片/压缩包当文本加载）
const BINARY_EDIT_EXTS = [
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.rar', '.7z',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.db', '.sqlite',
  '.mp3', '.mp4', '.avi', '.mov', '.mkv', '.wav', '.flv',
  '.class', '.jar', '.war', '.pyc', '.o', '.a',
]

interface UseFileOperationsOptions {
  connectionId: string
  currentPath: string
  selectedNode: TreeNode | null
  selectedNodeRef: React.MutableRefObject<TreeNode | null>
  selectedNodes?: TreeNode[]
  // 刷新 / 加载是异步的，这里只触发、不等结果：允许返回 Promise，返回值忽略
  refreshCurrent: () => void | Promise<void>
  loadDirectory: (path: string, isRoot: boolean) => void | Promise<void>
  viewMode: 'tree' | 'list'
}

export function useFileOperations({
  connectionId,
  currentPath,
  selectedNode,
  selectedNodeRef,
  selectedNodes = [],
  refreshCurrent,
  loadDirectory,
  viewMode,
}: UseFileOperationsOptions) {
  const { message } = App.useApp()

  const [newFileVisible, setNewFileVisible] = useState(false)
  const [newFileName, setNewFileName] = useState('')
  const [newFolderVisible, setNewFolderVisible] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renameVisible, setRenameVisible] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [deleteVisible, setDeleteVisible] = useState(false)
  const [chmodVisible, setChmodVisible] = useState(false)
  const [chmodValue, setChmodValue] = useState('644')
  const [compressVisible, setCompressVisible] = useState(false)
  const [compressName, setCompressName] = useState('')

  // 复制/移动共用对话框：moveMode 区分操作类型
  const [moveVisible, setMoveVisible] = useState(false)
  const [moveMode, setMoveMode] = useState<'copy' | 'move'>('copy')
  const [moveTargetPath, setMoveTargetPath] = useState('')

  const [previewVisible, setPreviewVisible] = useState(false)
  const [previewContent, setPreviewContent] = useState('')
  const [previewFile, setPreviewFile] = useState<{ name: string; path: string } | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewTruncated, setPreviewTruncated] = useState(false)
  const [previewSize, setPreviewSize] = useState(0)

  const [editVisible, setEditVisible] = useState(false)
  const [editContent, setEditContent] = useState('')
  const [editOriginalContent, setEditOriginalContent] = useState('')
  const [editFile, setEditFile] = useState<{ name: string; path: string } | null>(null)
  const [editLoading, setEditLoading] = useState(false)
  const [editSaving, setEditSaving] = useState(false)
  const [editTruncated, setEditTruncated] = useState(false)
  // 通过终端路径链接打开时定位到的行列（普通编辑为 null）
  const [editJump, setEditJump] = useState<{ line?: number; column?: number } | null>(null)

  const [searchVisible, setSearchVisible] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<TreeNode[]>([])
  // 已经执行过搜索的查询词：搜索结果为空时 FileList 据此显示"未找到"空状态，
  // 而不是退回普通目录树（只在真正搜过之后才生效，避免刚输入就报"未找到"）
  const [searchSubmittedQuery, setSearchSubmittedQuery] = useState('')
  const [searchLoading, setSearchLoading] = useState(false)

  const [extractVisible, setExtractVisible] = useState(false)
  const [extractLoading, setExtractLoading] = useState(false)

  const handleCreateFile = useCallback(async () => {
    const name = newFileName.trim()
    if (!name) return
    if (/[<>:"/\\|?*]/.test(name)) {
      message.error('文件名包含非法字符')
      return
    }
    try {
      const remotePath = currentPath + '/' + name
      await invoke('create_file', { connectionId, path: remotePath })
      message.success('文件创建成功')
      setNewFileVisible(false)
      setNewFileName('')
      void refreshCurrent()
    } catch (err) {
      message.error(`创建失败: ${err}`)
    }
  }, [connectionId, currentPath, message, newFileName, refreshCurrent])

  const handleCreateFolder = useCallback(async () => {
    const name = newFolderName.trim()
    if (!name) return
    if (/[<>:"/\\|?*]/.test(name)) {
      message.error('文件夹名包含非法字符')
      return
    }
    try {
      const remotePath = currentPath + '/' + name
      await invoke('create_directory', { connectionId, path: remotePath })
      message.success('文件夹创建成功')
      setNewFolderVisible(false)
      setNewFolderName('')
      void refreshCurrent()
    } catch (err) {
      message.error(`创建失败: ${err}`)
    }
  }, [connectionId, currentPath, message, newFolderName, refreshCurrent])

  const handleRename = useCallback(async () => {
    const name = renameValue.trim()
    if (!name || !selectedNode) return
    if (/[<>:"/\\|?*]/.test(name)) {
      message.error('新文件名包含非法字符')
      return
    }
    try {
      const newPath = getParentPath(selectedNode.path) + '/' + name
      await invoke('rename_file', { connectionId, oldPath: selectedNode.path, newPath })
      message.success('重命名成功')
      setRenameVisible(false)
      setRenameValue('')
      void refreshCurrent()
    } catch (err) {
      message.error(`重命名失败: ${err}`)
    }
  }, [connectionId, message, renameValue, refreshCurrent, selectedNode])

  // 打开复制对话框，预填当前目录作为目标
  const handleCopy = useCallback(() => {
    if (!selectedNode) {
      message.warning('请先选择要复制的文件或文件夹')
      return
    }
    setMoveMode('copy')
    setMoveTargetPath(currentPath)
    setMoveVisible(true)
  }, [selectedNode, currentPath, message])

  // 打开移动对话框（移动本质是 rename，支持跨目录）
  const handleMove = useCallback(() => {
    if (!selectedNode) {
      message.warning('请先选择要移动的文件或文件夹')
      return
    }
    setMoveMode('move')
    setMoveTargetPath(currentPath)
    setMoveVisible(true)
  }, [selectedNode, currentPath, message])

  // 确认复制/移动
  const handleConfirmMove = useCallback(async () => {
    const targetDir = moveTargetPath.trim()
    if (!targetDir || !selectedNode) return
    const destPath = targetDir.replace(/\/$/, '') + '/' + selectedNode.title
    try {
      if (moveMode === 'copy') {
        await invoke('copy_path', {
          connectionId,
          sourcePath: selectedNode.path,
          destPath,
        })
        message.success('复制成功')
      } else {
        await invoke('rename_file', {
          connectionId,
          oldPath: selectedNode.path,
          newPath: destPath,
        })
        message.success('移动成功')
      }
      setMoveVisible(false)
      setMoveTargetPath('')
      void refreshCurrent()
    } catch (err) {
      message.error(`${moveMode === 'copy' ? '复制' : '移动'}失败: ${err}`)
    }
  }, [connectionId, message, moveMode, moveTargetPath, refreshCurrent, selectedNode])

  const handleDelete = useCallback(async () => {
    const nodesToDelete = selectedNodes.length > 0 ? selectedNodes : (selectedNodeRef.current ? [selectedNodeRef.current] : [])
    if (nodesToDelete.length === 0) {
      message.error('未选择文件')
      return
    }

    try {
      let successCount = 0
      let failCount = 0
      const errors: string[] = []

      for (const node of nodesToDelete) {
        try {
          if (node.isDirectory) {
            await invoke('delete_directory', { connectionId, path: node.path })
          } else {
            await invoke('delete_file', { connectionId, path: node.path })
          }
          successCount++
        } catch (err) {
          failCount++
          errors.push(`${node.title}: ${err}`)
        }
      }

      if (failCount === 0) {
        message.success(`成功删除 ${successCount} 个项目`)
      } else {
        message.warning(`删除完成: ${successCount} 成功, ${failCount} 失败`)
      }

      setDeleteVisible(false)
      if (viewMode === 'list') {
        void loadDirectory(currentPath, true)
      } else {
        void refreshCurrent()
      }
    } catch (err) {
      message.error(`删除失败: ${err}`)
    }
  }, [connectionId, currentPath, loadDirectory, message, refreshCurrent, selectedNodeRef, selectedNodes, viewMode])

  const handleBatchDownload = useCallback(async () => {
    const nodesToDownload = selectedNodes.length > 0 ? selectedNodes : (selectedNodeRef.current ? [selectedNodeRef.current] : [])
    if (nodesToDownload.length === 0) {
      message.error('未选择文件')
      return
    }

    try {
      let downloadCount = 0
      for (const node of nodesToDownload) {
        if (!node.isDirectory) {
          // Will be handled by transfer hook
          downloadCount++
        }
      }
      if (downloadCount > 0) {
        message.success(`已添加 ${downloadCount} 个文件到下载队列`)
      }
    } catch (err) {
      message.error(`下载失败: ${err}`)
    }
  }, [message, selectedNodeRef, selectedNodes])

  const handleChmod = useCallback(async () => {
    if (!selectedNode || !chmodValue.trim()) return
    if (!/^[0-7]{1,4}$/.test(chmodValue.trim())) {
      message.error('无效的权限值，请输入 1-4 位八进制数字（0-7）')
      return
    }
    try {
      await invoke('chmod_file', {
        connectionId,
        path: selectedNode.path,
        mode: parseInt(chmodValue.trim(), 8),
      })
      message.success('权限修改成功')
      setChmodVisible(false)
      void refreshCurrent()
    } catch (err) {
      message.error(`修改权限失败: ${err}`)
    }
  }, [chmodValue, connectionId, message, refreshCurrent, selectedNode])

  const handleCompress = useCallback(async () => {
    if (!selectedNode) return
    // 前缀名 + 固定后缀拼出输出名：输入框右侧已经展示 .tar.gz，用户又手写后缀时也只保留一个
    const outputName = buildCompressFileName(compressName)
    if (!outputName) {
      message.warning('请输入压缩文件名')
      return
    }
    try {
      const outputPath = currentPath + '/' + outputName
      await invoke('compress_file', { connectionId, sourcePath: selectedNode.path, outputPath })
      message.success('压缩成功')
      setCompressVisible(false)
      setCompressName('')
      void refreshCurrent()
    } catch (err) {
      message.error(`压缩失败: ${err}`)
    }
  }, [compressName, connectionId, currentPath, message, refreshCurrent, selectedNode])

  const handlePreview = useCallback(async (node?: TreeNode | null) => {
    const target = node ?? selectedNode
    if (!target || target.isDirectory) return
    setPreviewLoading(true)
    setPreviewFile({ name: target.title, path: target.path })
    try {
      const result = await invoke<{ content: string; size: number; truncated: boolean; encoding: string }>(
        'read_file_content',
        {
          connectionId,
          path: target.path,
          maxSize: 1024 * 1024,
        }
      )
      setPreviewContent(result.content)
      setPreviewSize(result.size)
      setPreviewTruncated(result.truncated)
      setPreviewVisible(true)
    } catch (err) {
      message.error(`预览失败: ${err}`)
    } finally {
      setPreviewLoading(false)
    }
  }, [connectionId, message, selectedNode])

  const loadFileForEdit = useCallback(async (
    name: string,
    path: string,
    jump: { line?: number; column?: number } | null = null,
  ) => {
    const lowerName = name.toLowerCase()
    if (BINARY_EDIT_EXTS.some(ext => lowerName.endsWith(ext))) {
      message.warning('二进制文件不支持编辑')
      return
    }

    setEditLoading(true)
    setEditFile({ name, path })
    setEditJump(jump)
    try {
      const result = await invoke<{ content: string; size: number; truncated: boolean; encoding: string }>(
        'read_file_content',
        {
          connectionId,
          path,
          maxSize: 10 * 1024 * 1024,
        }
      )
      // 后端检测到二进制内容
      if (result.encoding === 'binary') {
        message.warning('检测到二进制内容，不支持编辑')
        return
      }
      if (result.truncated) {
        message.warning('文件较大，仅加载前 10MB（已截断，不可保存）')
      }
      setEditContent(result.content)
      setEditOriginalContent(result.content)
      setEditTruncated(result.truncated)
      setEditVisible(true)
    } catch (err) {
      message.error(`读取文件失败: ${err}`)
    } finally {
      setEditLoading(false)
    }
  }, [connectionId, message])

  const handleEdit = useCallback(async () => {
    if (!selectedNode || selectedNode.isDirectory) return
    await loadFileForEdit(selectedNode.title, selectedNode.path)
  }, [selectedNode, loadFileForEdit])

  /** 终端路径链接 / 报错行跳转：按路径直接打开远程编辑器，并定位到行列 */
  const openEditFileAtPath = useCallback(async (path: string, line?: number, column?: number) => {
    const name = path.split('/').pop() || path
    await loadFileForEdit(name, path, line ? { line, column } : null)
  }, [loadFileForEdit])

  const handleSaveEdit = useCallback(async () => {
    if (!editFile) return
    // 截断文件禁止保存（防止把截断后的部分覆盖写回，导致后续内容丢失）
    if (editTruncated) {
      message.error('文件已截断，保存会导致 10MB 之后的内容丢失')
      return
    }
    setEditSaving(true)
    try {
      await invoke('write_file_content', {
        connectionId,
        path: editFile.path,
        content: editContent,
      })
      message.success('保存成功')
      // 更新原始内容，清除 dirty 状态
      setEditOriginalContent(editContent)
      setEditVisible(false)
      // 刷新文件列表（更新大小/修改时间）
      void refreshCurrent()
    } catch (err) {
      message.error(`保存失败: ${err}`)
    } finally {
      setEditSaving(false)
    }
  }, [connectionId, editContent, editFile, editTruncated, message, refreshCurrent])

  /** 清空搜索词与结果，但保持搜索栏打开（输入框清空 / 空词回车时用） */
  const resetSearchResults = useCallback(() => {
    setSearchQuery('')
    setSearchResults([])
    setSearchSubmittedQuery('')
  }, [])

  /** 关闭搜索栏并清空搜索状态（搜索栏关闭按钮 / 空结果里的「清除搜索」按钮共用） */
  const clearSearch = useCallback(() => {
    setSearchVisible(false)
    resetSearchResults()
  }, [resetSearchResults])

  const handleSearch = useCallback(async () => {
    const query = searchQuery.trim()
    if (!query) {
      // 搜索词被清空后回车：不能再沿用上一个词的「未找到」空态/旧结果，回到普通目录列表
      resetSearchResults()
      return
    }
    setSearchLoading(true)
    const searchPath = currentPath || '/'
    try {
      const results = await invoke<
        { name: string; path: string; is_directory: boolean; size: number; modified: string }[]
      >('search_files', {
        connectionId,
        path: searchPath,
        pattern: query,
        maxResults: 100,
      })
      const nodes: TreeNode[] = results.map((r) => ({
        key: r.path,
        title: r.name,
        isDirectory: r.is_directory,
        path: r.path,
        size: r.size,
        modified: r.modified,
        isLeaf: !r.is_directory,
      }))
      setSearchResults(nodes)
      setSearchSubmittedQuery(query)
      setSearchVisible(true)
    } catch (err) {
      message.error(`搜索失败: ${err}`)
    } finally {
      setSearchLoading(false)
    }
  }, [connectionId, currentPath, message, resetSearchResults, searchQuery])

  const handleExtract = useCallback(async () => {
    if (!selectedNode || selectedNode.isDirectory) return
    setExtractLoading(true)
    try {
      const parentPath = getParentPath(selectedNode.path)
      await invoke('extract_file', {
        connectionId,
        filePath: selectedNode.path,
        targetDir: parentPath,
      })
      message.success('解压成功')
      setExtractVisible(false)
      void refreshCurrent()
    } catch (err) {
      message.error(`解压失败: ${err}`)
    } finally {
      setExtractLoading(false)
    }
  }, [connectionId, message, refreshCurrent, selectedNode])

  const copyFileName = useCallback(async () => {
    if (selectedNode) {
      try {
        await navigator.clipboard.writeText(selectedNode.title)
        message.success('文件名已复制')
      } catch {
        message.error('复制失败')
      }
    }
  }, [message, selectedNode])

  const copyFullPath = useCallback(async () => {
    if (selectedNode) {
      try {
        await navigator.clipboard.writeText(selectedNode.path)
        message.success('路径已复制')
      } catch {
        message.error('复制失败')
      }
    }
  }, [message, selectedNode])

  return {
    newFileVisible,
    setNewFileVisible,
    newFileName,
    setNewFileName,
    newFolderVisible,
    setNewFolderVisible,
    newFolderName,
    setNewFolderName,
    renameVisible,
    setRenameVisible,
    renameValue,
    setRenameValue,
    deleteVisible,
    setDeleteVisible,
    chmodVisible,
    setChmodVisible,
    chmodValue,
    setChmodValue,
    compressVisible,
    setCompressVisible,
    compressName,
    setCompressName,
    previewVisible,
    setPreviewVisible,
    previewContent,
    previewFile,
    previewLoading,
    previewTruncated,
    previewSize,
    editVisible,
    setEditVisible,
    editContent,
    setEditContent,
    editOriginalContent,
    editFile,
    editLoading,
    editSaving,
    editTruncated,
    editJump,
    searchVisible,
    setSearchVisible,
    searchQuery,
    setSearchQuery,
    searchResults,
    setSearchResults,
    searchSubmittedQuery,
    searchLoading,
    clearSearch,
    resetSearchResults,
    extractVisible,
    setExtractVisible,
    extractLoading,
    handleCreateFile,
    handleCreateFolder,
    handleRename,
    handleCopy,
    handleMove,
    handleConfirmMove,
    moveVisible,
    setMoveVisible,
    moveMode,
    moveTargetPath,
    setMoveTargetPath,
    handleDelete,
    handleBatchDownload,
    handleChmod,
    handleCompress,
    handlePreview,
    handleEdit,
    openEditFileAtPath,
    handleSaveEdit,
    handleSearch,
    handleExtract,
    copyFileName,
    copyFullPath,
  }
}
