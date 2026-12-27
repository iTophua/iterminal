/** 全局键盘快捷键：搜索、分屏、会话切换、全屏等（capture 阶段监听，先于 xterm 处理）。从 Terminal.tsx 原样抽出，函数体与监听方式不变 */
import type { ConnectedConnection, ShortcutSettings } from '../../../stores/terminalStore'
import { findPaneBySessionId, getActiveSessionInPane } from '../../../utils/paneUtils'
import { matchShortcut } from '../../../utils/shortcutUtils'
import { invoke } from '@tauri-apps/api/core'
import type { Terminal as XTerm } from '@xterm/xterm'
import type { MessageInstance } from 'antd/es/message/interface'
import type React from 'react'
import { useEffect } from 'react'

/** useGlobalShortcuts 需要的、由组件每次渲染提供的值（类型取自 Terminal.tsx 里原声明的类型）。名字与原组件里一致，函数体逐字保留 */
export interface GlobalShortcutsDeps {
  shortcutSettings: ShortcutSettings
  cockpitMode: boolean
  connectedConnections: ConnectedConnection[]
  activeConnectionId: string | null
  terminalInstances: React.RefObject<{ [key: string]: XTerm; }>
  setSearchText: (value: React.SetStateAction<string>) => void
  setActiveSearchSessionKey: (value: React.SetStateAction<string | null>) => void
  splitPane: (connectionId: string, paneId: string, direction: "horizontal" | "vertical", newPaneId: string, shellId: string) => void
  message: MessageInstance
  addSessionToPane: (connectionId: string, paneId: string, shellId: string) => string
  handleCloseSession: (connId: string, sessId: string, paneId?: string) => Promise<void>
  cycleCockpitFocus: (dir: 1 | -1) => void
  setActiveSessionInPane: (connectionId: string, paneId: string, sessionId: string) => void
  handleToggleFullscreen: () => Promise<void>
}

export function useGlobalShortcuts({
  shortcutSettings,
  cockpitMode,
  connectedConnections,
  activeConnectionId,
  terminalInstances,
  setSearchText,
  setActiveSearchSessionKey,
  splitPane,
  message,
  addSessionToPane,
  handleCloseSession,
  cycleCockpitFocus,
  setActiveSessionInPane,
  handleToggleFullscreen,
}: GlobalShortcutsDeps) {

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (matchShortcut(e, shortcutSettings.search)) {
        e.preventDefault()
        // 这里是 window 的 capture 监听，先于 xterm 的 textarea 执行：
        // 截住事件，xterm 就不会把搜索键（Windows/Linux 上的 Ctrl+F → \x06）当成控制字符发给 shell。
        // 驾驶舱的搜索由 CockpitLayout 按焦点窗口处理（避免两边对同一状态各 toggle 一次），
        // 它自己的 capture 监听会截住事件，这里在驾驶舱模式下直接返回。
        e.stopPropagation()
        if (cockpitMode) return
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        const activeSess = activeConn ? getActiveSessionInPane(activeConn.rootPane) : null
        if (activeSess) {
          const key = `${activeSess.connectionId}_${activeSess.id}`
          const term = terminalInstances.current[key]
          if (term && term.hasSelection()) {
            setSearchText(term.getSelection())
          }
          setActiveSearchSessionKey(prev => prev === key ? null : key)
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.splitHorizontal)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (activeSess && pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              const newPaneId = Date.now().toString()
              splitPane(activeConn.connectionId, pane.id, 'horizontal', newPaneId, newShellId)
            }).catch(err => {
              message.error(`分屏失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.splitVertical)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (activeSess && pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              const newPaneId = Date.now().toString()
              splitPane(activeConn.connectionId, pane.id, 'vertical', newPaneId, newShellId)
            }).catch(err => {
              message.error(`分屏失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.newSession)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane) {
            invoke<string>('get_shell', { id: activeConn.connectionId }).then(newShellId => {
              addSessionToPane(activeConn.connectionId, pane.id, newShellId)
            }).catch(err => {
              message.error(`新建会话失败: ${err}`)
            })
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.closeSession)) {
        e.preventDefault()
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          if (activeSess) {
            const pane = findPaneBySessionId(activeConn.rootPane, activeSess.id)
            void handleCloseSession(activeConn.connectionId, activeSess.id, pane?.id)
          }
        }
        return
      }
      
if (matchShortcut(e, shortcutSettings.nextSession)) {
        e.preventDefault()
        // 驾驶舱：Alt+→ 在全部浮动窗口间轮换聚焦
        if (cockpitMode) {
          cycleCockpitFocus(1)
          return
        }
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane && pane.sessions.length > 1) {
            const currentIndex = pane.sessions.findIndex(s => s.id === activeSess?.id)
            const nextIndex = (currentIndex + 1) % pane.sessions.length
            setActiveSessionInPane(activeConn.connectionId, pane.id, pane.sessions[nextIndex].id)
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.prevSession)) {
        e.preventDefault()
        if (cockpitMode) {
          cycleCockpitFocus(-1)
          return
        }
        const activeConn = connectedConnections.find(c => c.connectionId === activeConnectionId)
        if (activeConn) {
          const activeSess = getActiveSessionInPane(activeConn.rootPane)
          const pane = findPaneBySessionId(activeConn.rootPane, activeSess?.id || '')
          if (pane && pane.sessions.length > 1) {
            const currentIndex = pane.sessions.findIndex(s => s.id === activeSess?.id)
            const prevIndex = (currentIndex - 1 + pane.sessions.length) % pane.sessions.length
            setActiveSessionInPane(activeConn.connectionId, pane.id, pane.sessions[prevIndex].id)
          }
        }
        return
      }
      
      if (matchShortcut(e, shortcutSettings.fullscreen)) {
        e.preventDefault()
        void handleToggleFullscreen()
        return
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [activeConnectionId, connectedConnections, shortcutSettings, splitPane, addSessionToPane, setActiveSessionInPane, handleCloseSession, handleToggleFullscreen, message, cockpitMode, cycleCockpitFocus, setActiveSearchSessionKey, setSearchText, terminalInstances])
}
