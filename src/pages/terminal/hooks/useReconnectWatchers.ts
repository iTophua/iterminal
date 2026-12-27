/** 连接状态看护：initializing 超时保护，以及断线后的自动重连定时器（指数退避）。从 Terminal.tsx 原样抽出 */
import type { ConnectedConnection } from '../../../stores/terminalStore'
import type React from 'react'
import { useEffect } from 'react'

/** useReconnectWatchers 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface ReconnectWatchersDeps {
  connectedConnections: ConnectedConnection[]
  initializingTimeoutRef: React.RefObject<{ [key: string]: NodeJS.Timeout; }>
  setConnectionInitializing: (connectionId: string, initializing: boolean) => void
  reconnectTimersRef: React.RefObject<{ [key: string]: NodeJS.Timeout; }>
  reconnectBlockedRef: React.RefObject<Set<string>>
  getReconnectDelay: (attempt: number) => number
  handleReconnect: (connectionId: string, isManual?: boolean) => Promise<void>
}

export function useReconnectWatchers({
  connectedConnections,
  initializingTimeoutRef,
  setConnectionInitializing,
  reconnectTimersRef,
  reconnectBlockedRef,
  getReconnectDelay,
  handleReconnect,
}: ReconnectWatchersDeps) {
  // initializing 超时保护：10秒后强制清除
  useEffect(() => {
    for (const conn of connectedConnections) {
      if (conn.initializing && !initializingTimeoutRef.current[conn.connectionId]) {
        initializingTimeoutRef.current[conn.connectionId] = setTimeout(() => {
          console.warn('[Terminal] initializing timeout for', conn.connectionId)
          setConnectionInitializing(conn.connectionId, false)
          delete initializingTimeoutRef.current[conn.connectionId]
        }, 10000)
      }
      if (!conn.initializing && initializingTimeoutRef.current[conn.connectionId]) {
        clearTimeout(initializingTimeoutRef.current[conn.connectionId])
        delete initializingTimeoutRef.current[conn.connectionId]
      }
    }
    const currentIds = new Set(connectedConnections.map(c => c.connectionId))
    for (const id of Object.keys(initializingTimeoutRef.current)) {
      if (!currentIds.has(id)) {
        clearTimeout(initializingTimeoutRef.current[id])
        delete initializingTimeoutRef.current[id]
      }
    }
    return () => {
      for (const id of Object.keys(initializingTimeoutRef.current)) {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- cleanup 清理的是 effect 运行期间登记的定时器 id，ref 存的不是 DOM 节点，取最新值正是本意
        clearTimeout(initializingTimeoutRef.current[id])
      }
    }
  }, [connectedConnections, setConnectionInitializing, initializingTimeoutRef])

  useEffect(() => {
    const disconnectedConns = connectedConnections.filter(c => c.disconnected && !c.reconnecting)
    
    disconnectedConns.forEach(conn => {
      if (reconnectTimersRef.current[conn.connectionId]) return
      if (reconnectBlockedRef.current.has(conn.connectionId)) return

      const attempt = conn.reconnectAttempt || 1
      const delay = conn.reconnectNextDelay || getReconnectDelay(attempt)
      
      reconnectTimersRef.current[conn.connectionId] = setTimeout(() => {
        void handleReconnect(conn.connectionId, false)
        delete reconnectTimersRef.current[conn.connectionId]
      }, delay)
    })

    const connectedIds = new Set(connectedConnections.filter(c => !c.disconnected).map(c => c.connectionId))
    Object.keys(reconnectTimersRef.current).forEach(id => {
      if (connectedIds.has(id)) {
        clearTimeout(reconnectTimersRef.current[id])
        delete reconnectTimersRef.current[id]
      }
    })

    return () => {
      Object.values(reconnectTimersRef.current).forEach(timer => clearTimeout(timer))
      reconnectTimersRef.current = {}
    }
  }, [connectedConnections, handleReconnect, getReconnectDelay, reconnectBlockedRef, reconnectTimersRef])
}
