/** 断开 / 重连：重连退避间隔与重连流程（重新建连、为每个会话换新 shell 并重新监听输出、恢复自动端口转发）。从 Terminal.tsx 原样抽出 */
import { autoStartPortForwards } from '../../../services/portForward'
import { HostKeyDeclinedError, connectSsh, toSSHConnection } from '../../../services/ssh'
import type { ConnectedConnection } from '../../../stores/terminalStore'
import { getAllSessions } from '../../../utils/paneUtils'
import type { CommandTracker } from '../../../utils/shellOutputParser'
import { listenShellOutput } from '../shellOutput'
import { fitQuietly } from '../terminalHelpers'
import { invoke } from '@tauri-apps/api/core'
import type { UnlistenFn } from '@tauri-apps/api/event'
import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { MessageInstance } from 'antd/es/message/interface'
import type React from 'react'
import { useCallback, useRef } from 'react'

/** useReconnect 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface ReconnectDeps {
  connectedConnectionsRef: React.RefObject<ConnectedConnection[]>
  setConnectionReconnecting: (connectionId: string, reconnecting: boolean, attempt?: number, nextDelay?: number) => void
  unlistenersRef: React.RefObject<{ [key: string]: UnlistenFn; }>
  updateSessionShellId: (connectionId: string, sessionId: string, shellId: string) => void
  shellIdsRef: React.RefObject<{ [key: string]: string; }>
  logSessionOutput: (key: string, chunk: string) => void
  scheduleGhostRender: (key: string) => void
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  terminalRefs: React.RefObject<{ [key: string]: HTMLDivElement | null; }>
  commandTrackersRef: React.RefObject<{ [key: string]: CommandTracker; }>
  addCommand: (connectionId: string, text: string) => Promise<void>
  setCurrentPath: (connectionId: string, path: string) => void
  clearConnectionDisconnected: (connectionId: string) => void
  fitAddons: React.RefObject<{ [key: string]: FitAddon; }>
  message: MessageInstance
}

export function useReconnect({
  connectedConnectionsRef,
  setConnectionReconnecting,
  unlistenersRef,
  updateSessionShellId,
  shellIdsRef,
  logSessionOutput,
  scheduleGhostRender,
  terminalInstances,
  terminalRefs,
  commandTrackersRef,
  addCommand,
  setCurrentPath,
  clearConnectionDisconnected,
  fitAddons,
  message,
}: ReconnectDeps) {
  // ===== 断开 / 重连 =====
  // 放在会话初始化 effect 之前：终端的 onData 回调在初始化时捕获 handleReconnect，断开后按回车即调用
  const reconnectTimersRef = useRef<{ [key: string]: ReturnType<typeof setTimeout> }>({})

  const getReconnectDelay = useCallback((attempt: number): number => {
    if (attempt === 1) return 3000
    if (attempt === 2) return 10000
    if (attempt === 3) return 20000
    if (attempt === 4) return 30000
    if (attempt === 5) return 45000
    return 60000
  }, [])

  const disconnectHandledRef = useRef<Set<string>>(new Set())
  // 主机密钥没获信任的连接不再自动重连：否则每次重试都会再弹一次确认框。
  // 用户手动点重连时解除，重新给一次确认机会
  const reconnectBlockedRef = useRef<Set<string>>(new Set())

  const handleReconnect = useCallback(async (connectionId: string, isManual: boolean = true) => {
    // 从 ref 取最新的连接状态：终端的 onData 回调在会话初始化时就捕获了本函数，
    // 若闭包住 connectedConnections，断线前新开的会话不在那份快照里，回车重连时就会被漏掉
    const conn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
    if (!conn || conn.reconnecting) return

    if (isManual) reconnectBlockedRef.current.delete(connectionId)
    setConnectionReconnecting(connectionId, true)

    const sessions = getAllSessions(conn.rootPane)
    const sessionsWithShell = sessions.filter(s => s.shellId)

    try {
      await invoke('disconnect_ssh', { id: connectionId }).catch(() => {})

      // store 里没凭据时（如 MCP 建连早期版本留下的连接对象），从保存的连接里找回，
      // 否则后端报"未提供认证信息"
      let params = toSSHConnection(conn.connection)
      if (!params.password && !params.key_file && !params.auth_method) {
        try {
          const { getConnections } = await import('../../../services/database')
          const all = await getConnections()
          const saved =
            all.find(c => c.id === connectionId) ||
            all.find(c => c.host === conn.connection.host && c.port === conn.connection.port && c.username === conn.connection.username)
          if (saved) params = toSSHConnection(saved)
        } catch {
          // 查询失败则按原样尝试（保持旧行为）
        }
      }

      await connectSsh(connectionId, params)

      for (const session of sessionsWithShell) {
        const key = `${connectionId}_${session.id}`

        if (unlistenersRef.current[key]) {
          unlistenersRef.current[key]()
          delete unlistenersRef.current[key]
        }
        if (session.shellId) {
          await invoke('close_shell', { id: session.shellId }).catch(() => {})
        }

        const newShellId = await invoke<string>('get_shell', { id: connectionId })
        updateSessionShellId(connectionId, session.id, newShellId)
        shellIdsRef.current[key] = newShellId


        const unlisten = await listenShellOutput(newShellId, {
          key,
          logSessionOutput,
          scheduleGhostRender,
          terminalInstances,
          terminalRefs,
          commandTrackersRef,
          addCommand,
          setCurrentPath,
        })
        unlistenersRef.current[key] = unlisten
        await invoke('start_shell_reader', { id: newShellId })
      }

      clearConnectionDisconnected(connectionId)
      disconnectHandledRef.current.delete(connectionId)

      // 重连走了 disconnect_ssh，后端已顺带清掉这条连接的全部端口转发（cleanup_forwards）。
      // 终端实例是复用的、不会重跑 initTerminal，所以要在这里把勾了「连接时自动开启」的规则重新拉起；
      // in-flight 守卫 + 与运行中列表的去重可防止并发重连时重复启动。
      void autoStartPortForwards(connectionId)

      setTimeout(() => {
        sessionsWithShell.forEach(session => {
          const key = `${connectionId}_${session.id}`
          const addon = fitAddons.current[key]
          if (addon) {
            fitQuietly(addon)
          }
        })
      }, 100)

      setTimeout(() => {
        sessionsWithShell.forEach(session => {
          const key = `${connectionId}_${session.id}`
          const addon = fitAddons.current[key]
          if (addon) {
            fitQuietly(addon)
          }
        })
      }, 300)

      if (isManual) {
        message.success('重连成功')
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      if (isManual) {
        message.error(`重连失败: ${errorMsg}`)
      } else if (err instanceof HostKeyDeclinedError) {
        reconnectBlockedRef.current.add(connectionId)
        message.warning(`${conn.connection.name} 的主机密钥未获信任，已停止自动重连`)
      }
      const nextAttempt = (conn.reconnectAttempt || 1) + 1
      const nextDelay = getReconnectDelay(nextAttempt)
      setConnectionReconnecting(connectionId, false, nextAttempt, nextDelay)
    }
  }, [setConnectionReconnecting, clearConnectionDisconnected, updateSessionShellId, addCommand, setCurrentPath, message, getReconnectDelay, scheduleGhostRender, logSessionOutput, commandTrackersRef, connectedConnectionsRef, fitAddons, shellIdsRef, terminalInstances, terminalRefs, unlistenersRef])
  return { handleReconnect, reconnectTimersRef, reconnectBlockedRef, getReconnectDelay, disconnectHandledRef }
}
