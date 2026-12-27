/** 监听后端的 connection-disconnected 事件：标记断开、提示用户、在各终端里写断开提示。从 Terminal.tsx 原样抽出 */
import { ConnectedConnection, DisconnectReason } from '../../../stores/terminalStore'
import { getAllSessions } from '../../../utils/paneUtils'
import { UnlistenFn, listen } from '@tauri-apps/api/event'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { MessageInstance } from 'antd/es/message/interface'
import type React from 'react'
import { useEffect, useRef } from 'react'

/** useDisconnectListeners 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface DisconnectListenersDeps {
  connectedConnections: ConnectedConnection[]
  connectedConnectionsRef: React.RefObject<ConnectedConnection[]>
  disconnectHandledRef: React.RefObject<Set<string>>
  markConnectionDisconnected: (connectionId: string, reason: DisconnectReason) => void
  message: MessageInstance
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
}

export function useDisconnectListeners({
  connectedConnections,
  connectedConnectionsRef,
  disconnectHandledRef,
  markConnectionDisconnected,
  message,
  terminalInstances,
}: DisconnectListenersDeps) {

  const disconnectListenersRef = useRef<{ [key: string]: UnlistenFn }>({})

  useEffect(() => {
    const currentIds = new Set(connectedConnections.map(c => c.connectionId))
    
    Object.keys(disconnectListenersRef.current).forEach(id => {
      if (!currentIds.has(id)) {
        disconnectListenersRef.current[id]()
        delete disconnectListenersRef.current[id]
      }
    })
    
    connectedConnections.forEach(conn => {
      const connectionId = conn.connectionId
      const eventName = `connection-disconnected-${connectionId}`
      if (!disconnectListenersRef.current[connectionId]) {
        void listen<{ reason: string; shell_id: string }>(eventName, (event) => {
          const currentConn = connectedConnectionsRef.current.find(c => c.connectionId === connectionId)
          if (!currentConn || currentConn.disconnected || disconnectHandledRef.current.has(connectionId)) return
          disconnectHandledRef.current.add(connectionId)
          
          const reason = event.payload.reason as DisconnectReason
          markConnectionDisconnected(connectionId, reason)
          message.warning(`连接 ${currentConn.connection.name} 已断开，按回车键重连`)

          const sessions = getAllSessions(currentConn.rootPane)
          sessions.forEach(s => {
            const key = `${connectionId}_${s.id}`
            const term = terminalInstances.current[key]
            if (term) {
              term.writeln('')
              term.writeln('\x1b[33m[!] 连接已断开，按回车键重连\x1b[0m')
            }
          })
        }).then(unlisten => {
          disconnectListenersRef.current[connectionId] = unlisten
        })
      }
    })

    return () => {
      Object.values(disconnectListenersRef.current).forEach(unlisten => unlisten())
      disconnectListenersRef.current = {}
    }
  }, [connectedConnections, markConnectionDisconnected, message, connectedConnectionsRef, disconnectHandledRef, terminalInstances])
}
