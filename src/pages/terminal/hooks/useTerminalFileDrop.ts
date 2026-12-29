/**
 * 把本地文件/文件夹从系统文件管理器拖进终端窗格：
 * 自动通过 SFTP 上传到该会话当前目录（OSC 7 跟踪的 cwd，未知时取远端 home），
 * 上传完成后把远端路径插入该终端的命令行（不自动回车）。
 */
import { useEffect } from 'react'
import { App } from 'antd'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { Terminal as XTerm } from '@xterm/xterm'
import { useTerminalStore } from '../../../stores/terminalStore'
import { useTransferStore } from '../../../stores/transferStore'
import { generateTaskId } from '../../../components/fileManager/utils'

interface UseTerminalFileDropOptions {
  enqueueWrite: (key: string, data: string) => void
  noteExternalWrite: (key: string, text: string, suppress?: boolean) => void
  terminalInstances: { current: Record<string, XTerm> }
}

/** 把路径包成 shell 安全的形式：含空白/元字符时用单引号并转义内部单引号 */
export function quoteRemotePath(path: string): string {
  if (!/[\s'"$`\\!&|;<>()*?[\]{}]/.test(path)) return path
  return `'${path.replace(/'/g, `'\\''`)}'`
}

/** 拼远端路径：目录末尾是 / 时避免出现 //；根目录单独处理 */
export function joinRemotePath(dir: string, name: string): string {
  const base = dir.length > 1 ? dir.replace(/\/+$/, '') : dir
  return base === '/' ? `/${name}` : `${base}/${name}`
}

function fileNameOf(localPath: string): string {
  const parts = localPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || localPath
}

const DROP_TARGET_CLASS = 'term-drop-target'

/** 根据落点坐标找下面的终端窗格（文件管理面板等其它区域不算） */
function terminalKeyAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null
  const holder = el?.closest<HTMLElement>('[data-terminal-session-key]')
  return holder?.dataset.terminalSessionKey || null
}

export function useTerminalFileDrop({ enqueueWrite, noteExternalWrite, terminalInstances }: UseTerminalFileDropOptions) {
  const { message, modal } = App.useApp()

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    let lastTarget: HTMLElement | null = null

    const clearHighlight = () => {
      lastTarget?.classList.remove(DROP_TARGET_CLASS)
      lastTarget = null
    }

    const highlight = (key: string | null) => {
      const el = key
        ? (document.querySelector<HTMLElement>(`[data-terminal-session-key="${CSS.escape(key)}"]`))
        : null
      if (el === lastTarget) return
      lastTarget?.classList.remove(DROP_TARGET_CLASS)
      lastTarget = el
      el?.classList.add(DROP_TARGET_CLASS)
    }

    const insertPathIntoTerminal = (key: string, remotePath: string) => {
      const term = terminalInstances.current[key]
      // 备用屏（vim/less 等）里不要往程序里灌文本；仅在普通终端提示符所在屏插入
      if (!term || term.buffer.active.type !== 'normal') return
      const text = `${quoteRemotePath(remotePath)} `
      enqueueWrite(key, text)
      noteExternalWrite(key, text)
    }

    const uploadOne = async (key: string, connectionId: string, localPath: string, targetDir: string) => {
      let isDir: boolean
      try {
        isDir = await invoke<boolean>('is_local_directory', { path: localPath })
      } catch (err) {
        message.error(`上传失败: ${err}`)
        return
      }
      const fileName = fileNameOf(localPath)
      const remotePath = joinRemotePath(targetDir, fileName)

      // 目标已存在时先确认是否覆盖
      try {
        const exists = await invoke<boolean>('file_exists', { connectionId, path: remotePath })
        if (exists) {
          const overwrite = await new Promise<boolean>((resolve) => {
            modal.confirm({
              title: '覆盖远程文件？',
              content: `${remotePath} 已存在，继续上传会覆盖它。`,
              okText: '覆盖',
              cancelText: '跳过',
              onOk: () => resolve(true),
              onCancel: () => resolve(false),
            })
          })
          if (!overwrite) return
        }
      } catch (err) {
        message.error(`无法确认远程是否已有同名文件，已取消上传: ${err}`)
        return
      }

      const taskId = generateTaskId()
      const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connectionId)?.connection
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
        startTime: Date.now(),
      })
      useTransferStore.getState().updateRecord(taskId, { status: 'transferring' })

      let unlistenProgress: (() => void) | null = null
      let unlistenComplete: (() => void) | null = null
      let finished = false
      const finish = (fn: () => void) => {
        if (finished) return
        finished = true
        unlistenProgress?.()
        unlistenComplete?.()
        fn()
      }

      unlistenProgress = await listen<{ transferred: number; total: number; totalFiles?: number; completedFiles?: number }>(
        `transfer-progress-${taskId}`,
        (event) => {
          useTransferStore.getState().updateProgress(
            taskId,
            event.payload.transferred,
            event.payload.total,
            event.payload.totalFiles,
            event.payload.completedFiles,
            0,
          )
        },
      ).catch(() => null)
      unlistenComplete = await listen<{ success: boolean; cancelled: boolean; error?: string }>(
        `transfer-complete-${taskId}`,
        (event) => {
          const result = event.payload
          finish(() => {
            if (result.cancelled) {
              useTransferStore.getState().updateRecord(taskId, { status: 'cancelled', endTime: Date.now() })
            } else if (result.success) {
              useTransferStore.getState().updateRecord(taskId, { status: 'completed', endTime: Date.now() })
              message.success(`已上传 ${fileName} → ${targetDir}`)
              insertPathIntoTerminal(key, remotePath)
            } else {
              useTransferStore.getState().updateRecord(taskId, {
                status: 'failed',
                error: result.error || 'Unknown error',
                endTime: Date.now(),
              })
              message.error(`上传失败: ${result.error}`)
            }
          })
        },
      ).catch(() => null)

      try {
        await invoke(isDir ? 'upload_folder' : 'upload_file', { taskId, connectionId, localPath, remotePath })
      } catch (err) {
        finish(() => {
          useTransferStore.getState().updateRecord(taskId, { status: 'failed', error: String(err), endTime: Date.now() })
          message.error(`上传失败: ${err}`)
        })
      }
    }

    const handleDrop = async (key: string, paths: string[]) => {
      const connectionId = key.split('_')[0]
      const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connectionId)
      if (!conn) {
        message.error('目标终端不在已连接状态，无法上传')
        return
      }

      let targetDir = useTerminalStore.getState().currentPaths[connectionId]
      if (!targetDir) {
        try {
          targetDir = await invoke<string>('get_remote_home_dir', { connectionId })
        } catch (err) {
          message.error(`无法确定远端当前目录: ${err}`)
          return
        }
      }
      const dir = targetDir || '/'
      for (const localPath of paths) {
        if (cancelled) return
        await uploadOne(key, connectionId, localPath, dir)
      }
    }

    const setup = async () => {
      const fn = await getCurrentWebview().onDragDropEvent((event) => {
        if (cancelled) return
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over') {
          highlight(terminalKeyAt(payload.position.x, payload.position.y))
        } else if (payload.type === 'leave') {
          clearHighlight()
        } else if (payload.type === 'drop') {
          const key = terminalKeyAt(payload.position.x, payload.position.y)
          clearHighlight()
          if (key && payload.paths?.length) {
            void handleDrop(key, payload.paths)
          }
        }
      })
      if (cancelled) fn()
      else unlisten = fn
    }

    void setup().catch((err) => {
      console.warn('[Terminal] 文件拖放监听不可用:', err)
    })

    return () => {
      cancelled = true
      unlisten?.()
      clearHighlight()
    }
  }, [enqueueWrite, noteExternalWrite, terminalInstances, message, modal])
}
