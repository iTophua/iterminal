/** 连接标签与会话标签的右键菜单：菜单状态与批量关闭（关所有 / 左侧 / 右侧 / 其他）。从 Terminal.tsx 原样抽出 */
import { useTerminalStore } from '../../../stores/terminalStore'
import { useCallback, useState } from 'react'

/** useTabContextMenu 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface TabContextMenuDeps {
  handleCloseConnection: (connId: string) => Promise<void>
  handleCloseSession: (connId: string, sessId: string, paneId?: string) => Promise<void>
}

export function useTabContextMenu({
  handleCloseConnection,
  handleCloseSession,
}: TabContextMenuDeps) {

  const [tabMenu, setTabMenu] = useState<{
    visible: boolean
    x: number
    y: number
    scope: 'connection' | 'session'
    connectionId: string
    paneId?: string
    sessionId?: string
  }>({ visible: false, x: 0, y: 0, scope: 'connection', connectionId: '' })

  const hideTabMenu = useCallback(() => {
    setTabMenu(prev => (prev.visible ? { ...prev, visible: false } : prev))
  }, [])

  const handleConnectionTabContextMenu = useCallback((e: React.MouseEvent, connectionId: string) => {
    setTabMenu({ visible: true, x: e.clientX, y: e.clientY, scope: 'connection', connectionId })
  }, [])

  const handleSessionTabContextMenu = useCallback((e: React.MouseEvent, connectionId: string, paneId: string, sessionId: string) => {
    setTabMenu({ visible: true, x: e.clientX, y: e.clientY, scope: 'session', connectionId, paneId, sessionId })
  }, [])

  // 批量关闭连接（关闭所有 / 左侧 / 右侧 / 其他）
  const handleCloseConnections = useCallback(async (connIds: string[]) => {
    for (const id of connIds) {
      await handleCloseConnection(id)
    }
  }, [handleCloseConnection])

  // 批量关闭同一面板内的会话（关闭所有 / 左侧 / 右侧 / 其他）
  const handleCloseSessions = useCallback(async (connId: string, paneId: string, sessionIds: string[]) => {
    for (const sid of sessionIds) {
      // 最后一个会话关闭时连接会被整体关闭，后续迭代需感知
      const conn = useTerminalStore.getState().connectedConnections.find(c => c.connectionId === connId)
      if (!conn) break
      await handleCloseSession(connId, sid, paneId)
    }
  }, [handleCloseSession])
  return { handleSessionTabContextMenu, tabMenu, handleCloseConnections, handleCloseSessions, handleConnectionTabContextMenu, hideTabMenu }
}
