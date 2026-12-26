import { useCallback, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open, save } from '@tauri-apps/plugin-dialog'
import { App } from 'antd'
import { useTransferStore } from '../../../stores/transferStore'
import { useTerminalStore } from '../../../stores/terminalStore'
import { TreeNode, ConflictFile } from '../types'
import { generateTaskId, getFileName, getParentPath } from '../utils'

const TRANSFER_TIMEOUT_MS = 30_000 // 30 秒无进度视为超时

interface UseTransferOptions {
  connectionId: string
  currentPath: string
  selectedNode: TreeNode | null
  // 传输完成后触发刷新、不等结果：允许返回 Promise，返回值忽略
  refreshDirectory: (path: string) => void | Promise<void>
}

export function useTransfer({
  connectionId,
  currentPath,
  selectedNode,
  refreshDirectory,
}: UseTransferOptions) {
  const { message, modal } = App.useApp()
  const connection = useTerminalStore((s) =>
    s.connectedConnections.find((c) => c.connectionId === connectionId)?.connection
  )

  const checkFileConflict = useCallback(
    async (remotePath: string): Promise<boolean> => {
      // 检查失败要让调用方中止并提示：当成「不存在」会不询问就覆盖同名文件
      return invoke<boolean>('file_exists', { connectionId, path: remotePath })
    },
    [connectionId]
  )

  const generateUniqueFileName = useCallback(
    async (baseName: string, extension: string, targetDir: string): Promise<string> => {
      let counter = 1
      const maxAttempts = 100
      while (counter <= maxAttempts) {
        const newName = `${baseName}_${counter}${extension}`
        const remotePath = targetDir + '/' + newName
        const exists = await checkFileConflict(remotePath)
        if (!exists) return newName
        counter++
      }
      return `${baseName}_${Date.now()}${extension}`
    },
    [checkFileConflict]
  )

  // 冲突对话框相关状态要先于 showConflictDialog / resolveConflictDialog 声明：两个回调都会用到它们
  const conflictResolvePromiseRef = useRef<{
    resolve: (action: 'overwrite' | 'skip' | 'rename') => void
    fileInfo?: ConflictFile
  } | null>(null)
  const [conflictModalVisible, setConflictModalVisible] = useState(false)
  const [conflictFile, setConflictFile] = useState<ConflictFile | null>(null)

  const showConflictDialog = useCallback(
    (fileInfo: ConflictFile): Promise<'overwrite' | 'skip' | 'rename'> => {
      return new Promise((resolve) => {
        conflictResolvePromiseRef.current = { resolve, fileInfo }
        setConflictFile(fileInfo)
        setConflictModalVisible(true)
      })
    },
    []
  )

  const resolveConflictDialog = useCallback((action: 'overwrite' | 'skip' | 'rename') => {
    setConflictModalVisible(false)
    if (conflictResolvePromiseRef.current) {
      conflictResolvePromiseRef.current.resolve(action)
      conflictResolvePromiseRef.current = null
    }
  }, [])

  /** 各任务上一次进度采样（字节数、时间、平滑后的速度），用来算瞬时速度 */
  const speedSamplesRef = useRef(new Map<string, { transferred: number; time: number; speed: number }>())

  /** 瞬时传输速度 (bytes/sec)：取相邻两次进度之间的增量，再做指数平滑。
   *  不能用「已传字节 ÷ 开始以来的时间」——断点续传时已传字节一上来就有一大截，平均值会虚高 */
  const calculateSpeed = useCallback((taskId: string, transferred: number): number => {
    const now = Date.now()
    const samples = speedSamplesRef.current
    const prev = samples.get(taskId)
    if (!prev) {
      samples.set(taskId, { transferred, time: now, speed: 0 })
      return 0
    }
    const dt = (now - prev.time) / 1000
    const db = transferred - prev.transferred
    let speed = prev.speed
    if (dt > 0 && db >= 0) {
      const instant = db / dt
      // 距上次采样太久（暂停后恢复、卡顿之后）不再沿用旧速度
      speed = prev.speed === 0 || dt > 3 ? instant : prev.speed * 0.6 + instant * 0.4
    }
    samples.set(taskId, { transferred, time: now, speed })
    return speed
  }, [])

  /** 设置传输超时定时器 */
  const setupTransferTimeout = useCallback((
    taskId: string,
    unlistenProgress: () => void,
    unlistenComplete: () => void,
    failWithError: (err: string) => void
  ) => {
    let lastTransferred = 0
    let lastActivityTime = Date.now()

    const checkInterval = setInterval(() => {
      const progress = useTransferStore.getState().progress[taskId]
      if (progress) {
        if (progress.transferred !== lastTransferred) {
          lastTransferred = progress.transferred
          lastActivityTime = Date.now()
        } else if (Date.now() - lastActivityTime > TRANSFER_TIMEOUT_MS) {
          clearInterval(checkInterval)
          unlistenProgress()
          unlistenComplete()
          failWithError(`传输超时：${Math.round(TRANSFER_TIMEOUT_MS / 1000)} 秒无进度`)
        }
      }
    }, 1000)

    return checkInterval
  }, [])

  const performSudoUpload = useCallback(
    async (localPath: string, remotePath: string, fileName: string, targetDir: string) => {
      const taskId = generateTaskId()
      const now = Date.now()
      const conn = connection

      useTransferStore.getState().addRecord({
        id: taskId,
        connectionId,
        connectionName: conn?.name || 'Unknown',
        connectionHost: conn?.host || '',
        type: 'upload',
        localPath,
        remotePath,
        fileName,
        fileSize: 0,
        transferred: 0,
        status: 'pending',
        startTime: now,
      })

      useTransferStore.getState().updateRecord(taskId, { status: 'transferring', error: 'sudo 提权上传中...' })

      void listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          const state = useTransferStore.getState()
          const speed = calculateSpeed(taskId, event.payload.transferred)
          state.updateProgress(
            taskId,
            event.payload.transferred,
            event.payload.total,
            event.payload.totalFiles,
            event.payload.completedFiles,
            speed
          )
        }
      ).then((unlistenProgress) => {
        void listen<{ success: boolean; cancelled: boolean; error?: string }>(
          `transfer-complete-${taskId}`,
          (event) => {
            unlistenProgress()
            speedSamplesRef.current.delete(taskId)
            const result = event.payload
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`sudo 上传完成: ${fileName}`)
              void refreshDirectory(targetDir)
            } else {
              useTransferStore.getState().updateRecord(taskId, {
                status: 'failed',
                error: result.error || 'Unknown error',
              })
              message.error(`sudo 上传失败: ${result.error}`)
            }
          }
        ).then((unlistenComplete) => {
          const failWithError = (err: string) => {
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
            message.error(`sudo 上传失败: ${err}`)
          }

          const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)

          invoke('upload_file_sudo', { taskId, connectionId, localPath, remotePath }).catch((err) => {
            clearInterval(timeoutInterval)
            unlistenProgress()
            unlistenComplete()
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
            message.error(`sudo 上传失败: ${err}`)
          }).finally(() => {
            clearInterval(timeoutInterval)
          })
        })
      })
    },
    [connectionId, connection, message, refreshDirectory, calculateSpeed, setupTransferTimeout]
  )

  const performUpload = useCallback(
    async (localPath: string, remotePath: string, fileName: string, targetDir: string) => {
      const taskId = generateTaskId()
      const now = Date.now()
      const conn = connection

      useTransferStore.getState().addRecord({
        id: taskId,
        connectionId,
        connectionName: conn?.name || 'Unknown',
        connectionHost: conn?.host || '',
        type: 'upload',
        localPath,
        remotePath,
        fileName,
        fileSize: 0,
        transferred: 0,
        status: 'pending',
        startTime: now,
      })

      useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

      let resumedNotified = false
      void listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number; resumed_from?: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          if (!resumedNotified && (event.payload.resumed_from ?? 0) > 0) {
            resumedNotified = true
            message.info(`从断点继续上传: ${fileName}`)
          }
          const state = useTransferStore.getState()
          const speed = calculateSpeed(taskId, event.payload.transferred)
          state.updateProgress(
            taskId,
            event.payload.transferred,
            event.payload.total,
            event.payload.totalFiles,
            event.payload.completedFiles,
            speed
          )
        }
      ).then((unlistenProgress) => {
        void listen<{ success: boolean; cancelled: boolean; error?: string; permission_denied?: boolean }>(
          `transfer-complete-${taskId}`,
          (event) => {
            unlistenProgress()
            speedSamplesRef.current.delete(taskId)
            const result = event.payload
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`上传完成: ${fileName}`)
              void refreshDirectory(targetDir)
            } else {
              // 权限不足时弹窗询问是否 sudo 提权重试
              if (result.permission_denied) {
                modal.confirm({
                  title: '权限不足',
                  content: `目标目录无写权限（${result.error}）。是否使用 sudo 提权重新上传？`,
                  okText: 'sudo 上传',
                  cancelText: '取消',
                  onOk: () => {
                    void performSudoUpload(localPath, remotePath, fileName, targetDir)
                  },
                })
                // 标记原任务为 failed（已发起 sudo 重试）
                useTransferStore.getState().updateRecord(taskId, {
                  status: 'failed',
                  error: '权限不足，等待 sudo 重试',
                })
              } else {
                useTransferStore.getState().updateRecord(taskId, {
                  status: 'failed',
                  error: result.error || 'Unknown error',
                })
                message.error(`上传失败: ${result.error}`)
              }
            }
          }
        ).then((unlistenComplete) => {
          const failWithError = (err: string) => {
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
            message.error(`上传失败: ${err}`)
          }

          const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)

          invoke('upload_file', { taskId, connectionId, localPath, remotePath }).catch((err) => {
            clearInterval(timeoutInterval)
            unlistenProgress()
            unlistenComplete()
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
            message.error(`上传失败: ${err}`)
          }).finally(() => {
            clearInterval(timeoutInterval)
          })
        })
      })
    },
    [connectionId, connection, message, modal, refreshDirectory, calculateSpeed, setupTransferTimeout, performSudoUpload]
  )

  const uploadFile = useCallback(
    async (localPath: string, remotePath: string, fileName: string, targetDir?: string) => {
      const dir = targetDir || getParentPath(remotePath)
      let exists: boolean
      try {
        exists = await checkFileConflict(remotePath)
      } catch (err) {
        message.error(`无法确认远程是否已有同名文件，已取消上传: ${err}`)
        return
      }

      if (exists) {
        const action = await showConflictDialog({
          localPath,
          remotePath,
          fileName,
          targetDir: dir,
        })

        if (action === 'skip') return
        if (action === 'rename') {
          const lastDotIndex = fileName.lastIndexOf('.')
          const baseName = lastDotIndex > 0 ? fileName.substring(0, lastDotIndex) : fileName
          const extension = lastDotIndex > 0 ? fileName.substring(lastDotIndex) : ''
          let newFileName: string
          try {
            newFileName = await generateUniqueFileName(baseName, extension, dir)
          } catch (err) {
            message.error(`无法为「${fileName}」生成不重名的新文件名，已取消上传: ${err}`)
            return
          }
          const newRemotePath = dir + '/' + newFileName
          void performUpload(localPath, newRemotePath, newFileName, dir)
          return
        }
      }

      void performUpload(localPath, remotePath, fileName, dir)
    },
    [checkFileConflict, showConflictDialog, generateUniqueFileName, performUpload, message]
  )

  const uploadFolder = useCallback(
    async (localPath: string, remotePath: string, folderName: string, targetDir?: string) => {
      const taskId = generateTaskId()
      const now = Date.now()
      const conn = connection
      const dir = targetDir || getParentPath(remotePath)

      useTransferStore.getState().addRecord({
        id: taskId,
        connectionId,
        connectionName: conn?.name || 'Unknown',
        connectionHost: conn?.host || '',
        type: 'upload',
        localPath,
        remotePath,
        fileName: folderName,
        fileSize: 0,
        transferred: 0,
        status: 'pending',
        startTime: now,
      })

      useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

      void listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          useTransferStore
            .getState()
            .updateProgress(
              taskId,
              event.payload.transferred,
              event.payload.total,
              event.payload.totalFiles,
              event.payload.completedFiles
            )
        }
      ).then((unlistenProgress) => {
        // 监听 transfer-complete 事件：后端 upload_folder 在 spawn 后立即返回 Ok，
        // 真正的成功/失败通过 transfer-complete 事件传递（此前未监听，导致失败时误报成功）
        void listen<{ success: boolean; cancelled: boolean; error?: string; permission_denied?: boolean }>(
          `transfer-complete-${taskId}`,
          (event) => {
            unlistenProgress()
            speedSamplesRef.current.delete(taskId)
            const result = event.payload
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`上传完成: ${folderName}`)
              void refreshDirectory(dir)
            } else {
              useTransferStore.getState().updateRecord(taskId, {
                status: 'failed',
                error: result.error || 'Unknown error',
              })
              message.error(`上传失败: ${result.error}`)
            }
          }
        ).then((unlistenComplete) => {
          invoke('upload_folder', {
            taskId,
            connectionId,
            localPath,
            remotePath,
          }).catch((err) => {
            unlistenProgress()
            unlistenComplete()
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
            message.error(`上传失败: ${err}`)
          })
        })
      })
    },
    [connectionId, connection, message, refreshDirectory]
  )

  const handleUploadFile = useCallback(async () => {
    try {
      const selected = await open({ multiple: true, title: '选择要上传的文件' })
      if (selected && Array.isArray(selected) && selected.length > 0) {
        const targetDir = (selectedNode?.isDirectory && selectedNode?.path) || currentPath
        for (const filePath of selected) {
          const fileName = getFileName(filePath)
          const remotePath = targetDir + '/' + fileName
          await uploadFile(filePath, remotePath, fileName)
        }
      }
    } catch (err) {
      console.error('上传失败:', err)
      message.error(`上传失败: ${err}`)
    }
  }, [selectedNode, currentPath, uploadFile, message])

  const handleUploadFolder = useCallback(async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: '选择要上传的文件夹' })
      if (selected) {
        const targetDir = (selectedNode?.isDirectory && selectedNode?.path) || currentPath
        const folderName = getFileName(selected)
        let remotePath = targetDir + '/' + folderName

        const exists = await checkFileConflict(remotePath)
        if (exists) {
          const action = await showConflictDialog({
            localPath: selected,
            remotePath,
            fileName: folderName,
            targetDir,
          })

          if (action === 'skip') return
          if (action === 'rename') {
            const newFolderName = await generateUniqueFileName(folderName, '', targetDir)
            remotePath = targetDir + '/' + newFolderName
            await uploadFolder(selected, remotePath, newFolderName)
            return
          }
        }

        await uploadFolder(selected, remotePath, folderName)
      }
    } catch (err) {
      console.error('上传文件夹失败:', err)
      message.error(`上传文件夹失败: ${err}`)
    }
  }, [
    selectedNode,
    currentPath,
    checkFileConflict,
    showConflictDialog,
    generateUniqueFileName,
    uploadFolder,
    message,
  ])

  const handleDownload = useCallback(
    async (remotePath: string, fileName: string) => {
      try {
        const savePath = await save({ defaultPath: fileName, title: '保存文件' })
        if (savePath) {
          const taskId = generateTaskId()
          const now = Date.now()
          const conn = connection

          useTransferStore.getState().addRecord({
            id: taskId,
            connectionId,
            connectionName: conn?.name || 'Unknown',
            connectionHost: conn?.host || '',
            type: 'download',
            localPath: savePath,
            remotePath,
            fileName,
            fileSize: 0,
            transferred: 0,
            status: 'pending',
            startTime: now,
          })

          useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

          let resumedNotified = false
          void listen<{ transferred: number; total: number; resumed_from?: number }>(
            `transfer-progress-${taskId}`,
            (event) => {
              if (!resumedNotified && (event.payload.resumed_from ?? 0) > 0) {
                resumedNotified = true
                message.info(`从断点继续下载: ${fileName}`)
              }
              const state = useTransferStore.getState()
              const speed = calculateSpeed(taskId, event.payload.transferred)
              state.updateProgress(taskId, event.payload.transferred, event.payload.total, undefined, undefined, speed)
            }
          ).then((unlistenProgress) => {
            void listen<{ success: boolean; cancelled: boolean; error?: string }>(
              `transfer-complete-${taskId}`,
              (event) => {
                unlistenProgress()
                speedSamplesRef.current.delete(taskId)
                const result = event.payload
                if (result.cancelled) {
                  useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
                } else if (result.success) {
                  useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
                  message.success(`下载完成: ${fileName}`)
                } else {
                  useTransferStore.getState().updateRecord(taskId, {
                    status: 'failed',
                    error: result.error || 'Unknown error',
                  })
                  message.error(`下载失败: ${result.error}`)
                }
              }
            ).then((unlistenComplete) => {
              const failWithError = (err: string) => {
                useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
                message.error(`下载失败: ${err}`)
              }

              const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)

              invoke('download_file', {
                taskId,
                connectionId,
                remotePath,
                localPath: savePath,
              }).catch((err) => {
                clearInterval(timeoutInterval)
                unlistenProgress()
                unlistenComplete()
                useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
                message.error(`下载失败: ${err}`)
              }).finally(() => {
                clearInterval(timeoutInterval)
              })
            })
          })
        }
      } catch (err) {
        console.error('保存对话框取消:', err)
      }
    },
    [connectionId, connection, message, calculateSpeed, setupTransferTimeout]
  )

  const handleDownloadFolder = useCallback(
    async (remotePath: string, folderName: string) => {
      try {
        // 选择本地目标目录（文件夹下载到该目录下，自动创建同名子目录）
        const localDir = await open({ directory: true, multiple: false, title: '选择保存位置' })
        if (!localDir) return

        // 本地最终路径 = 选择的目录 / 文件夹名
        const savePath = `${localDir}/${folderName}`
        const taskId = generateTaskId()
        const now = Date.now()
        const conn = connection

        useTransferStore.getState().addRecord({
          id: taskId,
          connectionId,
          connectionName: conn?.name || 'Unknown',
          connectionHost: conn?.host || '',
          type: 'download',
          localPath: savePath,
          remotePath,
          fileName: folderName,
          fileSize: 0,
          transferred: 0,
          status: 'pending',
          startTime: now,
        })

        useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

        void listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number }>(
          `transfer-progress-${taskId}`,
          (event) => {
            const state = useTransferStore.getState()
            const speed = calculateSpeed(taskId, event.payload.transferred)
            state.updateProgress(
              taskId,
              event.payload.transferred,
              event.payload.total,
              event.payload.totalFiles,
              event.payload.completedFiles,
              speed
            )
          }
        ).then((unlistenProgress) => {
          void listen<{ success: boolean; cancelled: boolean; error?: string }>(
            `transfer-complete-${taskId}`,
            (event) => {
              unlistenProgress()
              speedSamplesRef.current.delete(taskId)
              const result = event.payload
              if (result.cancelled) {
                useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
              } else if (result.success) {
                useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
                message.success(`下载完成: ${folderName}`)
              } else {
                useTransferStore.getState().updateRecord(taskId, {
                  status: 'failed',
                  error: result.error || 'Unknown error',
                })
                message.error(`下载失败: ${result.error}`)
              }
            }
          ).then((unlistenComplete) => {
            const failWithError = (err: string) => {
              useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
              message.error(`下载失败: ${err}`)
            }

            const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)

            invoke('download_folder', {
              taskId,
              connectionId,
              remotePath,
              localPath: savePath,
            }).catch((err) => {
              clearInterval(timeoutInterval)
              unlistenProgress()
              unlistenComplete()
              useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
              message.error(`下载失败: ${err}`)
            }).finally(() => {
              clearInterval(timeoutInterval)
            })
          })
        })
      } catch (err) {
        console.error('下载文件夹失败:', err)
      }
    },
    [connectionId, connection, message, calculateSpeed, setupTransferTimeout]
  )

  const handleDownloadSelected = useCallback(() => {
    if (!selectedNode) {
      message.warning('请先选择要下载的文件')
      return
    }
    if (selectedNode.isDirectory) {
      void handleDownloadFolder(selectedNode.path, selectedNode.title)
      return
    }
    void handleDownload(selectedNode.path, selectedNode.title)
  }, [selectedNode, handleDownload, handleDownloadFolder, message])

  const downloadFileTo = useCallback(
    (remotePath: string, savePath: string, fileName: string, onComplete?: () => void) => {
      const taskId = generateTaskId()
      const now = Date.now()
      const conn = connection

      useTransferStore.getState().addRecord({
        id: taskId,
        connectionId,
        connectionName: conn?.name || 'Unknown',
        connectionHost: conn?.host || '',
        type: 'download',
        localPath: savePath,
        remotePath,
        fileName,
        fileSize: 0,
        transferred: 0,
        status: 'pending',
        startTime: now,
      })

      useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

      void listen<{ transferred: number; total: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          const state = useTransferStore.getState()
          const speed = calculateSpeed(taskId, event.payload.transferred)
          state.updateProgress(taskId, event.payload.transferred, event.payload.total, undefined, undefined, speed)
        }
      ).then((unlistenProgress) => {
        void listen<{ success: boolean; cancelled: boolean; error?: string }>(
          `transfer-complete-${taskId}`,
          (event) => {
            unlistenProgress()
            speedSamplesRef.current.delete(taskId)
            const result = event.payload
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`下载完成: ${fileName}`)
              onComplete?.()
            } else {
              useTransferStore.getState().updateRecord(taskId, {
                status: 'failed',
                error: result.error || 'Unknown error',
              })
              message.error(`下载失败: ${result.error}`)
            }
          }
        ).then((unlistenComplete) => {
          const failWithError = (err: string) => {
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
            message.error(`下载失败: ${err}`)
          }
          const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)
          invoke('download_file', {
            taskId,
            connectionId,
            remotePath,
            localPath: savePath,
          })
            .catch((err) => {
              clearInterval(timeoutInterval)
              unlistenProgress()
              unlistenComplete()
              useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
              message.error(`下载失败: ${err}`)
            })
            .finally(() => {
              clearInterval(timeoutInterval)
            })
        })
      })
    },
    [connectionId, connection, message, calculateSpeed, setupTransferTimeout]
  )

  const downloadFolderTo = useCallback(
    (remotePath: string, savePath: string, folderName: string, onComplete?: () => void) => {
      const taskId = generateTaskId()
      const now = Date.now()
      const conn = connection

      useTransferStore.getState().addRecord({
        id: taskId,
        connectionId,
        connectionName: conn?.name || 'Unknown',
        connectionHost: conn?.host || '',
        type: 'download',
        localPath: savePath,
        remotePath,
        fileName: folderName,
        fileSize: 0,
        transferred: 0,
        status: 'pending',
        startTime: now,
      })

      useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

      void listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          const state = useTransferStore.getState()
          const speed = calculateSpeed(taskId, event.payload.transferred)
          state.updateProgress(
            taskId,
            event.payload.transferred,
            event.payload.total,
            event.payload.totalFiles,
            event.payload.completedFiles,
            speed
          )
        }
      ).then((unlistenProgress) => {
        void listen<{ success: boolean; cancelled: boolean; error?: string }>(
          `transfer-complete-${taskId}`,
          (event) => {
            unlistenProgress()
            speedSamplesRef.current.delete(taskId)
            const result = event.payload
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`下载完成: ${folderName}`)
              onComplete?.()
            } else {
              useTransferStore.getState().updateRecord(taskId, {
                status: 'failed',
                error: result.error || 'Unknown error',
              })
              message.error(`下载失败: ${result.error}`)
            }
          }
        ).then((unlistenComplete) => {
          const failWithError = (err: string) => {
            useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: err })
            message.error(`下载失败: ${err}`)
          }
          const timeoutInterval = setupTransferTimeout(taskId, unlistenProgress, unlistenComplete, failWithError)
          invoke('download_folder', {
            taskId,
            connectionId,
            remotePath,
            localPath: savePath,
          })
            .catch((err) => {
              clearInterval(timeoutInterval)
              unlistenProgress()
              unlistenComplete()
              useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err) })
              message.error(`下载失败: ${err}`)
            })
            .finally(() => {
              clearInterval(timeoutInterval)
            })
        })
      })
    },
    [connectionId, connection, message, calculateSpeed, setupTransferTimeout]
  )

  return {
    handleUploadFile,
    handleUploadFolder,
    handleDownload,
    handleDownloadFolder,
    handleDownloadSelected,
    uploadFile,
    uploadFolder,
    downloadFileTo,
    downloadFolderTo,
    conflictModalVisible,
    conflictFile,
    resolveConflictDialog,
  }
}
